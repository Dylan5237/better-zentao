import { z } from "zod";

export const notificationScenarioSchema = z.enum([
  "task_due_soon",
  "task_due_today",
  "task_overdue",
  "task_deadline_changed",
  "bug_accepted",
  "bug_released",
]);
export const notificationObjectTypeSchema = z.enum(["task", "bug"]);
export const notificationStateSchema = z.enum([
  "pending",
  "sending",
  "accepted",
  "failed",
  "unknown",
  "cancelled",
  "simulated",
]);
export const notificationInstanceSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/u);
export const notificationReasonCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/u);
export const notificationModeSchema = z.enum(["dry-run", "send"]);
export const quietHoursPolicySchema = z.enum(["defer", "immediate"]);
export const notificationTimeSchema = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);

const messageText = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) =>
        value.trim().length > 0 &&
        Buffer.byteLength(value) <= maxBytes &&
        !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\r\t]/gu, "")),
    );

export const notificationMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), content: messageText(2048) }),
  z.strictObject({ type: z.literal("markdown"), content: messageText(2048) }),
  z.strictObject({
    type: z.literal("textcard"),
    title: messageText(128),
    description: messageText(512),
    url: z.string().max(2048),
    btntxt: messageText(16).optional(),
  }),
]);

export type NotificationMessage = z.infer<typeof notificationMessageSchema>;

function workbenchUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^/\\\s]/iu.test(value) || /[\s\\?#]/u.test(value))
    return undefined;
  const url = URL.parse(value);
  if (!url || url.username || url.password || /%/u.test(url.pathname))
    return undefined;
  const host = url.hostname.replace(/\.$/u, "");
  if (host === "erp.zoesoft.com.cn" || host.endsWith(".erp.zoesoft.com.cn"))
    return undefined;
  return url;
}

function isInternalHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "[::1]" ||
    (/^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d/u.test(host) &&
      /^[\d.]+$/u.test(host)) ||
    /\.(?:internal|lan|local)$/u.test(host)
  );
}

export function isVerifiedWorkbenchBase(
  value: string,
  allowInsecureHttp: boolean,
): boolean {
  const url = workbenchUrl(value);
  return (
    url !== undefined &&
    (url.protocol === "https:" ||
      (allowInsecureHttp && isInternalHost(url.hostname)))
  );
}

export function isVerifiedWorkbenchLink(
  value: string,
  base: string | undefined,
  allowInsecureHttp: boolean,
): boolean {
  if (!base || !isVerifiedWorkbenchBase(base, allowInsecureHttp)) return false;
  const root = workbenchUrl(base);
  const link = workbenchUrl(value);
  if (!root || !link || root.origin !== link.origin) return false;
  const prefix = root.pathname.replace(/\/$/u, "");
  return link.pathname === prefix || link.pathname.startsWith(prefix + "/");
}
