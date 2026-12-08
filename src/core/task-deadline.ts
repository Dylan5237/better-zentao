import { z } from "zod";
import { civilDate } from "./calendar.ts";

export const taskDeadlineReason = z
  .string()
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
  .transform((value) => value.trim())
  // 保留既有最小长度校验，使旧请求可以使用原始原因反查。
  .refine((value) => value.length >= 2 && [...value].length <= 500);

export const taskDeadlineAdjustInput = z.strictObject({
  taskId: z.int().positive(),
  expectedOldDeadline: civilDate.nullable(),
  expectedLastEditedDate: z.int().nonnegative().optional(),
  newDeadline: civilDate,
  reason: taskDeadlineReason,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/u),
});

export type TaskDeadlineAdjustInput = z.infer<typeof taskDeadlineAdjustInput>;
