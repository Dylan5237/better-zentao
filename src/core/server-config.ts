import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { hasAbsoluteHttpSyntax, normalizeZentaoBaseUrl } from "./base-url.ts";
import { isIanaTimezone } from "./calendar.ts";
import {
  assertNoConfigCredentials,
  rejectDuplicateKeys,
  type ConfigEnv,
} from "./config.ts";
import {
  managerScopeRuleSchema,
  legacyTaskNotifyPolicySchema,
} from "./dto/task-notification.ts";
import { BztError } from "./errors.ts";
import {
  isVerifiedWorkbenchBase,
  notificationTimeSchema,
} from "./notification-contract.ts";
import { wecomIdentityMappingsSchema } from "./wecom-identity.ts";

const text = z.string().trim().min(1);
const positiveInt = z.int().positive();
const tokensPerSession = positiveInt.max(4);
const instanceIdKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);

const wecomAppSchema = z
  .strictObject({
    corpId: text.optional(),
    agentId: positiveInt.optional(),
    verifiedWorkbenchUrl: text.optional(),
    allowInsecureWorkbenchHttp: z.boolean().optional(),
  })
  .superRefine((app, ctx) => {
    if (
      app.verifiedWorkbenchUrl !== undefined &&
      !isVerifiedWorkbenchBase(
        app.verifiedWorkbenchUrl,
        app.allowInsecureWorkbenchHttp === true,
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedWorkbenchUrl"],
        message: "工作台地址不合法或未显式允许内网 HTTP。",
      });
    }
  });

const running = z.enum(["dry-run", "send"]);
const off = z.strictObject({ mode: z.literal("off") });
const taskDeadlineNotifySchema = z.discriminatedUnion("mode", [
  off,
  z.strictObject({
    mode: running,
    dueSoonWorkdays: z.int().nonnegative().optional(),
    runAt: notificationTimeSchema.default("09:00"),
    workdaysOnly: z.boolean().default(true),
    overdueMaxPerWorkday: z.int().nonnegative().default(1),
    maxPagesPerExecution: positiveInt.max(50).optional(),
    maxConcurrency: positiveInt.optional(),
    roundBudgetMs: positiveInt.optional(),
  }),
]);
const bugLifecycleNotifySchema = z.discriminatedUnion("mode", [
  off,
  z.strictObject({
    mode: running,
    products: z.array(positiveInt).min(1),
    scannerAccounts: z.array(text).min(1).optional(),
  }),
]);
const collectorAuthSchema = z.strictObject({
  enabled: z.boolean().default(true),
  provider: z
    .enum(["os_credential_file", "env_secret", "manual_memory"])
    .default("os_credential_file"),
  instances: z.record(
    instanceIdKey,
    z.strictObject({
      products: z.array(positiveInt).min(1),
      projects: z.array(positiveInt),
    }),
  ),
});

const serverNotifySchema = z.strictObject({
  enabled: z.boolean().default(false),
  adminAccounts: z.array(text).optional(),
  collectorAuth: collectorAuthSchema.optional(),
  wecomApp: wecomAppSchema.optional(),
  identities: wecomIdentityMappingsSchema.optional(),
  quietHours: z
    .tuple([notificationTimeSchema, notificationTimeSchema])
    .optional(),
  timezone: text
    .refine(isIanaTimezone, "业务时区不合法。")
    .default("Asia/Shanghai"),
  taskDeadlineNotify: taskDeadlineNotifySchema.optional(),
  bugLifecycleNotify: bugLifecycleNotifySchema.prefault({ mode: "off" }),
});

const managerAuthorizationSchema = z.strictObject({
  instanceId: instanceIdKey,
  managerAccount: text,
  products: z.array(positiveInt).min(1),
  approvedBy: text.optional(),
  approvedAt: text.optional(),
});
const duplicateManagerAuthorization =
  "同一实例的同一主管只能登记一条产品授权。";

const taskDeadlineAdjustSchema = z.strictObject({
  enabled: z.boolean().default(false),
  allowedInstances: z.array(instanceIdKey).optional(),
  allowedAccounts: z.array(text).optional(),
  authorizedManagers: z.array(managerAuthorizationSchema).default([]),
  managerScopes: z.array(managerScopeRuleSchema).optional(),
});

export type ServerNotifyConfig = z.output<typeof serverNotifySchema>;
export type ServerWecomAppConfig = z.output<typeof wecomAppSchema>;
export type TaskDeadlineNotifyConfig = z.output<
  typeof taskDeadlineNotifySchema
>;
export type BugLifecycleNotifyConfig = z.output<
  typeof bugLifecycleNotifySchema
>;
export type TaskDeadlineAdjustConfig = z.output<
  typeof taskDeadlineAdjustSchema
>;
export type TaskDeadlineManagerAuthorization = z.output<
  typeof managerAuthorizationSchema
>;

function parseStrictOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!hasAbsoluteHttpSyntax(trimmed) || trimmed.endsWith("/"))
    return undefined;
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/" ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  )
    return undefined;
  return parsed.origin;
}

const serverInstanceSchema = z.strictObject({
  name: text,
  baseUrl: text
    .refine((value) => normalizeZentaoBaseUrl(value) !== null, {
      message: "禅道实例地址不合法。",
    })
    .transform((value) => normalizeZentaoBaseUrl(value)?.href ?? value),
  teamConfigPath: text,
  enabled: z.boolean().optional(),
});

export type ServerInstanceConfig = z.output<typeof serverInstanceSchema>;

