import { z } from "zod";
import { civilDate } from "./calendar.ts";

export const taskDeadlineAdjustInput = z.strictObject({
  taskId: z.int().positive(),
  expectedOldDeadline: civilDate.nullable(),
  expectedLastEditedDate: z.int().nonnegative().optional(),
  newDeadline: civilDate,
  reason: z
    .string()
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
    .pipe(z.string().trim().min(2).max(500)),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/u),
});

export type TaskDeadlineAdjustInput = z.infer<typeof taskDeadlineAdjustInput>;
