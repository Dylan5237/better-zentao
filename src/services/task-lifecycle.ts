import { z } from "zod";
import { taskLifecycleContracts as contract } from "../contracts/lifecycle/task-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import { BztError } from "../core/errors.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { detectStage } from "../domain/stage.ts";
import {
  assertEffortInput,
  assertSingleAssignee,
  assertTaskDates,
  taskTransition,
  taskTransitions,
  type TaskLifecycleAction,
} from "../domain/task-lifecycle.ts";
import {
  latestId,
  lifecycleHistory,
  taskLifecycleSnapshot,
} from "./lifecycle-evidence.ts";
import {
  LifecycleSession,
  lifecycleCandidateFilters,
  lifecycleCandidates,
  lifecycleField,
  lifecycleFields,
  parseLifecycle,
  plainLifecycleText,
  type LifecycleOptions,
} from "./lifecycle-session.ts";
import { DirectoryService } from "./directory.ts";
import {
  designMembers,
  managesStoryModule,
  teamContains,
} from "./portal-story-scope.ts";

type Target = {
  task: TaskDetail;
  product: number;
  module: number | null;
  executions: readonly number[];
};

const taskCandidateRequest = z.strictObject({
  taskId: z.int().positive(),
  kind: z.enum(["person", "module", "execution"]),
  ...lifecycleCandidateFilters,
});

export class TaskLifecycleService extends LifecycleSession {
  constructor(options: LifecycleOptions) {
    super(options, "task");
  }

  private async target(id: number): Promise<Target> {
    const task = await this.provider.getTaskDetail(id);
    if (task.id !== id || task.deleted)
      throw new BztError("NOT_FOUND", "未找到该任务。");
    if (task.story != null) {
      const story = await this.provider.getStoryDetail(task.story);
      if (
        story.id === task.story &&
        !story.deleted &&
        story.executions.some(({ id }) => id === task.execution) &&
        (task.product == null || task.product === story.product) &&
        this.productAllowed(story.product)
      )
        return {
          task,
          product: story.product,
          module: task.module ?? story.module ?? null,
          executions: story.executions.map(({ id }) => id),
        };
    } else {
      const list = await this.provider.listExecutions();
      const execution = list.items.find((row) => row.id === task.execution);
      if (
        !list.truncated &&
        execution &&
        (task.project == null || task.project === execution.project)
      ) {
        const { project } = execution;
        const products = await this.provider.getProjectProducts(project);
        const product =
          task.product ?? (products.length === 1 ? products[0] : undefined);
        if (
          product !== undefined &&
          products.includes(product) &&
          this.productAllowed(product)
        )
          return {
            task,
            product,
            module: task.module ?? null,
            executions: [task.execution],
          };
      }
    }
    throw new BztError("NOT_FOUND", "未确认任务的产品归属。");
  }

  private managedTeams(target: Target) {
    const { task, product, module } = target;
    const configured = this.config.modules[`${product}:${module ?? 0}`];
    const dominantLead =
      configured?.devLead ?? this.config.moduleDefaults[product]?.devLead;
    return Object.entries(this.config.teams)
      .filter(
        ([id, team]) =>
          team.lead === this.account &&
          (configured?.team !== undefined
            ? id === configured.team
            : (dominantLead === undefined || dominantLead === this.account) &&
              (["dev", "fe", "be"].includes(id) ||
                team.executionKinds?.some(
                  (kind) => kind === "dev" || kind === "ui",
                ))) &&
          teamContains(team, task.assignedTo),
      )
      .map(([, team]) => team);
  }

  private designTask(task: TaskDetail) {
    if (["design", "discuss", "request"].includes(task.type)) return true;
    if (task.type !== "test") return false;
    const phase = detectStage(task, {
      prefixes: this.config.naming.taskPrefix,
    });
    return phase.stage === "acceptance" && phase.confidence === "confirmed";
  }