export const serverConfigSchema = z
  .strictObject({
    $schema: text.optional(),
    version: z.literal(1).default(1),
    host: text.default("127.0.0.1"),
    port: z.int().min(0).max(65535).default(17330),
    externalOrigin: text
      .refine((value) => parseStrictOrigin(value) !== undefined, {
        message: "externalOrigin 必须是不含路径、查询或凭据的合法源地址。",
      })
      .transform((value) => parseStrictOrigin(value) ?? value),
    allowInsecureHttp: z.boolean().default(false),
    trustedProxies: z.array(text).default([]),
    dataDir: text.refine(isAbsolute, "dataDir 必须是绝对路径。"),
    readOnly: z.boolean().default(true),
    centralAgent: z.boolean().default(false),
    session: z
      .strictObject({
        idleTimeoutMinutes: positiveInt.default(480),
        absoluteTimeoutMinutes: positiveInt.default(1440),
        maxSessions: positiveInt.default(500),
        maxSessionsPerUser: positiveInt.default(5),
      })
      .prefault({}),
    cache: z
      .strictObject({
        reportTtlSeconds: positiveInt.max(300).default(60),
      })
      .prefault({}),
    http: z
      .strictObject({
        perInstanceConcurrency: positiveInt.default(16),
        perUserConcurrency: positiveInt.default(4),
        authReserve: positiveInt.default(2),
        tokensPerSession: tokensPerSession.default(1),
      })
      .prefault({}),
    notify: serverNotifySchema.prefault({}),
    taskDeadlineAdjust: taskDeadlineAdjustSchema.prefault({}),
    adminAccounts: z.array(text).default([]),
    peopleAdminAccounts: z.array(text).default([]),
    managerScopes: z.array(managerScopeRuleSchema).default([]),
    taskNotifyPolicy: legacyTaskNotifyPolicySchema,
    instances: z
      .record(instanceIdKey, serverInstanceSchema)
      .refine((value) => Object.keys(value).length > 0, {
        message: "至少需要登记一个禅道实例。",
      }),
  })
  .superRefine((config, ctx) => {
    for (const field of ["managerScopes", "taskNotifyPolicy"] as const) {
      const rules =
        field === "managerScopes"
          ? config.managerScopes
          : config.taskNotifyPolicy.scopedOverrides;
      const seen = new Set<string>();
      rules.forEach((rule, index) => {
        const key = JSON.stringify([rule.instanceId, rule.id]);
        if (seen.has(key))
          ctx.addIssue({
            code: "custom",
            path:
              field === "managerScopes"
                ? [field, index]
                : [field, "scopedOverrides", index],
            message: "同一实例的规则编号必须唯一。",
          });
        seen.add(key);
      });
    }
    const seenManagers = new Set<string>();
    config.taskDeadlineAdjust.authorizedManagers.forEach((grant, index) => {
      const key = JSON.stringify([grant.instanceId, grant.managerAccount]);
      if (seenManagers.has(key))
        ctx.addIssue({
          code: "custom",
          path: ["taskDeadlineAdjust", "authorizedManagers", index],
          message: duplicateManagerAuthorization,
        });
      seenManagers.add(key);
    });
    if (
      config.externalOrigin.startsWith("http://") &&
      !config.allowInsecureHttp
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalOrigin"],
        message: "HTTP 外部源仅在显式设置 allowInsecureHttp: true 时允许。",
      });
    }
    const seenUrls = new Set<string>();
    for (const [id, instance] of Object.entries(config.instances)) {
      if (seenUrls.has(instance.baseUrl)) {
        ctx.addIssue({
          code: "custom",
          path: ["instances", id, "baseUrl"],
          message: "同一禅道地址不能重复登记为多个实例 ID。",
        });
      }
      seenUrls.add(instance.baseUrl);
    }
  });

export type ServerConfig = z.output<typeof serverConfigSchema>;

export async function loadServerConfig(
  path: string,
  env: ConfigEnv = {},
): Promise<ServerConfig> {
  const trimmed = path.trim();
  if (!trimmed)
    throw new BztError("INVALID_INPUT", "集中服务配置路径不能为空。", {
      fields: ["serverConfig"],
    });
  let contents: string;
  try {
    contents = await readFile(trimmed, "utf8");
  } catch {
    throw new BztError("INVALID_INPUT", "无法读取集中服务配置文件。", {
      fields: ["serverConfig"],
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch {
    throw new BztError("INVALID_INPUT", "集中服务配置文件不是合法 JSON。", {
      fields: ["serverConfig"],
    });
  }
  rejectDuplicateKeys(contents, "serverConfig");
  // 只从扫描副本移除这个已验证的并发计数。原始输入仍完整走严格 schema。
  let scan = raw;
  if (
    raw &&
    typeof raw === "object" &&
    "http" in raw &&
    raw.http &&
    typeof raw.http === "object" &&
    "tokensPerSession" in raw.http &&
    tokensPerSession.safeParse(raw.http.tokensPerSession).success
  ) {
    const http = { ...raw.http };
    Reflect.deleteProperty(http, "tokensPerSession");
    scan = { ...raw, http };
  }
  assertNoConfigCredentials(scan, env);
  const parsed = serverConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues.find(
      ({ message }) => message === duplicateManagerAuthorization,
    );
    throw new BztError(
      "INVALID_INPUT",
      issue?.message ?? "集中服务配置字段不合法。",
      {
        fields: ["serverConfig"],
      },
    );
  }
  return parsed.data;
}
