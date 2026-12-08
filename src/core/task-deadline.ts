import { z } from "zod";
import { civilDate } from "./calendar.ts";

const singleLineReason = z
  .string()
  .trim()
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
  .refine((value) => [...value].length <= 500);
export const taskDeadlineReason = singleLineReason.refine(
  (value) => !/[\p{Zl}\p{Zp}]/u.test(value) && [...value].length >= 2,
);

export const taskDeadlineAdjustInput = z.strictObject({
  taskId: z.int().positive(),
  expectedOldDeadline: civilDate.nullable(),
  expectedLastEditedDate: z.int().nonnegative().optional(),
  newDeadline: civilDate,
  reason: taskDeadlineReason,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/u),
});

export type TaskDeadlineAdjustInput = z.infer<typeof taskDeadlineAdjustInput>;

// Early receipts accepted one supplementary character. Only use this shape for replay.
export const taskDeadlineAdjustReplayInput = taskDeadlineAdjustInput.extend({
  reason: singleLineReason.refine((value) => value.length >= 2),
});