  private async access(
    target: Target,
    action: TaskLifecycleAction,
    executionTeam = () => this.provider.getExecutionTeam(target.task.execution),
  ) {
    const { task, product, module } = target;
    const own = task.assignedTo === this.account;
    if (this.role === "PM" && action === "read") return;
    if (this.role === "RD" && own && action !== "assign") return;
    if (this.role === "PJ" && own && action === "read") return;
    if (
      this.role === "QA" &&
      own &&
      (action === "read" ||
        (task.type === "test" &&
          ["edit", "transition", "effort", "comment"].includes(action)))
    )
      return;
    if (
      this.role === "DS" &&
      own &&
      this.designTask(task) &&
      ["read", "edit", "transition", "comment"].includes(action)
    )
      return;
    if (
      this.role === "DM" &&
      this.designTask(task) &&
      managesStoryModule(
        this.config,
        { role: this.role, account: this.account },
        { product, module },
      ) &&
      ["read", "edit", "assign", "transition", "comment"].includes(action)
    ) {
      const team = await executionTeam();
      const designers = designMembers(this.config, {
        role: this.role,
        account: this.account,
      });
      if (
        task.assignedTo !== null &&
        task.assignedTo !== undefined &&
        team.includes(task.assignedTo) &&
        ([this.account, ...designers].includes(task.assignedTo) ||
          (task.type !== "test" &&
            this.config.roles.DS?.includes(task.assignedTo)))
      )
        return;
    }
    if (
      this.role === "RM" &&
      this.managedTeams(target).length &&
      (action !== "effort" || own)
    ) {
      const team = await executionTeam();
      if (
        task.assignedTo &&
        team.includes(task.assignedTo) &&
        team.includes(this.account)
      )
        return;
    }
    throw new BztError("PERMISSION_DENIED", "当前职责无权对该任务执行此操作。");
  }

  private async allowedAssignees(target: Target) {
    const team = await this.provider.getExecutionTeam(target.task.execution);
    if (this.role === "RM") {
      const teams = this.managedTeams(target);
      return team.filter((account) =>
        teams.some((team) => teamContains(team, account)),
      );
    }
    if (this.role === "DM") {
      const managed = [
        this.account,
        ...designMembers(this.config, {
          role: this.role,
          account: this.account,
        }),
      ];
      return team.filter((account) => managed.includes(account));
    }
    return team;
  }

