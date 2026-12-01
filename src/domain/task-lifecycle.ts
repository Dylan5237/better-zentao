import { civilDate } from "../core/calendar.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import type { TaskWorkState } from "../core/dto/execution.ts";
import { taskRemainingHours } from "../core/dto/task-write.ts";
import { BztError } from "../core/errors.ts";
import type { Stage } from "./stage.ts";

// docs/03 N06/N07：阶段任务的禅道类型与拆解模板保持同一口径。
export const taskTypeByStage = {
  design: "design",
  review: "discuss",
  handoff: "request",
  dev: "devel",
  interface: "devel",
  test: "test",
  acceptance: "test",
  delivery: "affair",
} as const satisfies Record<Stage, string>;

export const taskTransitions = [
  "start",
  "pause",
  "restart",
  "cancel",
  "activate",
  "close",
  "finish",
] as const;
export type TaskTransition = (typeof taskTransitions)[number];
type Status = Task["status"];

const transitions: Record<Status, Partial<Record<TaskTransition, Status>>> = {
  wait: { start: "doing", cancel: "cancel" },
  doing: { pause: "pause", cancel: "cancel", finish: "done" },
  pause: { restart: "doing", cancel: "cancel" },
  done: { close: "closed", activate: "doing" },
  cancel: { close: "closed", activate: "wait" },
  closed: { activate: "doing" },
  changed: {},
};

// The native finish edge is modeled but the executable capability remains disabled.
export function taskTransition(
  status: Status,
  action: TaskTransition,
  activateTo?: "wait" | "doing",
): Status {
  const target = transitions[status][action];
  if (
    !target ||
    (activateTo !== undefined &&
      (action !== "activate" || (status !== "cancel" && activateTo !== target)))
  )
    throw new BztError("RULE_VIOLATION", "当前任务状态不允许此流转。");
  return activateTo ?? target;
}

export function assertTaskFlowLeaf(
  task: TaskDetail,
  action: TaskTransition | "effort",
) {
  if (task.mode === "linear" || task.mode === "multi" || task.team.length)
    throw new BztError("RULE_VIOLATION", "多人或串行任务请在禅道处理。");
  if (task.isParent || task.children.some(({ deleted }) => !deleted))
    throw new BztError(
      "RULE_VIOLATION",
      "此动作只支持叶子任务，父任务请在禅道处理。",
    );
  // The native pause of a leaf does not recalculate its parent.
  if (task.parent !== null && action !== "pause")
    throw new BztError(
      "RULE_VIOLATION",
      "此动作会联动父任务，子任务请在禅道处理。",
    );
  if (action === "cancel" && task.fromBug != null)
    throw new BztError("RULE_VIOLATION", "取消会修改关联缺陷，请在禅道处理。");
}

export function needsRunningTaskScope(ability: string): boolean {
  return (
    ability === "task.start" ||
    ability === "task.restart" ||
    ability === "task.recordEffort"
  );
}

export function assertTaskWorkStarted(
  task: TaskDetail,
  scope: TaskWorkState,
): void {
  if (
    scope.execution !== task.execution ||
    (task.project != null && scope.project !== task.project) ||
    scope.executionStatus !== "doing" ||
    scope.projectStatus !== "doing" ||
    scope.programStatuses.some(
      (status) => !["doing", "suspended", "closed", "done"].includes(status),
    )
  )
    throw new BztError(
      "RULE_VIOLATION",
      "请先在禅道处理执行、项目或项目集的状态，以免任务动作自动启动上级。",
    );
}

export function taskHasEditSensitiveFacts(task: TaskDetail): boolean {
  return (
    task.status !== "wait" ||
    task.consumed !== 0 ||
    task.realStarted != null ||
    task.finishedDate != null ||
    task.finishedBy != null ||
    task.canceledDate != null ||
    task.canceledBy != null ||
    task.closedDate != null ||
    task.closedBy != null ||
    Boolean(task.closedReason)
  );
}

export function assertTaskEditFacts(
  task: TaskDetail,
  proposedEstimate?: number,
): number | null {
  if (taskHasEditSensitiveFacts(task))
    throw new BztError(
      "RULE_VIOLATION",
      "禅道普通编辑可能清空任务的实际事实，请在禅道编辑此任务。",
    );
  const estimate = proposedEstimate ?? task.estimate;
  const expectedLeft = estimate !== null && estimate > 0 ? estimate : task.left;
  if (proposedEstimate === undefined && expectedLeft !== task.left)
    throw new BztError(
      "RULE_VIOLATION",
      "禅道普通编辑可能重置已有剩余工时，请在禅道编辑此任务。",
    );
  return expectedLeft;
}

