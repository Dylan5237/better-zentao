import { z } from "zod";
import { BztError } from "../core/errors.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import {
  taskDeadlineAdjustInput,
  type TaskDeadlineAdjustInput,
} from "../core/task-deadline.ts";
import { assertCapabilityExecutable } from "./capabilities.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";
import { getTaskDetail, type TaskReadBoundary } from "./task.ts";

export function assertTaskDeadlineEditable(
  task: TaskDetail,
  account: string,
): void {
  if (task.deleted !== false || task.assignedTo !== account)
    throw new BztError("PERMISSION_DENIED", "只能调整本人可见且未删除的任务。");
  if (task.mode === "linear" || task.mode === "multi" || task.team.length > 0)
    throw new BztError(
      "CAPABILITY_UNVERIFIED",
      "多人任务改期后的团队记录保留尚未在 #29 验证，请在禅道页面调整。",
    );
  if (
    task.isParent ||
    task.children.length > 0 ||
    !["wait", "doing", "pause", "changed"].includes(task.status) ||
    (["doing", "pause"].includes(task.status) && task.left === 0)
  )
    throw new BztError(
      "RULE_VIOLATION",
      "仅可调整可继续执行的未完成叶子任务。",
    );
}

export function assertTaskDeadlineChange(
  task: TaskDetail,
  account: string,
  input: TaskDeadlineAdjustInput,
): void {
  if (task.id !== input.taskId)
    throw new BztError("NOT_FOUND", "任务回读编号不一致。");
  assertTaskDeadlineEditable(task, account);
  if (
    task.deadline !== input.expectedOldDeadline ||
    (input.expectedLastEditedDate !== undefined &&
      task.lastEditedDate !== input.expectedLastEditedDate)
  )
    throw new BztError("PLAN_STALE", "任务已变化，请刷新后重新提交。");
  if (
    input.newDeadline === task.deadline ||
    (task.estStarted && input.newDeadline < task.estStarted)
  )
    throw new BztError(
      "INVALID_INPUT",
      "新截止日期须与原日期不同且不得早于预计开始日期。",
    );
}

export type TaskDeadlineWriteResult =
  { state: "confirmed"; task: TaskDetail } | { state: "failed" | "unknown" };

export async function updateTaskDeadline(
  client: ZentaoReadClient,
  input: TaskDeadlineAdjustInput,
  options: TaskReadBoundary & {
    readonly instanceVersion?: string;
    readonly capabilityGuard?: () => void;
    readonly beforeDispatch?: (current: TaskDetail) => void | Promise<void>;
    readonly isDispatchAuthorized?: () => boolean;
  } = {},
): Promise<TaskDeadlineWriteResult> {
  const validated = taskDeadlineAdjustInput.safeParse(input);
  if (!validated.success)
    throw new BztError("INVALID_INPUT", "任务改期参数不合法。");
  const { taskId, newDeadline } = validated.data;
  const guard =
    options.capabilityGuard ??
    (() =>
      assertCapabilityExecutable("task.deadline.update", {
        instanceVersion: options.instanceVersion,
      }));
  guard();
  const { account } = getReadClient(client);
  const { http } = getReadClient(client, "write");
  let before: TaskDetail | undefined;
  try {
    await http.write(
      {
        method: "PUT",
        pathTemplate: "/api.php/v1/tasks/{id}",
        params: { id: taskId },
        objectId: taskId,
        body: { deadline: newDeadline },
        allowReceiptMessage: true,
        signal: options.signal,
        isAuthorized: () =>
          options.isAuthorized?.() !== false &&
          options.isDispatchAuthorized?.() !== false,
        beforeSend: async () => {
          const current = await getTaskDetail(client, taskId, options);
          assertTaskDeadlineChange(current, account, validated.data);
          await options.beforeDispatch?.(current);
          before = current;
        },
      },
      z.object({}),
    );
  } catch (error) {
    if (
      !before ||
      (error instanceof BztError && error.details?.phase === "pre_send")
    )
      throw error;
    if (
      error instanceof BztError &&
      error.code === "ZENTAO_BUSINESS_ERROR" &&
      error.details?.status !== 409
    )
      return { state: "failed" };
    if (
      error instanceof BztError &&
      ["PERMISSION_DENIED", "NOT_FOUND"].includes(error.code)
    )
      return { state: "failed" };
    if (error instanceof BztError && error.details?.status === 409)
      throw new BztError("PLAN_STALE", "禅道任务已变化，请刷新后重新提交。");
  }
  try {
    const task = await getTaskDetail(client, taskId, options);
    const comparable = [
      "name",
      "assignedTo",
      "estimate",
      "left",
      "consumed",
      "status",
      "deleted",
    ] as const;
    if (
      before &&
      task.id === taskId &&
      task.deleted === false &&
      task.deadline === newDeadline &&
      comparable.every((field) => before?.[field] === task[field])
    )
      return { state: "confirmed", task };
  } catch {
    // 派发后读不到任务时只保留未决回执。
  }
  return { state: "unknown" };
}
