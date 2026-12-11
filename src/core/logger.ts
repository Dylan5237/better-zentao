import { stderr } from "node:process";
import { z } from "zod";
import {
  assertNoConfigCredentials,
  resolveLogLevel,
  teamRoleAliasSchema,
  type ConfigEnv,
} from "./config.ts";
import { BztError, errorCodes } from "./errors.ts";
import {
  notificationInstanceSchema,
  notificationObjectTypeSchema,
  notificationReasonCodeSchema,
  notificationScenarioSchema,
  notificationStateSchema,
  taskRiskGapSchema,
  bugLifecycleGapSchema,
} from "./notification-contract.ts";

const routeSegment = /^(?:[A-Za-z][A-Za-z0-9_-]*|\{[A-Za-z][A-Za-z0-9_]*\})$/u;
const credentialWords =
  /password|passwd|pwd|token|authorization|bearer|credential|cookie|secret|apikey|privatekey|phpsessid|zentaosid|sessionid|webhook/iu;

export const httpPathTemplate = z.string().refine((value) => {
  if (value === "/index.php" || value === "/api.php/v1/tokens") return true;
  const [root, entry, version, ...segments] = value.split("/");
  return (
    root === "" &&
    entry === "api.php" &&
    (version === "v1" || version === "v2") &&
    segments.length > 0 &&
    segments.every(
      (segment) =>
        routeSegment.exec(segment)?.[0] === segment &&
        !credentialWords.test(segment.replace(/[^a-z]/giu, "")) &&
        !/[a-f\d]{32}/iu.test(segment),
    )
  );
});

const operationLogId = z.union([
  z.uuid(),
  z.string().regex(/^op_[0-9A-HJKMNP-TV-Z]{26}$/u),
]);

export const httpLogIds = z.object({
  opId: operationLogId.optional(),
  objectId: z.int().positive().optional(),
});
export type HttpLogIds = Readonly<z.infer<typeof httpLogIds>>;

const httpLogFields = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  pathTemplate: httpPathTemplate,
  status: z.union([z.literal(0), z.int().min(100).max(599)]),
  durationMs: z.number().min(0),
  ...httpLogIds.shape,
});

const logLevels = { debug: 0, info: 1, warn: 2, error: 3 };

export function writeHttpLog(
  input: unknown,
  sink: (line: string) => void = (line) => stderr.write(line),
  env?: Readonly<{ BZT_LOG_LEVEL?: string }>,
): void {
  const event = httpLogFields.safeParse(input);
  if (!event.success) {
    throw new BztError("INVALID_INPUT", "日志字段不合法。");
  }
  const minimum = logLevels[resolveLogLevel(env)];
  const { status } = event.data;
  let severity = logLevels.info;
  if (status === 0 || status >= 500) severity = logLevels.error;
  else if (status >= 300) severity = logLevels.warn;

  if (severity >= minimum) sink(JSON.stringify(event.data) + "\n");
}

const safeLogText = z
  .string()
  .min(1)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const logText = (max: number) => safeLogText.max(max);

const logInstanceId = logText(64);
const logAccount = logText(256);
const logRole = logText(16);
const logTool = logText(64);
const logErrorCode = z.enum(errorCodes);
const logInstanceHash = z.string().regex(/^[a-f0-9]{64}$/u);
const sessionTraceId = z.string().regex(/^st_[A-Za-z0-9_-]{22}$/u);
const httpStatusCode = z.int().min(100).max(599);

const sessionEndReason = z.enum([
  "logout",
  "relogin",
  "idle_timeout",
  "absolute_timeout",
  "auth_rejected",
  "session_limit",
  "shutdown",
]);