  private async assignees(target: Target, accounts: readonly string[]) {
    const [users, allowed] = await Promise.all([
      this.provider.listUsers(),
      this.allowedAssignees(target),
    ]);
    if (users.truncated)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "人员目录不完整，无法验证负责人。",
      );
    for (const account of accounts) {
      assertSingleAssignee(account);
      if (!allowed.includes(account))
        throw new BztError(
          "PERMISSION_DENIED",
          "负责人不在可指派的执行团队范围内。",
        );
      if (
        !users.items.some((user) => !user.deleted && user.account === account)
      )
        throw new BztError("NOT_FOUND", "未找到有效负责人。");
    }
  }

  private editFields(target: Target) {
    return [
      "name",
      "estStarted",
      "deadline",
      "estimate",
      "pri",
      ...(this.role === "RM" || this.role === "DM" ? ["module"] : []),
      ...(this.role === "RM" &&
      target.task.parent === null &&
      !target.task.isParent &&
      target.task.story !== null
        ? ["execution"]
        : []),
    ];
  }

  private async validateEdit(target: Target, fields: OperationStep["fields"]) {
    if (
      Object.keys(fields).some(
        (field) => !this.editFields(target).includes(field),
      )
    )
      throw new BztError("PERMISSION_DENIED", "当前职责无权修改该任务字段。");
    const { task, product, executions } = target;
    const execution = fields.execution?.value;
    const module = fields.module?.value;
    if (
      typeof module === "number" &&
      !(await this.provider.listProductModules(product)).some(
        ({ id, productId }) => id === module && productId === product,
      )
    )
      throw new BztError("NOT_FOUND", "目标模块不属于该产品。");
    if (typeof execution === "number" && execution !== task.execution) {
      const list = await this.provider.listExecutions();
      const destination = list.items.find(
        ({ id, status }) =>
          id === execution && ["wait", "doing"].includes(status),
      );
      if (
        !destination ||
        list.truncated ||
        !executions.includes(execution) ||
        !(await this.provider.getProjectProducts(destination.project)).includes(
          product,
        )
      )
        throw new BztError("NOT_FOUND", "未确认目标迭代与需求、产品的归属。");
    }
    if (typeof module === "number" || typeof execution === "number")
      await this.access(
        {
          ...target,
          module: typeof module === "number" ? module : target.module,
          task: typeof execution === "number" ? { ...task, execution } : task,
        },
        "edit",
      );
  }

  private plan(
    kind: string,
    target: Target,
    steps: OperationStep[],
    affects: string[] = [],
  ): OperationPlan {
    const { task, product } = target;
    return this.protectedPlan(
      {
        kind,
        summary: `预检任务 #${task.id} 的生命周期操作。`,
        steps,
        affects,
      },
      [
        {
          type: "task",
          id: task.id,
          product,
          revision: taskLifecycleSnapshot(task, product).revision ?? "",
        },
      ],
    );
  }

  private step(
    target: Target,
    action: string,
    fields: OperationStep["fields"],
    creates = false,
  ): OperationStep {
    const { task, product } = target;
    return {
      action,
      type: "task",
      product,
      ...(creates ? {} : { id: task.id }),
      fields,
      cacheKeys: [
        `task:${task.id}`,
        `tasks:${task.execution}`,
        ...(typeof fields.execution?.value === "number" &&
        fields.execution.value !== task.execution
          ? [`tasks:${fields.execution.value}`]
          : []),
        ...(task.story === null ? [] : [`story:${task.story}`]),
      ],
    };
  }

  async getTaskDetail(raw: unknown) {
    const { taskId } = parseLifecycle(contract.get_task_detail, raw);
    await this.authorize();
    const target = await this.target(taskId);
    await this.access(target, "read");
    return this.detail(target);
  }

  private detail(target: Target) {
    const { actions, efforts, estimate, consumed, left, children, ...task } =
      target.task;
    const gaps: { source: string; reason: string }[] = [];
    if (
      task.isParent &&
      !children.some((child) => child.parent === task.id && !child.deleted)
    )
      gaps.push({
        source: `task:${task.id}:children`,
        reason: "父任务未返回可核对的子任务。",
      });
    return {
      ...task,
      children: children
        .filter((child) => !child.deleted && child.parent === task.id)
        .map((child) => ({ ...child, untrusted: true as const })),
      effort: {
        estimate,
        consumed,
        left,
        records:
          efforts?.map((entry) => ({ ...entry, untrusted: true as const })) ??
          null,
        basis: "禅道可见投入（不含禅道外工作）",
      },
      history: lifecycleHistory(actions),
      completeness: gaps.length ? ("partial" as const) : ("complete" as const),
      gaps,
      untrusted: true as const,
    };
  }

  async inspect(raw: unknown) {
    const { taskId } = parseLifecycle(contract.get_task_detail, raw);
    await this.authorize();
    const target = await this.target(taskId);
    let members: Promise<readonly string[]> | undefined;
    const team = () =>
      (members ??= this.provider.getExecutionTeam(target.task.execution));
    await this.access(target, "read", team);
    return {
      ...this.detail(target),
      actions: await this.availableActions(target, team),
    };
  }

  private async availableActions(
    target: Target,
    team: () => Promise<readonly string[]>,
  ) {
    const check = this.capabilityChecker();
    return Promise.all([
      this.availability(
        { action: "edit", fields: this.editFields(target) },
        async () => {
          await this.access(target, "edit", team);
          await check("task.edit");
          this.active(target.task);
        },
      ),
      this.availability(
        { action: "assign", fields: ["assignedTo"] },
        async () => {
          await this.access(target, "assign", team);
          await check("task.assign");
          this.active(target.task);
          this.single(target.task);
        },
      ),
      this.availability(
        { action: "comment", fields: ["comment"] },
        async () => {
          await this.access(target, "comment", team);
          await check("task.comment");
        },
      ),
      this.availability({ action: "create-subtasks" }, async () => {
        await this.access(target, "subtasks", team);
        await check("task.create.subtask");
        this.subtaskParent(target);
      }),
      this.availability({ action: "record-effort" }, async () => {
        this.assertHumanEffort();
        await this.access(target, "effort", team);
        await check("task.recordEffort");
        this.active(target.task);
        this.single(target.task);
      }),
      ...taskTransitions.map((transition) =>
        this.availability({ action: "transition", transition }, async () => {
          await check(`task.${transition}`);
          await this.access(target, "transition", team);
          taskTransition(target.task.status, transition);
        }),
      ),
    ]);
  }

  async candidates(raw: unknown, purpose?: "subtasks") {
    const { taskId, kind, query, limit } = parseLifecycle(
      taskCandidateRequest,
      raw,
    );
    this.assertWritable();
    await this.authorize();
    const target = await this.target(taskId);
    const check = this.capabilityChecker();
    const directory = new DirectoryService({
      provider: this.provider,
      config: this.config,
      clock: this.options.clock,
    });

    if (kind === "person") {
      if (purpose === "subtasks" || this.role === "RD") {
        await this.access(target, "subtasks");
        await check("task.create.subtask");
        this.subtaskParent(target);
      } else {
        await this.access(target, "assign");
        await check("task.assign");
        this.active(target.task);
        this.single(target.task);
      }
      const allowed = new Set(await this.allowedAssignees(target));
      const result = await directory.catalogPeople(
        query,
        Number.MAX_SAFE_INTEGER,
        allowed,
      );
      const items = result.truncated ? [] : result.items;
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        result.truncated || items.length > limit,
        result.gaps,
      );
    }

    await this.access(target, "edit");
    if (!this.editFields(target).includes(kind))
      throw new BztError("PERMISSION_DENIED", "当前职责无权修改该任务字段。");
    await check("task.edit");
    this.active(target.task);
    const needle = query.toLowerCase();
    const matches = (id: number, label: string) =>
      String(id) === needle || label.toLowerCase().includes(needle);

    if (kind === "module") {
      const result = await directory.catalogModules(target.product);
      const items = [];
      for (const { id, path } of result.items)
        if (
          matches(id, path) &&
          (await this.destinationAllowed({ ...target, module: id }))
        )
          items.push({ id, path });
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        result.truncated || items.length > limit,
        result.gaps,
      );
    }

    const list = await this.provider.listExecutions();
    if (list.truncated) return lifecycleCandidates(kind, [], true, []);
    const items = [];
    for (const { id, name, project, status } of list.items) {
      if (
        target.executions.includes(id) &&
        ["wait", "doing"].includes(status) &&
        matches(id, name) &&
        (await this.provider.getProjectProducts(project)).includes(
          target.product,
        ) &&
        (await this.destinationAllowed({
          ...target,
          task: { ...target.task, execution: id },
        }))
      )
        items.push({ id, name });
    }
    return lifecycleCandidates(
      kind,
      items.slice(0, limit),
      items.length > limit,
      [],
    );
  }

  private async destinationAllowed(target: Target) {
    try {
      await this.access(target, "edit");
      return true;
    } catch (error) {
      if (error instanceof BztError && error.code === "PERMISSION_DENIED")
        return false;
      throw error;
    }
  }

  async edit(raw: unknown) {
    const { taskId, ...patch } = parseLifecycle(contract.task_edit, raw);
    const executor = await this.forWrite("task.edit");
    const target = await this.target(taskId);
    await this.access(target, "edit");
    this.active(target.task);
    assertTaskDates(
      patch.estStarted ?? target.task.estStarted,
      patch.deadline ?? target.task.deadline,
    );
    const fields = lifecycleFields(patch);
    await this.validateEdit(target, fields);
    return executor.prepare(
      this.plan("task_edit", target, [this.step(target, "task.edit", fields)]),
    );
  }

  async assign(raw: unknown) {
    const { taskId, assignedTo } = parseLifecycle(contract.task_assign, raw);
    const executor = await this.forWrite("task.assign");
    const target = await this.target(taskId);
    await this.access(target, "assign");
    this.active(target.task);
    this.single(target.task);
    await this.assignees(target, [assignedTo]);
    return executor.prepare(
      this.plan(
        "task_assign",
        target,
        [this.step(target, "task.assign", lifecycleFields({ assignedTo }))],
        [assignedTo],
      ),
    );
  }

  async transition(raw: unknown) {
    const { taskId, action, activateTo } = parseLifecycle(
      contract.task_transition,
      raw,
    );
    const ability = `task.${action}`;
    const executor = await this.forWrite(ability);
    const target = await this.target(taskId);
    await this.access(target, "transition");
    const status = taskTransition(target.task.status, action, activateTo);
    const fields: OperationStep["fields"] = {
      expectedStatus: lifecycleField(status, "derived"),
    };
    return executor.prepare(
      this.plan("task_transition", target, [
        this.step(target, ability, fields),
      ]),
    );
  }

  async recordEffort(raw: unknown) {
    const { taskId, ...entry } = parseLifecycle(
      contract.task_record_effort,
      raw,
    );
    assertEffortInput(this.options.channel, entry);
    this.assertHumanEffort();
    const executor = await this.forWrite("task.recordEffort");
    const target = await this.target(taskId);
    await this.access(target, "effort");
    this.active(target.task);
    this.single(target.task);
    const fields = lifecycleFields({
      ...entry,
      work:
        entry.work === undefined ? undefined : plainLifecycleText(entry.work),
    });
    fields.priorEffortId = lifecycleField(
      latestId(target.task.efforts ?? []),
      "derived",
    );
    return executor.prepare(
      this.plan("task_record_effort", target, [
        this.step(target, "task.recordEffort", fields),
      ]),
    );
  }

  async comment(raw: unknown) {
    const { taskId, comment } = parseLifecycle(contract.task_comment, raw);
    const executor = await this.forWrite("task.comment");
    const target = await this.target(taskId);
    await this.access(target, "comment");
    return executor.prepare(
      this.plan("task_comment", target, [
        this.step(target, "task.comment", {
          comment: lifecycleField(plainLifecycleText(comment)),
          priorActionId: lifecycleField(
            latestId(target.task.actions),
            "derived",
          ),
        }),
      ]),
    );
  }

  async createSubtasks(raw: unknown) {
    const { parentId, subtasks } = parseLifecycle(
      contract.task_create_subtasks,
      raw,
    );
    const executor = await this.forWrite("task.create.subtask");
    const target = await this.target(parentId);
    await this.access(target, "subtasks");
    const { task, module, stage } = this.subtaskParent(target);
    const accounts = subtasks.map(({ assignedTo }) => assignedTo);
    await this.assignees(target, accounts);
    const steps = subtasks.map((subtask) => {
      assertTaskDates(subtask.estStarted, subtask.deadline);
      const fields = lifecycleFields(subtask);
      return this.step(
        target,
        "task.create.subtask",
        {
          ...fields,
          title: lifecycleField(subtask.name, "derived"),
          execution: lifecycleField(task.execution, "derived"),
          story: lifecycleField(task.story, "derived"),
          module: lifecycleField(module, "derived"),
          parent: lifecycleField(task.id, "derived"),
          type: lifecycleField(task.type, "derived"),
          pri: lifecycleField(
            task.pri ?? 3,
            task.pri == null ? "default" : "derived",
          ),
          desc: lifecycleField(
            `<p style="color:#999;font-size:12px">[bzt:stage=${stage}]</p>`,
            "derived",
          ),
        },
        true,
      );
    });
    if (
      new Set(subtasks.map(({ name }) => name)).size !== subtasks.length ||
      task.children.some(
        ({ name, deleted }) =>
          !deleted && subtasks.some((subtask) => subtask.name === name),
      )
    )
      throw new BztError(
        "RULE_VIOLATION",
        "子任务标题需可唯一反查，不能重复创建。",
      );
    return executor.prepare(
      this.plan("task_create_subtasks", target, steps, [...new Set(accounts)]),
    );
  }

  private subtaskParent(target: Target) {
    const { task, module, executions } = target;
    const phase = detectStage(task, {
      prefixes: this.config.naming.taskPrefix,
    });
    if (
      task.parent !== null ||
      task.story === null ||
      module === null ||
      !executions.includes(task.execution) ||
      phase.stage === "unknown" ||
      phase.confidence !== "confirmed"
    )
      throw new BztError(
        "RULE_VIOLATION",
        "仅可在已关联迭代且阶段明确的一级任务下建立 L4 子任务。",
      );
    this.active(task);
    this.single(task);
    return { task, module, stage: phase.stage };
  }

  private assertHumanEffort() {
    if (this.options.channel === "ai")
      throw new BztError("PERMISSION_DENIED", "实际工时必须由用户本人填写。");
    if (this.options.channel !== "cli")
      throw new BztError("CAPABILITY_CLI_ONLY", "实际工时仅限人工 CLI 登记。");
  }

  private active(task: TaskDetail) {
    if (!["wait", "doing", "pause"].includes(task.status))
      throw new BztError("RULE_VIOLATION", "当前任务状态不允许此操作。");
  }

  private single(task: TaskDetail) {
    if (task.mode === "linear" || task.mode === "multi")
      throw new BztError("RULE_VIOLATION", "存量多人任务不能通过此操作改造。");
  }

  override async recheckAccess(plan: OperationPlan) {
    await this.authorizePlan(plan);
    const actions: Record<string, TaskLifecycleAction> = {
      task_create_subtasks: "subtasks",
      task_record_effort: "effort",
      task_assign: "assign",
      task_transition: "transition",
      task_comment: "comment",
      task_edit: "edit",
    };
    const action = actions[plan.kind];
    if (action === undefined)
      throw new BztError("PERMISSION_DENIED", "不支持此任务生命周期操作。");
    if (action === "effort") this.assertHumanEffort();
    for (const reference of plan.lifecycleTargets ?? []) {
      const target = await this.target(reference.id);
      if (reference.type !== "task" || reference.product !== target.product)
        throw new BztError("PLAN_STALE", "任务归属已变化，请重新预检。");
      await this.access(target, action);
      if (action === "subtasks") this.subtaskParent(target);
      if (action === "assign") this.single(target.task);
      const recipients = plan.steps.flatMap(({ fields }) => {
        const account = fields.assignedTo?.value;
        return typeof account === "string" ? [account] : [];
      });
      if (recipients.length) await this.assignees(target, recipients);
      for (const step of plan.steps)
        if (step.action === "task.edit")
          await this.validateEdit(target, step.fields);
    }
  }
}
