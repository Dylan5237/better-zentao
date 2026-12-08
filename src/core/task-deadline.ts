import { z } from "zod";
import { civilDate } from "./calendar.ts";

export const nativeDeadlineBlankReason = "未填写（禅道原生修改）";
export const nativeDeadlinePrivateReason = "详情请在禅道查看";

const singleLineReason = z
  .string()
  .trim()
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
  .refine((value) => [...value].length <= 500);
export const taskDeadlineReason = singleLineReason.refine(
  (value) => !/[\p{Zl}\p{Zp}]/u.test(value) && [...value].length >= 2,
);
const workbenchDeadlineRequestId = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/u);
export const deadlineChangeRequestId = z.union([
  workbenchDeadlineRequestId,
  z
    .string()
    .regex(/^zentao-action:(?:dry-run:)?[A-Za-z0-9_-]{1,64}:[1-9]\d{0,15}$/u),
]);

export const taskDeadlineAdjustInput = z.strictObject({
  taskId: z.int().positive(),
  expectedOldDeadline: civilDate.nullable(),
  expectedLastEditedDate: z.int().nonnegative().optional(),
  newDeadline: civilDate,
  reason: taskDeadlineReason,
  requestId: workbenchDeadlineRequestId,
});

export type TaskDeadlineAdjustInput = z.infer<typeof taskDeadlineAdjustInput>;

// Early receipts accepted one supplementary character. Only use this shape for replay.
export const taskDeadlineAdjustReplayInput = taskDeadlineAdjustInput.extend({
  reason: singleLineReason.refine((value) => value.length >= 2),
});

export const deadlineReviewInput = z.discriminatedUnion("resolution", [
  z.strictObject({
    requestId: deadlineChangeRequestId,
    resolution: z.literal("link_workbench"),
    workbenchRequestId: workbenchDeadlineRequestId,
  }),
  z.strictObject({
    requestId: deadlineChangeRequestId,
    resolution: z.literal("confirm_native"),
  }),
]);
export type DeadlineReviewInput = z.infer<typeof deadlineReviewInput>;
