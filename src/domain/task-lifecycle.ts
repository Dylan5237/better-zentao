import { civilDate } from "../core/calendar.ts";
import type { Task } from "../core/dto/task.ts";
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

export const singleAssigneePattern = /^[^\s,，、;；]+$/u;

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
    !Number.isFinite(consumed) ||
    consumed <= 0 ||
    !Number.isFinite(left) ||
    left < 0
  )
    throw new BztError(
      "INVALID_INPUT",
      "请录入有效的工作日期、正数消耗工时与非负剩余工时。",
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
