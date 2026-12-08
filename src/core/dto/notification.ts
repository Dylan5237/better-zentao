import { z } from "zod";

export const notificationTimeSchema = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
export const quietHoursSchema = z.tuple([
  notificationTimeSchema,
  notificationTimeSchema,
]);

export function normalizeForPrivacyCheck(text: string): string {
  return text.normalize("NFKD").replace(/[\p{M}\p{Cf}\uFE00-\uFE0F]/gu, "");
}
