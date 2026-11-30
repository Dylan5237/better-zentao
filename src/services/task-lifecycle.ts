import { taskLifecycleContracts as contract } from "../contracts/lifecycle/task-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import { BztError } from "../core/errors.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { detectStage } from "../domain/stage.ts";
import {
  assertEffortInput,
  assertSingleAssignee,
  assertTaskAccess,
  assertTaskDates,
  taskTransition,
  type TaskLifecycleAction,
} from "../domain/task-lifecycle.ts";
import {
  latestId,
  lifecycleHistory,
  taskLifecycleSnapshot,
} from "./lifecycle-evidence.ts";
import {
  LifecycleSession,
  lifecycleField,
  lifecycleFields,
  parseLifecycle,
  plainLifecycleText,
  type LifecycleOptions,
} from "./lifecycle-session.ts";

type Target = {
  task: TaskDetail;
  product: number;
  module: number | null;
  executions: readonly number[];
};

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
      const project = task.project ?? execution?.project;
      if (project !== undefined && project !== null) {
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

  private async access(target: Target, action: TaskLifecycleAction) {
    const { task, product, module } = target;
    const configured = this.config.modules[`${product}:${module}`];
    const teams = Object.entries(this.config.teams).filter(
      ([key, team]) =>
        team.lead === this.account &&
        (!configured?.team || key === configured.team),
    );
    const needsTeam = this.options.role === "RM" && teams.length > 0;
    const members = needsTeam
      ? await this.provider.getExecutionTeam(task.execution)
      : [];
    const stage = detectStage(task, {
      prefixes: this.config.naming.taskPrefix,
    });
    assertTaskAccess(this.options.role, action, {
      own: task.assignedTo === this.account,
      team:
        members.includes(this.account) &&
        task.assignedTo != null &&
        members.includes(task.assignedTo) &&
        teams.some(([, team]) =>
          [team.lead, ...team.members].includes(task.assignedTo ?? ""),
        ),
      design:
        ["design", "review", "handoff", "acceptance"].some(
          (phase) => stage.stage === phase,
        ) && stage.confidence === "confirmed",
      designModule:
        this.account ===
        (configured?.designLead ??
          this.config.moduleDefaults[product]?.designLead),
    });
  }

  private async assignees(target: Target, accounts: readonly string[]) {
    const execution = target.task.execution;
    const [users, team] = await Promise.all([
      this.provider.listUsers(),
      this.provider.getExecutionTeam(execution),
    ]);
    if (users.truncated)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "人员目录不完整，无法验证负责人。",
      );
    const moduleTeam =
      this.config.modules[`${target.product}:${target.module}`]?.team;
    const managed = Object.entries(this.config.teams).filter(
      ([key, team]) =>
        team.lead === this.account &&
        (moduleTeam === undefined || key === moduleTeam),
    );
    for (const account of accounts) {
      assertSingleAssignee(account);
      if (
        this.options.role === "RM" &&
        !managed.some(
          ([, team]) =>
            (team.lead === account || team.members.includes(account)) &&
            (team.lead === target.task.assignedTo ||
              (target.task.assignedTo != null &&
                team.members.includes(target.task.assignedTo))),
        )
      )
        throw new BztError(
          "PERMISSION_DENIED",
          "不可把任务指派给本团队外的人员。",
        );
      if (
        !team.includes(account) ||
        !users.items.some((user) => !user.deleted && user.account === account)
      )
        throw new BztError(
          "NOT_FOUND",
          "负责人不在有效人员目录或该执行团队内。",
        );
    }
  }

  private async validateEdit(target: Target, fields: OperationStep["fields"]) {
    const { task, product, executions } = target;
    const execution = fields.execution?.value;
    const module = fields.module?.value;
    if (typeof module === "number") {
      if (
        !(await this.provider.listProductModules(product)).some(
          ({ id }) => id === module,
        )
      )
        throw new BztError("NOT_FOUND", "目标模块不属于该产品。");
      if (
        this.options.role !== "RM" &&
        this.options.role !== "DM" &&
        module !== target.module
      )
        throw new BztError("PERMISSION_DENIED", "当前职责不可调整任务模块。");
      await this.access({ ...target, module }, "edit");
    }
    if (typeof execution === "number" && execution !== task.execution) {
      if (this.options.role !== "RM" || task.parent !== null || task.isParent)
        throw new BztError(
          "PERMISSION_DENIED",
          "仅团队主管可为非父子任务调整执行。",
        );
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
      await this.access({ ...target, task: { ...task, execution } }, "edit");
    }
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
    if (this.options.channel !== "cli")
      throw new BztError("CAPABILITY_CLI_ONLY", "实际工时仅限人工 CLI 登记。");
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
    const { task, module, executions } = target;
    const { stage, confidence } = detectStage(task, {
      prefixes: this.config.naming.taskPrefix,
    });
    if (
      task.parent !== null ||
      task.story === null ||
      module === null ||
      !executions.includes(task.execution) ||
      stage === "unknown" ||
      confidence !== "confirmed"
    )
      throw new BztError(
        "RULE_VIOLATION",
        "仅可在已关联迭代且阶段明确的一级任务下建立 L4 子任务。",
      );
    this.active(task);
    this.single(task);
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

  private active(task: TaskDetail) {
    if (!["wait", "doing", "pause"].includes(task.status))
      throw new BztError("RULE_VIOLATION", "当前任务状态不允许此操作。");
  }

  private single(task: TaskDetail) {
    if (task.mode === "linear" || task.mode === "multi")
      throw new BztError("RULE_VIOLATION", "存量多人任务不能通过此操作改造。");
  }

  protected override async recheckAccess(plan: OperationPlan) {
    await this.authorize();
    const action: TaskLifecycleAction =
      plan.kind === "task_create_subtasks"
        ? "subtasks"
        : plan.kind === "task_record_effort"
          ? "effort"
          : plan.kind === "task_assign"
            ? "assign"
            : plan.kind === "task_transition"
              ? "transition"
              : plan.kind === "task_comment"
                ? "comment"
                : "edit";
    for (const reference of plan.lifecycleTargets ?? []) {
      const target = await this.target(reference.id);
      await this.access(target, action);
      for (const step of plan.steps) {
        const assigned = step.fields.assignedTo?.value;
        if (typeof assigned === "string")
          await this.assignees(target, [assigned]);
        if (step.action === "task.edit")
          await this.validateEdit(target, step.fields);
      }
    }
  }
}
