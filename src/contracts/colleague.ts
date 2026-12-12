import { z } from "zod";
import { calendarMonth } from "../core/calendar.ts";

export const startup = z.object({
  mode: z.literal("server"),
  readOnly: z.literal(true),
  instances: z.array(z.object({ id: z.string() })),
});
export const identity = z.object({
  instanceId: z.string(),
  account: z.string(),
  csrfToken: z.string().regex(/^[0-9a-f]{64}$/u),
  readOnly: z.literal(true),
  dataMonth: calendarMonth,
  roles: z.array(
    z.object({
      id: z.enum(["FB", "PM", "PJ", "DM", "DS", "RM", "RD", "QA"]),
      actions: z.array(z.string()),
    }),
  ),
});
export const loginForm = z.strictObject({
  account: z.string().trim().min(1).max(256),
  password: z.string().min(1).max(4096),
});
export const groupSchema = z.enum(["action", "raised"]);
export const readForm = z.strictObject({
  group: groupSchema,
  month: calendarMonth.optional(),
});