export function assertTaskSubtaskExecution(
  task: TaskDetail,
  scope: TaskWorkState,
): void {
  if (
    scope.execution !== task.execution ||
    (task.project != null && scope.project !== task.project) ||
    !["wait", "doing"].includes(scope.executionStatus)
  )
    throw new BztError(
      "RULE_VIOLATION",
      "无法确认任务所属执行处于可拆分状态。",
    );
  if (scope.executionType === "kanban")
    throw new BztError("RULE_VIOLATION", "看板执行不支持拆分 L4 子任务。");
  if (!task.isParent && (task.consumed !== 0 || task.realStarted != null))
    throw new BztError(
      "RULE_VIOLATION",
      "任务已有实际开始或工时，原生拆分可能额外复制任务，请在禅道处理。",
    );
}

export const singleAssigneePattern = /^[^\s,，、;；]+$/u;

// 22.6 closes a task by replacing assignedTo with the reserved account "closed".
export function taskLifecycleOwner(task: TaskDetail): string | null {
  if (
    task.status !== "closed" ||
    (task.assignedTo && task.assignedTo !== "closed")
  )
    return task.assignedTo ?? null;
  const latest = task.actions.reduce<(typeof task.actions)[number] | undefined>(
    (last, row) =>
      row.history?.some(
        ({ field }) => field === "status" || field === "assignedTo",
      ) &&
      (last === undefined || row.id > last.id)
        ? row
        : last,
    undefined,
  );
  if (latest?.action.toLowerCase() !== "closed") return null;
  const status = latest.history?.filter(({ field }) => field === "status");
  const assignment = latest.history?.filter(
    ({ field }) => field === "assignedTo",
  );
  const owner = assignment?.[0]?.old;
  return status?.length === 1 &&
    status[0]?.new === "closed" &&
    (status[0]?.old === "done" || status[0]?.old === "cancel") &&
    assignment?.length === 1 &&
    assignment[0]?.new === "closed" &&
    typeof owner === "string" &&
    owner !== "closed" &&
    singleAssigneePattern.test(owner)
    ? owner
    : null;
}

// docs/03 N08: one account, not a list of collaborators.
export function assertSingleAssignee(account: string): string {
  if (!singleAssigneePattern.test(account))
    throw new BztError("INVALID_INPUT", "任务只能指定一个负责人账号。");
  return account;
}

export function assertTaskDates(
  start: string | null,
  end: string | null,
): void {
  if (
    (start !== null && !civilDate.safeParse(start).success) ||
    (end !== null && !civilDate.safeParse(end).success) ||
    (start !== null && end !== null && start > end)
  )
    throw new BztError("INVALID_INPUT", "预计日期无效或预计开始晚于截止日期。");
}

export function assertEffortInput(
  channel: string,
  { date, consumed, left }: { date: string; consumed: number; left: number },
): void {
  if (channel === "ai")
    throw new BztError("PERMISSION_DENIED", "实际工时必须由用户本人填写。");
  if (
    !civilDate.safeParse(date).success ||
    !taskRemainingHours.safeParse(consumed).success ||
    !taskRemainingHours.safeParse(left).success
  )
    throw new BztError(
      "INVALID_INPUT",
      "请录入有效日期、正数消耗和正数剩余工时，工时最多保留两位小数。",
    );
}

export type TaskLifecycleAction =
  "read" | "edit" | "assign" | "transition" | "effort" | "comment" | "subtasks";

export function assertTaskAccess(
  role: string,
  action: TaskLifecycleAction,
  scope: {
    readonly own: boolean;
    readonly team: boolean;
    readonly design: boolean;
    readonly designModule: boolean;
  },
): void {
  const { own, team, design, designModule } = scope;
  if (
    (role === "RM" && (action === "effort" ? own && team : team)) ||
    (role === "RD" && own && action !== "assign") ||
    (role === "DM" &&
      design &&
      designModule &&
      ["read", "edit", "assign", "comment"].includes(action)) ||
    (role === "DS" &&
      design &&
      own &&
      ["read", "edit", "comment"].includes(action)) ||
    ((role === "QA" || role === "QA_LEAD") && own && action === "read")
  )
    return;
  throw new BztError("PERMISSION_DENIED", "当前职责无权对该任务执行此操作。");
}
