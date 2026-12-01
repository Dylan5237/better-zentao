import { z } from "zod";

export const normalizedMonthSchema = z
  .string()
  .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/u);
export const flowMonthSchema = z
  .string()
  .trim()
  .pipe(z.union([normalizedMonthSchema, z.enum(["本月", "下月", "上月"])]));

const text = z.string().trim().min(1);
export const cleanupSchema = z.strictObject({
  scope: z.strictObject({
    team: text.optional(),
    execution: text.optional(),
    beforeMonth: flowMonthSchema.optional(),
  }),
  classes: z.array(z.enum(["A", "B", "C"])).optional(),
  reason: text.optional(),
});