/** ADR-24：服务端审计事件。只接受白名单字段，未知字段被丢弃。 */
const serverEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("collector_auth"),
    instanceId: notificationInstanceSchema,
    state: z.enum([
      "ready",
      "recovering",
      "auth_failed",
      "suspended",
      "revoked",
      "unconfigured",
    ]),
    lastAuthenticatedAt: z.int().nonnegative().nullable(),
    errorCode: logErrorCode.nullable(),
  }),
  z.object({
    event: z.literal("login"),
    sessionTraceId,
    instanceId: logInstanceId,
    account: logAccount,
    outcome: z.enum(["ok", "failed"]),
    statusCode: httpStatusCode,
    code: logErrorCode.optional(),
    durationMs: z.number().min(0),
  }),
  z.object({
    event: z.literal("session_end"),
    sessionTraceId,
    instanceId: logInstanceId,
    account: logAccount,
    reason: sessionEndReason,
    statusCode: z.literal(200).optional(),
  }),
  z.object({
    event: z.literal("tool_call"),
    sessionTraceId,
    instanceId: logInstanceId,
    account: logAccount,
    role: logRole,
    tool: logTool,
    outcome: z.enum(["ok", "failed"]),
    statusCode: httpStatusCode,
    code: logErrorCode.optional(),
    durationMs: z.number().min(0),
  }),
  z.object({
    event: z.literal("auth_recheck"),
    sessionTraceId,
    account: logAccount,
    instanceHash: logInstanceHash.optional(),
    pathTemplate: httpPathTemplate,
    objectId: z.int().positive().optional(),
    probeDispatched: z.boolean(),
    probeStatus: z.union([z.literal(0), httpStatusCode]),
    outcome: z.enum(["valid", "invalid", "unavailable", "not_dispatched"]),
    tokenUsable: z.boolean(),
    durationMs: z.number().min(0),
  }),
  z.object({
    event: z.literal("notification"),
    scenario: notificationScenarioSchema,
    instanceId: notificationInstanceSchema,
    objectType: notificationObjectTypeSchema,
    objectId: z.int().nonnegative(),
    state: notificationStateSchema,
    reasonCode: notificationReasonCodeSchema.optional(),
  }),
  z.discriminatedUnion("scenario", [
    z.object({
      event: z.literal("notification_scan"),
      scenario: z.literal("task_deadline"),
      instanceId: notificationInstanceSchema,
      completeness: z.enum(["complete", "partial"]),
      gaps: z.array(taskRiskGapSchema).min(1),
    }),
    z.object({
      event: z.literal("notification_scan"),
      scenario: z.literal("bug_lifecycle"),
      instanceId: notificationInstanceSchema,
      completeness: z.literal("partial"),
      gaps: z.array(bugLifecycleGapSchema).min(1),
    }),
  ]),
  z.object({
    event: z.literal("notification_rejected"),
    status: z.literal("invalid_request"),
    reasonCode: z.enum(["invalid_fields", "unsafe_content"]),
    scenario: notificationScenarioSchema.optional(),
    objectId: z.int().positive().optional(),
  }),
  z.strictObject({
    event: z.literal("people_roles_save"),
    instanceId: logInstanceId,
    actorAccount: logAccount,
    targetAccount: logAccount,
    beforeRoles: z.array(logRole).max(20),
    afterRoles: z.array(logRole).max(20),
    beforeAliases: z.array(safeLogText).max(20),
    afterAliases: z.array(teamRoleAliasSchema).max(20),
    beforeProductScopes: z
      .array(
        z.strictObject({
          role: logRole,
          productIds: z.array(z.int().positive()),
        }),
      )
      .max(8)
      .optional(),
    afterProductScopes: z
      .array(
        z.strictObject({
          role: logRole,
          productIds: z.array(z.int().positive()),
        }),
      )
      .max(8)
      .optional(),
    outcome: z.literal("saved"),
  }),
]);

export type ServerEvent = z.infer<typeof serverEventSchema>;

function serverEventSeverity(event: ServerEvent): number {
  switch (event.event) {
    case "collector_auth":
      return event.state === "suspended" || event.state === "auth_failed"
        ? logLevels.warn
        : logLevels.info;
    case "login":
      return event.outcome === "failed" ? logLevels.warn : logLevels.info;
    case "session_end":
      return [
        "auth_rejected",
        "idle_timeout",
        "absolute_timeout",
        "session_limit",
      ].includes(event.reason)
        ? logLevels.warn
        : logLevels.info;
    case "tool_call":
      return event.outcome === "failed" ? logLevels.warn : logLevels.info;
    case "auth_recheck":
      return event.tokenUsable ? logLevels.info : logLevels.warn;
    case "notification":
      return event.state === "failed" || event.state === "unknown"
        ? logLevels.warn
        : logLevels.info;
    case "notification_scan":
      return logLevels.warn;
    case "notification_rejected":
      return logLevels.error;
    case "people_roles_save":
      return logLevels.info;
  }
}

export function writeServerEvent(
  input: unknown,
  sink: (line: string) => void = (line) => stderr.write(line),
  env?: ConfigEnv,
): void {
  const event = serverEventSchema.safeParse(input);
  if (!event.success) {
    throw new BztError("INVALID_INPUT", "日志字段不合法。");
  }
  if (
    event.data.event === "notification" ||
    event.data.event === "notification_scan" ||
    event.data.event === "collector_auth"
  )
    assertNoConfigCredentials(event.data, env);
  const minimum = logLevels[resolveLogLevel(env)];
  if (serverEventSeverity(event.data) >= minimum)
    sink(JSON.stringify(event.data) + "\n");
}
