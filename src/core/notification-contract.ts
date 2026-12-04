import { z } from "zod";

export const notificationScenarioSchema = z.enum([
  "task_due_soon",
  "task_due_today",
  "task_overdue",
  "task_deadline_changed",
  "task_daily_digest",
  "task_assigned",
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
export const quietHoursPolicySchema = z.enum(["defer", "immediate", "skip"]);
export const notificationTimeSchema = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
export const quietHoursSchema = z.tuple([
  notificationTimeSchema,
  notificationTimeSchema,
]);

export const taskRiskGapSchema = z.object({
  source: z.string().regex(/^(?:执行|轮次|(?:执行|任务) #[1-9]\d{0,15})$/u),
  reasonCode: z.enum([
    "execution_list_truncated",
    "task_list_truncated",
    "acl_denied",
    "schema_mismatch",
    "read_unavailable",
    "ambiguous_scope",
    "round_ended",
    "pre_delivery_acl_denied",
    "task_policy_conflict",
    "execution_mismatch",
    "recipient_acl_denied",
  ]),
});
export type TaskRiskGap = z.infer<typeof taskRiskGapSchema>;

export const bugLifecycleGapSchema = z.strictObject({
  source: z
    .string()
    .regex(/^(?:(?:bug|bugs|releases|product):[1-9]\d{0,15}|bugs)$/u),
  reasonCode: z.enum([
    "not_found",
    "permission_denied",
    "schema_mismatch",
    "read_timeout",
    "read_failed",
    "page_truncated",
    "product_mismatch",
    "bug_product_mismatch",
    "round_aborted",
    "detail_budget",
    "scanner_session_unavailable",
  ]),
});

export type BugLifecycleGapAudit = z.infer<typeof bugLifecycleGapSchema>;

export const notificationByteLimits = {
  text: 2048,
  cardTitle: 128,
  cardDescription: 512,
} as const;

export function formatNotificationDateTime(
  timestampMs: number,
  timeZone: string,
): string {
  const parts = new Map(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(timestampMs)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.get("year")?.padStart(4, "0")}-${parts.get("month")}-${parts.get("day")} ${parts.get("hour")}:${parts.get("minute")}`;
}

/** 按完整 Unicode 码点计算字节，保留代理对。 */
export function truncateNotificationText(
  value: string,
  maxBytes: number,
): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const point of value) {
    bytes += Buffer.byteLength(point);
    if (bytes > maxBytes) break;
    end += point.length;
  }
  return value.slice(0, end);
}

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
  z.strictObject({
    type: z.literal("text"),
    content: messageText(notificationByteLimits.text),
  }),
  z.strictObject({
    type: z.literal("markdown"),
    content: messageText(notificationByteLimits.text),
  }),
  z.strictObject({
    type: z.literal("textcard"),
    title: messageText(notificationByteLimits.cardTitle),
    description: messageText(notificationByteLimits.cardDescription),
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
