import { z } from "zod";
import {
  taskLifecycleContracts as contract,
  type TaskTransitionInput,
} from "../contracts/lifecycle/task-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import {
  formatLocalDate,
  formatLocalDateTime,
  parseZentaoDateTime,
} from "../core/calendar.ts";
import { BztError } from "../core/errors.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import {
  taskActionHours,
  taskEffortFields,
  taskRemainingHours,
} from "../core/dto/task-write.ts";
import { detectStage } from "../domain/stage.ts";
import {
  assertEffortInput,
  assertSingleAssignee,
  assertTaskDates,
  assertTaskFlowLeaf,
  assertTaskEditFacts,
  assertTaskWorkStarted,
  assertTaskSubtaskExecution,
  needsRunningTaskScope,
  taskTransition,
  taskLifecycleOwner,
  taskTransitions,
  type TaskLifecycleAction,
  type TaskTransition,
} from "../domain/task-lifecycle.ts";
import {
  latestId,
  lifecycleHistory,
  taskCloseReadbackBasis,
  taskStartReadbackBasis,
  taskEffortRevision,
  taskEditFactsRevision,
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
const taskEditEvidenceFields = new Set([
  "priorTaskRevision",
  "expectedEditFacts",
  "expectedEditLeft",
]);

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

  private managedTeams(target: Target, assignee = target.task.assignedTo) {
    const { product, module } = target;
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
          teamContains(team, assignee),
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
    const assignee =
      action === "read" || action === "transition"
        ? taskLifecycleOwner(task)
        : task.assignedTo;
    const own = assignee === this.account;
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
        assignee &&
        team.includes(assignee) &&
        ([this.account, ...designers].includes(assignee) ||
          (task.type !== "test" && this.config.roles.DS?.includes(assignee)))
      )
        return;
    }
    if (
      this.role === "RM" &&
      this.managedTeams(target, assignee).length &&
      (action !== "effort" || own)
    ) {
      const team = await executionTeam();
      if (assignee && team.includes(assignee) && team.includes(this.account))
        return;
    }
    throw new BztError("PERMISSION_DENIED", "当前职责无权对该任务执行此操作。");
  }

  private async allowedAssignees(target: Target) {
    const team = await this.provider.getExecutionTeam(target.task.execution);
    if (this.role === "RM") {
      const teams = this.managedTeams(target, taskLifecycleOwner(target.task));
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
        (field) =>
          !taskEditEvidenceFields.has(field) &&
          !this.editFields(target).includes(field),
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

  private readEfforts(taskId: number) {
    return this.provider.getTaskEfforts(taskId).catch(() => null);
  }

  private async detail(
    target: Target,
    effortRead = this.readEfforts(target.task.id),
  ) {
    const { actions, estimate, consumed, left, children, ...task } =
      target.task;
    const gaps: { source: string; reason: string }[] = [];
    const efforts = await effortRead;
    if (efforts === null)
      gaps.push({
        source: `task:${task.id}:effort`,
        reason: "无法从禅道工时明细接口确认记录。",
      });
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
    const effortRead = this.readEfforts(taskId);
    const [detail, actions] = await Promise.all([
      this.detail(target, effortRead),
      this.availableActions(target, team, effortRead),
    ]);
    return { ...detail, actions };
  }

  private async availableActions(
    target: Target,
    team: () => Promise<readonly string[]>,
    effortRead: ReturnType<TaskLifecycleService["readEfforts"]>,
  ) {
    const check = this.capabilityChecker();
    return Promise.all([
      this.availability(
        { action: "edit", fields: this.editFields(target) },
        async () => {
          await this.access(target, "edit", team);
          await check("task.edit");
          this.active(target.task);
          assertTaskEditFacts(target.task);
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
        await this.subtaskParent(target);
      }),
      this.availability({ action: "record-effort" }, async () => {
        this.assertHumanEffort();
        await this.access(target, "effort", team);
        await check("task.recordEffort");
        this.effortTask(target.task);
        await this.workStarted(target.task);
        if ((await effortRead) === null)
          throw new BztError(
            "ZENTAO_SCHEMA_MISMATCH",
            "无法读取专用工时明细，当前不能登记工时。",
          );
      }),
      ...taskTransitions.map((transition) =>
        this.transitionAvailability(target, transition, check, team),
      ),
    ]);
  }

  private async transitionAvailability(
    target: Target,
    transition: TaskTransition,
    check: (capability: string) => Promise<void>,
    team: () => Promise<readonly string[]>,
  ) {
    let choices:
      ReturnType<TaskLifecycleService["transitionChoices"]> | undefined;
    const entry = await this.availability(
      { action: "transition", transition },
      async () => {
        await check(`task.${transition}`);
        await this.access(target, "transition", team);
        const available = this.transitionChoices(target.task, transition);
        if (needsRunningTaskScope(`task.${transition}`))
          await this.workStarted(target.task);
        if (
          transition === "activate" &&
          target.task.status === "closed" &&
          available.assignedTo
        )
          await this.assignees(target, [available.assignedTo]);
        choices = available;
      },
    );
    if (!choices) return entry;
    const {
      fields,
      requiredFields,
      activateStatuses,
      recordedStart,
      timezone,
    } = choices;
    return {
      ...entry,
      fields,
      requiredFields,
      activateStatuses,
      recordedStart,
      timezone,
    };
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
        await this.subtaskParent(target);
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
    assertTaskEditFacts(target.task);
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
    const expectedLeft = assertTaskEditFacts(target.task, patch.estimate);
    assertTaskDates(
      patch.estStarted ?? target.task.estStarted,
      patch.deadline ?? target.task.deadline,
    );
    const fields = lifecycleFields(patch);
    await this.validateEdit(target, fields);
    fields.priorTaskRevision = this.taskBasis(target);
    fields.expectedEditFacts = lifecycleField(
      taskEditFactsRevision(target.task),
      "derived",
    );
    fields.expectedEditLeft = lifecycleField(expectedLeft, "derived");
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
    const input = parseLifecycle(contract.task_transition, raw);
    const { taskId, action } = input;
    this.assertHumanTransition(action);
    const ability = `task.${action}`;
    const executor = await this.forWrite(ability);
    const target = await this.target(taskId);
    await this.access(target, "transition");
    const fields = this.transitionFields(target, input);
    if (needsRunningTaskScope(ability)) await this.workStarted(target.task);
    if (
      action === "activate" &&
      target.task.status === "closed" &&
      typeof fields.assignedTo?.value === "string"
    )
      await this.assignees(target, [fields.assignedTo.value]);
    const step = this.step(target, ability, fields);
    if (action === "close")
      step.readbackBasis = taskCloseReadbackBasis(target.task);
    if (action === "start" || action === "restart")
      step.readbackBasis = taskStartReadbackBasis(target.task);
    return executor.prepare(this.plan("task_transition", target, [step]));
  }

  async recordEffort(raw: unknown) {
    this.assertHumanEffort();
    const { taskId, ...entry } = parseLifecycle(
      contract.task_record_effort,
      raw,
    );
    assertEffortInput(this.options.channel, entry);
    const executor = await this.forWrite("task.recordEffort");
    const target = await this.target(taskId);
    await this.access(target, "effort");
    const { actualStart, consumed } = this.effortTask(target.task);
    await this.workStarted(target.task);
    const efforts = await this.provider.getTaskEfforts(taskId);
    if (
      entry.date < formatLocalDate(actualStart, this.config.timezone) ||
      entry.date >
        formatLocalDate(this.options.clock(), this.config.timezone) ||
      efforts.some(({ date }) => date > entry.date)
    )
      throw new BztError(
        "INVALID_INPUT",
        "登记日期须在实际开始与今天之间，并且不早于最后一条工时记录。",
      );
    const fields = lifecycleFields(
      parseLifecycle(taskEffortFields, {
        ...entry,
        work: plainLifecycleText(entry.work),
      }),
    );
    fields.priorTaskRevision = this.taskBasis(target);
    fields.expectedConsumed = lifecycleField(
      Number((consumed + entry.consumed).toFixed(2)),
      "derived",
    );
    fields.expectedRealStartedAt = lifecycleField(actualStart, "derived");
    fields.priorEffortId = lifecycleField(latestId(efforts), "derived");
    fields.priorEffortRevision = lifecycleField(
      taskEffortRevision(efforts),
      "derived",
    );
    return executor.prepare(
      this.plan("task_record_effort", target, [
        this.step(target, "task.recordEffort", fields),
      ]),
    );
  }

  private taskBasis(target: Target) {
    return lifecycleField(
      taskLifecycleSnapshot(target.task, target.product).revision ?? "",
      "derived",
    );
  }

  private assertHumanTransition(action: TaskTransition) {
    if (action === "finish")
      throw new BztError(
        "CAPABILITY_DISABLED",
        "普通入口暂不开放任务完成，请在禅道处理。",
      );
    if (action === "start" && !["gui", "cli"].includes(this.options.channel))
      throw new BztError(
        "PERMISSION_DENIED",
        "开始任务须由有权操作者本人核对实际开始时间。",
      );
  }

  private knownConsumed(task: TaskDetail): number {
    const value = taskActionHours.safeParse(task.consumed);
    if (!value.success)
      throw new BztError(
        "RULE_VIOLATION",
        "禅道尚无可核对的已耗工时，请在禅道处理。",
      );
    return value.data;
  }

  private transitionChoices(task: TaskDetail, action: TaskTransition) {
    this.assertHumanTransition(action);
    assertTaskFlowLeaf(task, action);
    const defaultStatus = taskTransition(task.status, action);
    const fields: string[] = [];
    const requiredFields: string[] = [];
    if (action !== "start" && action !== "restart" && action !== "activate")
      return { defaultStatus, fields, requiredFields };

    const assignedTo =
      action === "activate" ? taskLifecycleOwner(task) : task.assignedTo;
    if (!assignedTo || assignedTo === "closed")
      throw new BztError(
        "RULE_VIOLATION",
        "无法确认此任务的负责人，请在禅道处理。",
      );
    assertSingleAssignee(assignedTo);
    const consumed = this.knownConsumed(task);
    const nativeStart = task.realStarted ?? null;
    const timezone = this.config.timezone;
    const recordedStart =
      nativeStart === null
        ? undefined
        : formatLocalDateTime(nativeStart, timezone);
    if (
      nativeStart !== null &&
      (nativeStart > this.options.clock() ||
        parseZentaoDateTime(recordedStart, timezone) !== nativeStart)
    )
      throw new BztError(
        "RULE_VIOLATION",
        "禅道记录的实际开始时间无法可靠复用，请在禅道处理。",
      );
    if (
      !recordedStart &&
      (action === "restart" ||
        (action === "activate" && defaultStatus === "doing"))
    )
      throw new BztError(
        "RULE_VIOLATION",
        "此动作需要禅道已记录的实际开始时间。",
      );
    if (action === "start" && !recordedStart) {
      fields.push("realStarted");
      requiredFields.push("realStarted");
    }
    const activateStatuses =
      action !== "activate"
        ? undefined
        : defaultStatus === "doing"
          ? (["doing"] as const)
          : recordedStart
            ? (["wait", "doing"] as const)
            : (["wait"] as const);
    if (activateStatuses) fields.push("activateTo");
    fields.push("left");
    if (!taskRemainingHours.safeParse(task.left).success)
      requiredFields.push("left");
    return {
      defaultStatus,
      fields,
      requiredFields,
      activateStatuses,
      recordedStart,
      assignedTo,
      consumed,
      timezone,
    };
  }

  private transitionFields(
    target: Target,
    input: TaskTransitionInput,
  ): OperationStep["fields"] {
    const { task } = target;
    const { action } = input;
    const choice = this.transitionChoices(task, action);
    const activateTo =
      input.action === "activate" ? input.activateTo : undefined;
    if (
      activateTo !== undefined &&
      !choice.activateStatuses?.some((status) => status === activateTo)
    )
      throw new BztError(
        "RULE_VIOLATION",
        "当前任务没有足够的原生记录支持该激活状态。",
      );
    const fields: OperationStep["fields"] = {
      expectedStatus: lifecycleField(
        activateTo ?? choice.defaultStatus,
        "derived",
      ),
      priorTaskRevision: this.taskBasis(target),
      expectedRealStartedAt: lifecycleField(
        task.realStarted ?? null,
        "derived",
      ),
      expectedConsumed: lifecycleField(task.consumed, "derived"),
    };
    if (action !== "start" && action !== "restart" && action !== "activate")
      return fields;
    const left = taskRemainingHours.safeParse(input.left ?? task.left);
    if (!left.success)
      throw new BztError("INVALID_INPUT", "请填写正数剩余工时，最多两位小数。");
    if (!choice.assignedTo || choice.consumed === undefined)
      throw new BztError("RULE_VIOLATION", "任务缺少可信的负责人或已耗工时。");
    fields.assignedTo = lifecycleField(choice.assignedTo, "derived");
    fields.left = lifecycleField(
      left.data,
      input.left === undefined ? "derived" : "user",
    );
    if (action === "activate") return fields;

    const enteredStart = action === "start" ? input.realStarted : undefined;
    const time = choice.recordedStart ?? enteredStart;
    const actualStart = parseZentaoDateTime(time, this.config.timezone);
    if (!time || actualStart === null || actualStart > this.options.clock())
      throw new BztError(
        "INVALID_INPUT",
        "请按业务时区填写有效且不晚于现在的实际开始时间。",
      );
    if (
      choice.recordedStart &&
      enteredStart &&
      enteredStart !== choice.recordedStart
    )
      throw new BztError(
        "RULE_VIOLATION",
        "实际开始时间已由禅道记录，请复用该记录。",
      );
    fields.realStarted = lifecycleField(
      time,
      choice.recordedStart ? "derived" : "user",
    );
    fields.expectedRealStartedAt = lifecycleField(actualStart, "derived");
    fields.consumed = lifecycleField(choice.consumed, "derived");
    return fields;
  }

  private effortTask(task: TaskDetail) {
    assertTaskFlowLeaf(task, "effort");
    if (
      task.status !== "doing" ||
      task.realStarted == null ||
      task.realStarted > this.options.clock()
    )
      throw new BztError(
        "RULE_VIOLATION",
        "只能在禅道已记录实际开始的进行中任务上登记工时。",
      );
    return {
      actualStart: task.realStarted,
      consumed: this.knownConsumed(task),
    };
  }

  private async workStarted(task: TaskDetail) {
    assertTaskWorkStarted(
      task,
      await this.provider.getTaskWorkState(task.execution),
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
    const { task, module, stage } = await this.subtaskParent(target);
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

  private async subtaskParent(target: Target) {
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
    assertTaskSubtaskExecution(
      task,
      await this.provider.getTaskWorkState(task.execution),
    );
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
      if (action === "subtasks") await this.subtaskParent(target);
      if (action === "assign") this.single(target.task);
      const recipients = plan.steps.flatMap(
        ({ action: capability, fields }) => {
          if (
            capability !== "task.assign" &&
            capability !== "task.create.subtask" &&
            !(capability === "task.activate" && target.task.status === "closed")
          )
            return [];
          const account = fields.assignedTo?.value;
          return typeof account === "string" ? [account] : [];
        },
      );
      if (recipients.length) await this.assignees(target, recipients);
      for (const step of plan.steps)
        if (step.action === "task.edit")
          await this.validateEdit(target, step.fields);
    }
  }
}
