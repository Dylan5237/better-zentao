import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  createZentaoReadClient,
  exchangeZentaoSessionToken,
  revokeZentaoReadClient,
  withZentaoWriteAuthorization,
  type ZentaoReadClient,
} from "../api/client.ts";
import { sampleMyActivity } from "../api/my.ts";
import { createWecomApplicationChannel } from "../api/wecom-application.ts";
import { getCurrentUser, getInstanceWebRoute, listUsers } from "../api/org.ts";
import { getTaskDetail } from "../api/task.ts";
import { assertTaskDeadlineEditable } from "../api/task-deadline-write.ts";
import { getCapability } from "../api/capabilities.ts";
import { listExecutions } from "../api/execution.ts";
import { resolveTaskDetailProduct } from "./task-product.ts";
import { allTools } from "../contracts/tools/index.ts";
import { centralReadTools } from "../contracts/central-agent.ts";
import { normalizeZentaoBaseUrl } from "../core/base-url.ts";
import { formatLocalDate } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import {
  loadFileConfig,
  type ConfigEnv,
  type TeamConfig,
} from "../core/config.ts";
import { instanceWebRouteDto } from "../core/dto/org.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError, type ErrorCode } from "../core/errors.ts";
import { createPartitionedReadPool } from "../core/http-policy.ts";
import { writeServerEvent, type ServerEvent } from "../core/logger.ts";
import {
  buildVerifiedWorkbenchLink,
  taskRiskGapSchema,
} from "../core/notification-contract.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import { loadServerConfig, type ServerConfig } from "../core/server-config.ts";
import { openBugLifecycleStore } from "../core/store/bug-lifecycle-store.ts";
import { openNotificationAdminConfigStore } from "../core/store/notification-admin-config-store.ts";
import { openRecipientGrantStore } from "../core/store/recipient-grant-store.ts";
import { taskNotificationControl } from "../core/store/task-notification-control.ts";
import type { TaskDeadlineAdjustInput } from "../core/task-deadline.ts";
import {
  createWecomIdentityResolver,
  type WecomIdentityMapping,
  type WecomIdentityResolver,
} from "../core/wecom-identity.ts";
import {
  summarizeTaskPolicyForMembers,
  validateTaskPolicyConfig,
} from "../domain/task-notify-policy.ts";
import {
  createBugLifecycleNotifier,
  type BugLifecycleNotifier,
  type BugLifecycleScanResult,
} from "./bug-lifecycle-notify.ts";
import { createNotificationHub } from "./notification-hub.ts";
import {
  loadNotificationDirectory,
  loadNotificationEvidence,
  type NotificationEvidence,
} from "./background-notifications.ts";
import { createBackgroundCollectorAuth } from "./collector-auth.ts";
import {
  createNotificationAdmin,
  type NotificationAdminAction,
} from "./notification-admin.ts";
import {
  createRecipientAuthorization,
  externalFeedbackPrincipals,
  hasApprovedDeadlineAdjustGrant,
} from "./recipient-authorization.ts";
import { flattenDepartments } from "./notification-admin-views.ts";
import { buildNotificationPreview } from "./notification-preview.ts";
import { buildPeopleDirectory } from "./people-directory.ts";
import { editPersonRoles } from "./people-admin.ts";
import {
  effectiveRoleGrants,
  resolveEffectiveAuthorization,
  type AuthorizationRequest,
  type AuthorizationSelection,
  type EffectiveAuthorization,
} from "./effective-authorization.ts";
import {
  assertCurrentStoryProduct,
  assertPortalQueryProducts,
  assertScopedAssignmentPlan,
  assertScopedAssignmentStep,
  productBoundPortalTools,
  selectPortalAuthorizationData,
  type ScopedStoryTargets,
} from "./portal-authorization.ts";
import {
  createTaskDeadlineAdjustService,
  type TaskDeadlineAdjustScope,
} from "./task-deadline-adjust.ts";
import {
  runTaskDeadlineNotifications,
  scanTaskInventory,
  isResponsibleForTask,
  revalidateTaskRisk,
  revalidatePolicyTaskNotification,
  taskPolicyScenarios,
  taskRiskScenarios,
  type TaskDeadlineScope,
  type TaskScan,
} from "./task-deadline-notify.ts";

export { loadServerConfig, type Clock, type ConfigEnv, type ServerConfig };

import {
  canonicalAccountDir,
  instanceHashOf,
  openLocalStore,
  type LocalStore,
} from "../core/store/index.ts";
import { portalLinkProjector } from "./portal-links.ts";
import {
  createPortalSnapshots,
  type PortalReadMode,
} from "./portal-snapshots.ts";
import {
  dispatchPortalTool,
  portalRoles,
  portalWriteTools,
  runPortalAction,
  type PortalRole,
} from "./portal.ts";
import { withFreshReads, withReadCache } from "../core/read-cache.ts";
import { createServerWorkbench, projectToolError } from "./workbench.ts";
import { createTargetWriteCoordinator } from "./write-coordinator.ts";

export function projectServerError(
  error: unknown,
  env?: ConfigEnv,
  toolCall = false,
) {
  const body = projectToolError(error, env);
  if (
    body.code === "PLAN_STALE" ||
    (toolCall && error instanceof BztError && error.details?.conflict === true)
  )
    return { body, statusCode: 409 };
  if (body.code === "AUTH_FAILED") return { body, statusCode: 401 };
  if (body.code === "PERMISSION_DENIED") return { body, statusCode: 403 };
  if (
    body.code === "RULE_VIOLATION" &&
    error instanceof BztError &&
    error.details?.reasonCode === "managed_collector_required"
  )
    return {
      body: { ...body, details: { reasonCode: "managed_collector_required" } },
      statusCode: 400,
    };
  return { body, statusCode: body.retryable ? 503 : 400 };
}

/** CR-008 §4.1：面向 Web 与未来内置 AI 助手复用的不可伪造主体边界。 */
export interface Principal {
  readonly instanceId: string;
  readonly instanceHash: string;
  readonly account: string;
  readonly sessionId: string;
  readonly roles: readonly PortalRole[];
  readonly configVersion: string;
}

export interface ServerRuntimeOptions {
  readonly config: ServerConfig;
  readonly clock: Clock;
  readonly env?: ConfigEnv;
  readonly logSink?: (line: string) => void;
  /** 进程内离线测试注入。HTTP、配置与 CLI 均不接收能力覆盖。 */
  readonly deadlineCapabilityGuard?: () => void;
  /** 进程内只读来源。非员工会话必须逐任务证明接收人权限。 */
  readonly taskNotificationScopes?: () => Promise<
    readonly (Pick<
      TaskDeadlineScope,
      | "instanceId"
      | "account"
      | "client"
      | "signal"
      | "isAuthorized"
      | "membership"
    > &
      Required<Pick<TaskDeadlineScope, "authorizeRecipientTask">>)[]
  >;
}

interface UserContext {
  readonly key: string;
  readonly store: LocalStore;
  readonly snapshots: ReturnType<typeof createPortalSnapshots>;
  refs: number;
}

interface PreviewGrant {
  readonly role: PortalRole;
  readonly configVersion: string;
  readonly operation: string;
  readonly selection: AuthorizationSelection;
  readonly storyTargets?: ScopedStoryTargets;
}

type SessionEndReason =
  | "logout"
  | "relogin"
  | "idle_timeout"
  | "absolute_timeout"
  | "auth_rejected"
  | "session_limit"
  | "shutdown";

interface ServerSession {
  readonly sessionId: string;
  readonly channel: "portal" | "agent";
  readonly sessionTraceId: string;
  readonly csrfToken: string;
  readonly instanceId: string;
  readonly instanceHash: string;
  readonly baseUrl: string;
  readonly account: string;
  readonly displayName: string;
  readonly viewer: Awaited<ReturnType<typeof getCurrentUser>>;
  readonly client: ZentaoReadClient;
  readonly userContext: UserContext;
  readonly createdAt: number;
  lastUsedAt: number;
  revoked: boolean;
  busy: number;
  readonly previews: Map<string, PreviewGrant>;
  readonly deadlineLifetime: AbortController;
  linkProjector?: Promise<ReturnType<typeof portalLinkProjector>>;
}

const writeTools = new Set<string>([
  "create_story",
  "import_stories",
  "handoff_story",
  "decompose_stories",
  "assign_story",
  "reschedule_story",
  "close_stories",
  "set_story_meta",
  "confirm_operation",
]);

const bypassCacheTools = new Set<string>(["get_story_progress"]);
const storedInstanceSchema = z.object({ instanceHash: z.string() });
const storedOpGrantSchema = z.strictObject({
  instanceId: z.string(),
  role: z.string(),
  operation: z.string().optional(),
  selection: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("self") }),
      z.strictObject({ kind: z.literal("workspace") }),
      z.strictObject({
        kind: z.literal("products"),
        productIds: z.array(z.int().positive()).min(1),
        self: z.boolean().optional(),
      }),
    ])
    .optional(),
});
const opGrantPrefix = "portal-op-grant-v1:";
const previewIdSchema = z.object({
  opId: z.string().min(1),
  preview: z.object({}),
});

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function reportExists(value: unknown): boolean {
  return z.object({ ok: z.literal(true) }).safeParse(value).success;
}

// 每次只选择一条完整授权，不将某个职责的动作与另一个职责的产品拼接。
function agentRole(
  team: TeamConfig,
  account: string,
  tool: string,
  input: unknown,
) {
  if (!centralReadTools.has(tool)) return undefined;
  if (
    tool === "get_plan_progress" &&
    !z.object({ view: z.literal("plan") }).safeParse(input).success
  )
    return undefined;
  const product = z
    .object({ product: z.string().regex(/^[1-9]\d*$/u) })
    .safeParse(input).data?.product;
  const grants = effectiveRoleGrants(team, account).filter(
    (grant) =>
      grant.actions.some((action) => action === tool) &&
      (tool !== "get_plan_progress" ||
        grant.role === "PM" ||
        grant.role === "PJ") &&
      (grant.productIds === undefined ||
        (tool === "query_stories" &&
          product !== undefined &&
          grant.productIds.includes(Number(product)))),
  );
  return (grants.find(({ role }) => role !== "FB") ?? grants[0])?.role;
}

function acquireDataDirLock(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockDb = new DatabaseSync(join(dataDir, ".server.lock"), {
    timeout: 0,
  });
  try {
    lockDb.exec("BEGIN IMMEDIATE");
    return lockDb;
  } catch {
    try {
      lockDb.close();
    } catch {
      // 锁释放异常不覆盖主错误。
    }
    throw new BztError("INVALID_INPUT", "数据目录已被另一个集中服务进程占用。");
  }
}

export function createServerRuntime(options: ServerRuntimeOptions) {
  const { config, clock, logSink } = options;
  const baseEnv: ConfigEnv = {
    ...(options.env ?? {}),
    // ADR-23 / S-D05：Server 1.0 默认关闭企微群推。
    ...(config.notify.enabled ? {} : { BZT_WECOM_WEBHOOK: undefined }),
    ZENTAO_PASSWORD: undefined,
  };
  const readPool = createPartitionedReadPool({
    perInstanceLimit: config.http.perInstanceConcurrency,
    // 额外登录令牌不能扩大管理员给单个账号设定的并发预算。
    perUserLimit: config.http.perUserConcurrency,
    authReserve: config.http.authReserve,
  });
  const collectorReadPool = createPartitionedReadPool({
    perInstanceLimit: Math.max(1, config.http.perInstanceConcurrency),
    perUserLimit: 1,
    authReserve: config.http.authReserve,
  });
  const writeCoordinator = createTargetWriteCoordinator();
  const idleTimeoutMs = config.session.idleTimeoutMinutes * 60_000;
  const absoluteTimeoutMs = config.session.absoluteTimeoutMinutes * 60_000;
  const reportTtlMs = config.cache.reportTtlSeconds * 1000;

  const sessions = new Map<string, ServerSession>();
  const userContexts = new Map<string, UserContext>();
  const peopleRevisions = new Map<string, number>();
  let closed = false;
  let scheduling: Promise<void> | undefined;
  let bugScheduling: Promise<BugLifecycleScanResult[]> | undefined;
  let activeBugNotifier: BugLifecycleNotifier | undefined;
  const setting = config.notify.taskDeadlineNotify;
  const taskPolicy = config.taskNotifyPolicy;
  const admins = config.notify.adminAccounts ?? [];
  const peopleAdmins = config.peopleAdminAccounts;
  const deadlineAdmins = [...new Set([...config.adminAccounts, ...admins])];
  const collectorConfig = config.notify.collectorAuth;
  const configuredManagerScopes =
    config.taskDeadlineAdjust.managerScopes ?? config.managerScopes;
  if (
    taskPolicy.enabled &&
    validateTaskPolicyConfig(
      taskPolicy.global,
      taskPolicy.scopedOverrides.filter(
        ({ instanceId }) =>
          config.instances[instanceId] &&
          config.instances[instanceId].enabled !== false,
      ),
    ).some(({ field }) => field !== "digestRunAt_quiet_hours")
  )
    throw new BztError(
      "INVALID_INPUT",
      "任务通知策略范围重叠且配置冲突，请修正后启用。",
    );
  const configuredTaskSettings =
    setting && setting.mode !== "off" ? setting : undefined;
  const collectorRoundBudgetMs = Math.min(
    300_000,
    Math.max(120_000, configuredTaskSettings?.roundBudgetMs ?? 120_000),
  );
  const taskRiskSettings =
    config.notify.enabled && configuredTaskSettings
      ? configuredTaskSettings
      : undefined;
  const mode = taskRiskSettings?.mode ?? "off";
  const bugSettings = config.notify.bugLifecycleNotify;
  const bugMode = config.notify.enabled ? bugSettings.mode : "off";
  const channel = createWecomApplicationChannel({
    env: baseEnv,
    clock,
    config: config.notify.wecomApp,
  });
  const lockDb = acquireDataDirLock(config.dataDir);
  const databaseOptions = { dataDir: config.dataDir, clock, env: baseEnv };
  const stores = (() => {
    if (
      !collectorConfig &&
      admins.length === 0 &&
      !config.notify.enabled &&
      !config.taskDeadlineAdjust.enabled &&
      !existsSync(join(config.dataDir, "notifications.db"))
    )
      return undefined;
    let settings:
      ReturnType<typeof openNotificationAdminConfigStore> | undefined;
    try {
      settings = openNotificationAdminConfigStore(databaseOptions);
      for (const id of Object.keys(config.instances))
        settings.seed(id, configuredManagerScopes, taskPolicy);
      return { settings, grants: openRecipientGrantStore(databaseOptions) };
    } catch (error) {
      settings?.close();
      lockDb.close();
      throw error;
    }
  })();
  function isManaged(instanceId: string): boolean {
    return collectorConfig?.instances[instanceId] !== undefined;
  }
  function pilotScope(instanceId: string) {
    return stores?.settings.getPilotScope(instanceId);
  }
  function pilotAllowsAccount(instanceId: string, account: string): boolean {
    const pilot = pilotScope(instanceId);
    return !pilot?.enabled || pilot.accounts.includes(account);
  }
  function pilotAllowsProduct(
    instanceId: string,
    product: TaskDetail["product"],
  ): boolean {
    const pilot = pilotScope(instanceId);
    return (
      !pilot?.enabled ||
      (typeof product === "number" && pilot.products.includes(product))
    );
  }
  function requiresRecipientGrant(instanceId: string): boolean {
    return (
      isManaged(instanceId) ||
      pilotScope(instanceId)?.enabled === true ||
      stores?.grants.hasGrants(instanceId) === true
    );
  }
  function taskDiscoveryAllowed(instanceId: string, account: string): boolean {
    const pilot = pilotScope(instanceId);
    if (
      pilot?.enabled &&
      (!pilot.accounts.includes(account) || pilot.products.length === 0)
    )
      return false;
    if (!requiresRecipientGrant(instanceId)) return true;
    const grant = stores?.grants.get(instanceId, account);
    return (
      grant?.mappingStatus === "approved" &&
      grant.taskNotifyAuthorized &&
      (grant.allowedProducts === "*" ||
        grant.allowedProducts.some((product) =>
          pilotAllowsProduct(instanceId, product),
        ))
    );
  }
  function effectivePolicy(instanceId: string) {
    return stores?.settings.getPolicy(instanceId) ?? taskPolicy;
  }
  function managerRules(instanceId: string) {
    return (
      stores?.settings.listManagerScopes(instanceId) ?? configuredManagerScopes
    );
  }
  function feedbackPrincipalsFor(instanceId: string) {
    return externalFeedbackPrincipals(stores?.grants.list(instanceId) ?? []);
  }
  function mappingsFor(instanceId: string): WecomIdentityMapping[] {
    const persisted = stores?.grants.list(instanceId) ?? [];
    const pilot = pilotScope(instanceId);
    const mapped = persisted.flatMap((grant): WecomIdentityMapping[] =>
      (grant.principalType === "zentao" || collectors.has(instanceId)) &&
      grant.wecomUserId &&
      grant.mappingStatus === "approved" &&
      (!pilot?.enabled || pilot.accounts.includes(grant.account))
        ? [
            {
              instanceId,
              zentaoAccount: grant.account,
              wecomUserId: grant.wecomUserId,
              status: grant.mappingStatus,
            },
          ]
        : [],
    );
    if (requiresRecipientGrant(instanceId)) return mapped;
    const claimed = new Set(mapped.map((row) => row.wecomUserId.toLowerCase()));
    return [
      ...(config.notify.identities ?? []).filter(
        (row) =>
          row.instanceId === instanceId &&
          !isWecomOnlyPrincipalKey(row.zentaoAccount) &&
          !persisted.some((grant) => grant.account === row.zentaoAccount) &&
          !claimed.has(row.wecomUserId.toLowerCase()),
      ),
      ...mapped,
    ];
  }
  const identities: WecomIdentityResolver = stores
    ? {
        resolve(id, account) {
          const grant = stores.grants.get(id, account);
          if (grant && grant.mappingStatus !== "approved")
            return { status: grant.mappingStatus };
          return createWecomIdentityResolver(mappingsFor(id)).resolve(
            id,
            account,
          );
        },
        listApprovedForInstance: (id) =>
          createWecomIdentityResolver(mappingsFor(id)).listApprovedForInstance(
            id,
          ),
        hasUniqueMapping: (id, account) =>
          createWecomIdentityResolver(mappingsFor(id)).hasUniqueMapping(
            id,
            account,
          ),
      }
    : createWecomIdentityResolver(config.notify.identities ?? []);
  const collectorEvents = new Map<string, ServerEvent[]>();
  const recentGaps = {
    task_deadline: new Map<string, { source: string; reasonCode: string }[]>(),
    bug_lifecycle: new Map<string, { source: string; reasonCode: string }[]>(),
  };
  const evidenceByInstance = new Map<string, NotificationEvidence>();
  const previewScans = new Map<
    string,
    { at: number; version: string; inventory: TaskScan }
  >();
  type DepartmentDirectory = Awaited<
    ReturnType<typeof loadNotificationDirectory>
  >;
  const departmentDirectories = new Map<
    string,
    DepartmentDirectory & { readAt: number }
  >();
  function rememberDepartmentDirectory(
    instanceId: string,
    directory: DepartmentDirectory,
  ) {
    departmentDirectories.set(instanceId, { ...directory, readAt: clock() });
  }
  const departmentAttempts = new Set<string>();

  function departmentRuleEnabled(instanceId: string): boolean {
    return managerRules(instanceId).some(
      ({ enabled, revokedAt, scope }) =>
        enabled &&
        !revokedAt &&
        scope.type === "team_or_department" &&
        Boolean(scope.deptIds?.length),
    );
  }

  function departmentDirectoryAvailable(
    instanceId: string,
    source: "bzt_workbench" | "zentao_native" = "zentao_native",
    operatorAccount?: string,
  ): boolean {
    return (
      departmentDirectories.get(instanceId)?.departmentDirectoryComplete ===
        true ||
      (source === "bzt_workbench" &&
        !departmentAttempts.has(instanceId) &&
        operatorAccount !== undefined &&
        latestVerifiedSession(instanceId, operatorAccount)?.viewer.dept != null)
    );
  }

  function departmentForAccount(
    instanceId: string,
    account: string,
    source: "bzt_workbench" | "zentao_native",
  ): number | undefined {
    const evidence = departmentDirectories.get(instanceId);
    if (
      source === "bzt_workbench" &&
      departmentDirectoryAvailable(instanceId, source, account)
    ) {
      const verified = latestVerifiedSession(instanceId, account);
      if (verified && (!evidence || verified.createdAt > evidence.readAt))
        return verified.viewer.dept ?? undefined;
    }
    if (!evidence?.departmentDirectoryComplete) return;
    const person = evidence.directory.get(account);
    if (!person || person.deleted || person.enabled === false || !person.dept)
      return;
    return flattenDepartments(evidence.departments).some(
      ({ id }) => id === person.dept,
    )
      ? person.dept
      : undefined;
  }
  const collectors = new Map<
    string,
    ReturnType<typeof createBackgroundCollectorAuth>
  >();
  const notification = (() => {
    if (
      !taskRiskSettings &&
      !config.taskDeadlineAdjust.enabled &&
      bugMode === "off" &&
      !stores &&
      !existsSync(join(config.dataDir, "notifications.db"))
    )
      return undefined;
    let hub: ReturnType<typeof createNotificationHub> | undefined;
    try {
      hub = createNotificationHub({
        dataDir: config.dataDir,
        clock,
        env: baseEnv,
        logSink,
        timezone: config.notify.timezone,
        quietHours: config.notify.quietHours,
        identityResolver: identities,
        channel,
        alwaysRevalidateBeforeDispatch: ({ scenario, instanceId }) =>
          (scenario === "bug_accepted" && collectors.has(instanceId)) ||
          scenario === "task_deadline_changed",
        sendQuotaLimit: stores
          ? (instanceId) => {
              const pilot = pilotScope(instanceId);
              return pilot?.enabled && typeof pilot.maxSendCount === "number"
                ? pilot.maxSendCount
                : undefined;
            }
          : undefined,
        grantFingerprint: stores
          ? ({ instanceId, recipientAccount, scenario, eventVersion }) => {
              const grant = stores.grants.get(instanceId, recipientAccount);
              const change =
                scenario === "task_deadline_changed"
                  ? hub?.findDeadlineChangeByRequestId(eventVersion)
                  : undefined;
              return JSON.stringify([
                pilotScope(instanceId),
                requiresRecipientGrant(instanceId),
                change?.source === "bzt_workbench"
                  ? stores.grants.get(instanceId, change.operatorAccount)
                  : null,
                ...(scenario === "task_deadline_changed"
                  ? [
                      [...managerRules(instanceId)].sort((a, b) =>
                        a.id.localeCompare(b.id),
                      ),
                    ]
                  : []),
                ...(scenario === "bug_accepted" || scenario === "bug_released"
                  ? [feedbackPrincipalsFor(instanceId)]
                  : []),
                grant && [
                  grant.principalType,
                  grant.feedbackAliases,
                  grant.mappingStatus,
                  grant.wecomUserId ?? null,
                  grant.taskNotifyAuthorized,
                  grant.bugNotifyAuthorized,
                  grant.bugMinimalDisclosureApproved,
                  grant.managerNotifyAuthorized,
                  grant.allowedProducts,
                  grant.updatedAt,
                ],
              ]);
            }
          : undefined,
        onRecipientPendingCancelled: (instanceId, recipientAccount) => {
          if (!existsSync(join(config.dataDir, "bug-lifecycle.db"))) return;
          const bugStore = openBugLifecycleStore(databaseOptions);
          try {
            bugStore.cancelPendingReporterNotificationsForRecipient(
              instanceId,
              recipientAccount,
            );
          } finally {
            bugStore.close();
          }
        },
      });
      const control = taskNotificationControl(config.dataDir, clock);
      try {
        for (const instanceId of Object.keys(config.instances))
          control.cancelIncompatible(
            mode,
            config.taskDeadlineAdjust.enabled ? mode : "off",
            effectivePolicy(instanceId).enabled,
            bugMode,
            instanceId,
          );
        control.reconcile();
        const authorization =
          stores &&
          createRecipientAuthorization({
            store: stores.grants,
            cancelPending: hub.cancelPendingForRecipient,
          });
        const admin =
          stores &&
          authorization &&
          createNotificationAdmin({
            admins,
            peopleAdmins,
            settings: stores.settings,
            grants: stores.grants,
            authorization,
            hub,
          });
        return {
          hub,
          control,
          authorization,
          admin,
          adjust: createTaskDeadlineAdjustService({
            hub,
            channel,
            identities,
            mode,
            coordinator: writeCoordinator,
            cancelObsolete: control.cancelObsolete,
            capabilityGuard: options.deadlineCapabilityGuard,
            managerScope,
            adminAccounts: deadlineAdmins,
            managerScopesFor: managerRules,
            authorizeManager,
            loadManagerDirectory,
            authorizeAdjustmentNotice: (receipt, task) =>
              receipt.source === "zentao_native"
                ? pilotAllowsProduct(receipt.instanceId, task.product)
                : deadlineTaskAllowed(
                    receipt.instanceId,
                    receipt.operatorAccount,
                    task.product,
                  ),
            departmentForAccount,
            departmentDirectoryAvailable,
            authorizedManagers: config.taskDeadlineAdjust.authorizedManagers,
          }),
        };
      } catch (error) {
        control.close();
        throw error;
      }
    } catch (error) {
      hub?.close();
      stores?.grants.close();
      stores?.settings.close();
      lockDb.close();
      throw error;
    }
  })();
  if (collectorConfig?.enabled && stores) {
    for (const [instanceId, scope] of Object.entries(
      collectorConfig.instances,
    )) {
      const remote = config.instances[instanceId];
      if (!remote || remote.enabled === false) continue;
      collectors.set(
        instanceId,
        createBackgroundCollectorAuth({
          baseUrl: remote.baseUrl,
          instanceId,
          clock,
          readPool: collectorReadPool,
          instanceHash: instanceHashOf(remote.baseUrl),
          scope: { ...scope, allowDirectory: true },
          credentials: { kind: collectorConfig.provider, env: baseEnv },
          protection: stores.settings.collectorProtection(instanceId),
          env: baseEnv,
          logSink,
          audit(event) {
            collectorEvents.set(instanceId, [
              ...(collectorEvents.get(instanceId) ?? []).slice(-19),
              event,
            ]);
            emitServerEvent(event);
          },
        }),
      );
    }
  }

  function emitServerEvent(event: ServerEvent): void {
    try {
      writeServerEvent(event, logSink, baseEnv);
    } catch {
      // 审计日志失败不掩盖业务结果。
    }
  }

  /** 未经 /user 核对的账号输入一律只记短哈希，避免错填的凭据明文入日志。 */
  function auditUnverifiedAccount(value: string): string {
    return `sha256:${hashText(value).slice(0, 16)}`;
  }

  function userKeyOf(instanceHash: string, account: string): string {
    return `${instanceHash}\n${account}`;
  }

  function acquireUserContext(
    baseUrl: string,
    instanceHash: string,
    account: string,
  ): UserContext {
    const key = userKeyOf(instanceHash, account);
    const existing = userContexts.get(key);
    if (existing) {
      existing.refs += 1;
      return existing;
    }
    const store = openLocalStore({
      baseUrl,
      account,
      clock,
      wal: true,
      busyTimeoutMs: 1000,
      dbPath: join(
        config.dataDir,
        "users",
        instanceHash,
        canonicalAccountDir(account),
        "state.db",
      ),
    });
    const snapshots = createPortalSnapshots(
      store.cache,
      clock,
      () => Promise.resolve(undefined),
      {
        ttlMs: reportTtlMs,
        bypassTools: bypassCacheTools,
        disableReportCache: true,
        failClosedOnPartial: true,
      },
    );
    const context: UserContext = { key, store, snapshots, refs: 1 };
    userContexts.set(key, context);
    return context;
  }

  function releaseUserContext(context: UserContext): void {
    context.refs = Math.max(0, context.refs - 1);
    if (context.refs === 0 && userContexts.get(context.key) === context) {
      userContexts.delete(context.key);
      context.store.close();
    }
  }

  function revokeSession(
    session: ServerSession,
    reason: SessionEndReason,
  ): void {
    if (session.revoked) return;
    emitServerEvent({
      event: "session_end",
      sessionTraceId: session.sessionTraceId,
      instanceId: session.instanceId,
      account: session.account,
      reason,
      ...(reason === "logout" ? { statusCode: 200 as const } : {}),
    });
    session.revoked = true;
    session.deadlineLifetime.abort();
    revokeZentaoReadClient(session.client);
    session.previews.clear();
    if (sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId);
    }
    if (session.busy === 0) {
      releaseUserContext(session.userContext);
    }
  }

  function sessionExpiryReason(
    session: ServerSession,
    now: number,
  ): SessionEndReason | undefined {
    const absoluteAt = session.createdAt + absoluteTimeoutMs;
    const idleAt = session.lastUsedAt + idleTimeoutMs;
    if (now < absoluteAt && now < idleAt) return undefined;
    // 两个期限都已过时记录先到的那个，便于试用日志准确归因。
    return idleAt <= absoluteAt ? "idle_timeout" : "absolute_timeout";
  }

  function pruneExpiredSessions(): void {
    const now = clock();
    for (const session of [...sessions.values()]) {
      const reason = sessionExpiryReason(session, now);
      if (reason) revokeSession(session, reason);
    }
  }

  function getActiveSession(
    sessionId: string | undefined,
    touchLastUsed: boolean,
    channel?: ServerSession["channel"],
  ): ServerSession {
    if (!sessionId) throw new BztError("AUTH_FAILED", "请先登录。");
    const session = sessions.get(sessionId);
    if (!session || session.revoked || (channel && session.channel !== channel))
      throw new BztError("AUTH_FAILED", "请先登录。");
    const now = clock();
    const expiry = sessionExpiryReason(session, now);
    if (expiry) {
      revokeSession(session, expiry);
      throw new BztError("AUTH_FAILED", "本次会话已过期，请重新登录。");
    }
    if (touchLastUsed) session.lastUsedAt = now;
    return session;
  }

  function portalSessions() {
    return [...sessions.values()].filter(({ channel }) => channel === "portal");
  }

  async function loadInstanceTeamConfig(instanceId: string): Promise<{
    config: TeamConfig;
    version: string;
    assertRevision: () => void;
    assertUnchanged: () => void;
  }> {
    const instance = config.instances[instanceId];
    if (!instance || instance.enabled === false)
      throw new BztError("PERMISSION_DENIED", "所选禅道实例不可用。");
    // 集中模式不读取宿主机个人 config.json，仅按实例不可变快照加载。
    const loaded = await loadFileConfig({
      env: { BZT_CONFIG: instance.teamConfigPath },
      optionalTeamConfig: false,
      includeTeamDocument: true,
    });
    const digest = hashText(loaded.teamDocument?.contents ?? "");
    const revision = peopleRevisions.get(instanceId) ?? 0;
    const staleAuthorization = () =>
      new BztError("PERMISSION_DENIED", "人员授权已变更，请重新读取或预览。");
    const assertRevision = () => {
      if ((peopleRevisions.get(instanceId) ?? 0) !== revision)
        throw staleAuthorization();
    };
    const assertUnchanged = () => {
      assertRevision();
      let current: string | undefined;
      try {
        current = hashText(readFileSync(instance.teamConfigPath, "utf8"));
      } catch {
        // 无法重读团队授权时拒绝使用进行中的授权。
      }
      if (current !== digest) throw staleAuthorization();
    };
    return {
      config: loaded.config,
      version: `${revision}:${digest}`,
      assertRevision,
      assertUnchanged,
    };
  }

  function authorizationFor(
    session: ServerSession,
    team: Awaited<ReturnType<typeof loadInstanceTeamConfig>>,
    request: AuthorizationRequest,
  ): EffectiveAuthorization {
    const assertCurrent = () => {
      getActiveSession(session.sessionId, false);
      team.assertUnchanged();
    };
    assertCurrent();
    return {
      ...resolveEffectiveAuthorization(team.config, session, request),
      version: team.version,
      assertCurrent,
    };
  }

  function deadlineAllowed(instanceId: string, account: string): boolean {
    const policy = config.taskDeadlineAdjust;
    if (
      config.readOnly ||
      !policy.enabled ||
      policy.allowedInstances?.includes(instanceId) === false ||
      !pilotAllowsAccount(instanceId, account)
    )
      return false;
    const approved = hasApprovedDeadlineAdjustGrant(
      stores?.grants.get(instanceId, account),
    );
    return (
      (policy.allowedAccounts?.includes(account) ?? approved) &&
      (!requiresRecipientGrant(instanceId) || approved)
    );
  }

  function deadlineTaskAllowed(
    instanceId: string,
    account: string,
    product: TaskDetail["product"],
  ): boolean {
    if (
      !deadlineAllowed(instanceId, account) ||
      !pilotAllowsProduct(instanceId, product)
    )
      return false;
    if (!requiresRecipientGrant(instanceId)) return true;
    return (
      typeof product === "number" &&
      notification?.authorization?.authorizeTaskDeadlineAdjust({
        instanceId,
        recipientAccount: account,
        scenario: "task_deadline_adjust",
        productId: product,
      }) === true
    );
  }

  const cardBase = config.notify.wecomApp?.verifiedWorkbenchUrl;
  const allowHttpCard =
    config.notify.wecomApp?.allowInsecureWorkbenchHttp === true;
  const notificationPreviewLink = buildVerifiedWorkbenchLink(
    cardBase,
    { view: "notifications-preview" },
    allowHttpCard,
  );

  function canOpenDeadline(scope: TaskDeadlineScope, task: TaskDetail) {
    if (
      getCapability("task.deadline.update").state !== "verified" ||
      !deadlineTaskAllowed(scope.instanceId, scope.account, task.product)
    )
      return false;
    try {
      assertTaskDeadlineEditable(task, scope.account);
      return true;
    } catch (error) {
      if (error instanceof BztError) return false;
      throw error;
    }
  }

  function withTaskCardLinks(scope: TaskDeadlineScope): TaskDeadlineScope {
    return {
      ...scope,
      // 只决定卡片入口。打开后始终要登录，再按当前本人权限和任务状态核验。
      deadlineLinkFor(task) {
        if (!notificationPreviewLink || !canOpenDeadline(scope, task))
          return undefined;
        return buildVerifiedWorkbenchLink(
          cardBase,
          { view: "task-deadline", taskId: task.id },
          allowHttpCard,
        );
      },
    };
  }

  function sessionReadScope(session: ServerSession) {
    const expires = Math.min(
      session.createdAt + absoluteTimeoutMs,
      session.lastUsedAt + idleTimeoutMs,
    );
    const timeLeft = Math.min(2_147_483_647, Math.max(0, expires - clock()));
    return {
      client: session.client,
      signal: AbortSignal.any([
        session.deadlineLifetime.signal,
        AbortSignal.timeout(timeLeft),
      ]),
      isAuthorized: () =>
        !closed && !session.revoked && !sessionExpiryReason(session, clock()),
    };
  }

  function onlineSession(instanceId: string, account: string) {
    const now = clock();
    const session = portalSessions()
      .reverse()
      .filter(
        (entry) =>
          entry.instanceId === instanceId &&
          entry.account === account &&
          !entry.revoked &&
          !sessionExpiryReason(entry, now),
      )
      .sort((first, second) => second.lastUsedAt - first.lastUsedAt)[0];
    return closed ? undefined : session;
  }

  function latestVerifiedSession(instanceId: string, account: string) {
    const now = clock();
    return portalSessions()
      .reverse()
      .filter(
        (entry) =>
          entry.instanceId === instanceId &&
          entry.account === account &&
          !entry.revoked &&
          !sessionExpiryReason(entry, now),
      )
      .sort((first, second) => second.createdAt - first.createdAt)[0];
  }

  function managerScope(instanceId: string, account: string) {
    const session = onlineSession(instanceId, account);
    return session && sessionReadScope(session);
  }

  function deadlineScope(
    session: ServerSession,
    team: TeamConfig,
  ): TaskDeadlineAdjustScope {
    return {
      ...sessionReadScope(session),
      instanceId: session.instanceId,
      instanceHash: session.instanceHash,
      account: session.account,
      team,
      clock,
      timezone: config.notify.timezone,
      settings: taskRiskSettings,
      notificationPolicy: effectivePolicy(session.instanceId),
      includeParentTasks: parentNotificationsEnabled(session.instanceId),
      isParentTasksEnabled: () =>
        parentNotificationsEnabled(session.instanceId),
      includesProduct: (product) =>
        pilotAllowsProduct(session.instanceId, product),
      membership: { deptIds: session.viewer.dept ? [session.viewer.dept] : [] },
      env: baseEnv,
      riskControl: notification?.control,
      invalidate: () => {
        notification?.control.invalidateRiskBaseline(
          session.instanceId,
          session.account,
        );
        session.userContext.snapshots.invalidate();
      },
    };
  }

  function deadlineOperatorScope(
    scope: TaskDeadlineAdjustScope,
  ): TaskDeadlineAdjustScope {
    return {
      ...scope,
      isAccountAllowed: () => deadlineAllowed(scope.instanceId, scope.account),
      canAdjustTask: (product) =>
        deadlineTaskAllowed(scope.instanceId, scope.account, product),
    };
  }

  async function collectorScope(
    instanceId: string,
  ): Promise<TaskDeadlineAdjustScope | undefined> {
    const auth = collectors.get(instanceId);
    const instance = config.instances[instanceId];
    if (!auth || !instance || closed) return;
    await auth.start();
    if (auth.status().state !== "ready" || closed) return;
    const { config: team } = await loadInstanceTeamConfig(instanceId);
    const client = auth.client();
    const signal = AbortSignal.timeout(collectorRoundBudgetMs);
    return {
      client,
      signal,
      team,
      clock,
      instanceId,
      account: "__collector__",
      instanceHash: instanceHashOf(instance.baseUrl),
      backgroundRead: true,
      timezone: config.notify.timezone,
      settings: taskRiskSettings
        ? { ...taskRiskSettings, roundBudgetMs: collectorRoundBudgetMs }
        : undefined,
      env: baseEnv,
      notificationPolicy: effectivePolicy(instanceId),
      includeParentTasks: parentNotificationsEnabled(instanceId),
      isParentTasksEnabled: () => parentNotificationsEnabled(instanceId),
      includesProduct: (product) =>
        typeof product === "number" &&
        collectorConfig?.instances[instanceId]?.products.includes(product) ===
          true &&
        pilotAllowsProduct(instanceId, product),
      riskControl: notification?.control,
      invalidate: () => {},
      isAuthorized: () =>
        !closed &&
        !signal.aborted &&
        auth.status().state === "ready" &&
        auth.client() === client,
    };
  }

  function parentNotificationsEnabled(instanceId: string): boolean {
    const pilot = pilotScope(instanceId);
    return pilot?.enabled === true && pilot.includeParentTasks;
  }

  async function loadManagerDirectory(
    scope: TaskDeadlineAdjustScope,
    signal?: AbortSignal,
  ): Promise<DepartmentDirectory> {
    const reader =
      !isManaged(scope.instanceId) || scope.backgroundRead
        ? scope
        : await collectorScope(scope.instanceId);
    if (!reader)
      throw new BztError("ZENTAO_UNAVAILABLE", "通知接收人目录暂不可读。");
    return loadNotificationDirectory({
      ...reader,
      signal:
        reader.signal && signal
          ? AbortSignal.any([reader.signal, signal])
          : (signal ?? reader.signal),
      isAuthorized: () => reader.isAuthorized() && scope.isAuthorized(),
    });
  }

  async function authorizeManager(
    scope: TaskDeadlineAdjustScope,
    task: Awaited<ReturnType<typeof getTaskDetail>>,
    account: string,
    fresh?: DepartmentDirectory,
  ) {
    if (
      !pilotAllowsAccount(scope.instanceId, account) ||
      !pilotAllowsProduct(scope.instanceId, task.product)
    )
      return false;
    if (!requiresRecipientGrant(scope.instanceId)) return undefined;
    if (typeof task.product !== "number" || !notification?.authorization)
      return false;
    const { directory } = fresh ?? (await loadManagerDirectory(scope));
    const decision = notification.authorization.authorizeDelivery({
      instanceId: scope.instanceId,
      recipientAccount: account,
      scenario: "task_deadline_changed",
      productId: task.product,
      directoryEntry: directory.get(account),
    });
    return (
      decision.valid &&
      notification.hub.mappingMatches(
        scope.instanceId,
        account,
        decision.wecomUserId,
      )
    );
  }

  function collectorRecipients(
    scope: TaskDeadlineScope,
    evidence: NotificationEvidence,
  ): TaskDeadlineScope[] {
    const authorization = notification?.authorization;
    if (!authorization || !stores) return [];
    const allowedProducts =
      collectorConfig?.instances[scope.instanceId]?.products ??
      Object.keys(scope.team.products).map(Number);
    return stores.grants.list(scope.instanceId).flatMap((grant) => {
      if (grant.principalType === "wecom_only") return [];
      const account = grant.account;
      const user = evidence.directory.get(account);
      if (!user) return [];
      const allows = (productId: number) => {
        if (
          !pilotAllowsAccount(scope.instanceId, account) ||
          !pilotAllowsProduct(scope.instanceId, productId)
        )
          return false;
        const decision = authorization.authorizeDelivery({
          instanceId: scope.instanceId,
          recipientAccount: account,
          scenario: "task_daily_digest",
          productId,
          directoryEntry: user,
        });
        return (
          decision.valid &&
          identities.resolve(scope.instanceId, account).status === "approved"
        );
      };
      if (!allowedProducts.some(allows)) return [];
      return [
        {
          ...scope,
          account,
          membership: evidence.membership(user),
          inventory: {
            ...evidence.inventory,
            tasks: evidence.inventory.tasks.filter(
              (task) =>
                isResponsibleForTask(task, account, scope.includeParentTasks) &&
                typeof task.product === "number" &&
                allows(task.product),
            ),
          },
          authorizeEmptyDigest: async () => allowedProducts.some(allows),
          authorizeRecipientTask: async (task) =>
            (!(task.isParent || task.children.length > 0) ||
              parentNotificationsEnabled(scope.instanceId)) &&
            typeof task.product === "number" &&
            allowedProducts.includes(task.product) &&
            allows(task.product),
          isAuthorized: () =>
            scope.isAuthorized() && allowedProducts.some(allows),
        },
      ];
    });
  }

  async function withDeadlineSession<T>(
    sessionId: string,
    run: (
      scope: TaskDeadlineAdjustScope,
      service: NonNullable<typeof notification>["adjust"],
    ) => Promise<T>,
    admin = false,
  ): Promise<T> {
    const session = getActiveSession(sessionId, true, "portal");
    if (
      !notification ||
      !(admin
        ? deadlineAdmins.includes(session.account)
        : deadlineAllowed(session.instanceId, session.account))
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "当前实例或账号未开启自助任务改期。",
      );
    session.busy++;
    try {
      const team = await loadInstanceTeamConfig(session.instanceId);
      getActiveSession(sessionId, false);
      if (!admin && !deadlineAllowed(session.instanceId, session.account))
        throw new BztError(
          "PERMISSION_DENIED",
          "当前实例或账号未开启自助任务改期。",
        );
      const scope = deadlineScope(session, team.config);
      return await run(
        admin ? scope : deadlineOperatorScope(scope),
        notification.adjust,
      );
    } finally {
      session.busy--;
      if (session.busy === 0 && session.revoked)
        releaseUserContext(session.userContext);
    }
  }

  async function scheduleDeadlineRound(): Promise<void> {
    if (!notification || !taskRiskSettings || closed) return;
    departmentDirectories.clear();
    for (const instanceId of Object.keys(config.instances)) {
      if (departmentRuleEnabled(instanceId)) departmentAttempts.add(instanceId);
    }
    const key = (instanceId: string, account: string) =>
      JSON.stringify([instanceId, account]);
    const scopes = new Map<string, TaskDeadlineScope>();
    const operatorScopes = new Map<string, TaskDeadlineAdjustScope>();
    const backgroundReaders = new Map<string, TaskDeadlineAdjustScope>();
    const nativeOnlineScopes = new Map<string, TaskDeadlineAdjustScope>();
    const nativeScans = new Map<
      string,
      { scope: TaskDeadlineAdjustScope; inventory: TaskScan }[]
    >();
    function addNativeScan(
      scope: TaskDeadlineAdjustScope,
      inventory: TaskScan,
    ) {
      const scans = nativeScans.get(scope.instanceId) ?? [];
      scans.push({ scope, inventory });
      nativeScans.set(scope.instanceId, scans);
    }
    const blocked = new Set<string>();
    const online = portalSessions().sort(
      (first, second) => second.lastUsedAt - first.lastUsedAt,
    );
    for (const session of online) {
      if (closed) return;
      const scopeKey = key(session.instanceId, session.account);
      if (operatorScopes.has(scopeKey)) continue;
      try {
        getActiveSession(session.sessionId, false);
        const { config: team } = await loadInstanceTeamConfig(
          session.instanceId,
        );
        const scope = deadlineScope(session, team);
        if (!scope.isAuthorized()) continue;
        operatorScopes.set(scopeKey, deadlineOperatorScope(scope));
        if (isManaged(session.instanceId)) continue;
        nativeOnlineScopes.set(scopeKey, scope);
        if (taskDiscoveryAllowed(scope.instanceId, scope.account))
          scopes.set(scopeKey, scope);
      } catch {
        blocked.add(scopeKey);
      }
    }
    for (const instanceId of collectors.keys()) {
      if (closed) return;
      departmentAttempts.add(instanceId);
      evidenceByInstance.delete(instanceId);
      try {
        const reader = await collectorScope(instanceId);
        if (!reader) continue;
        const inventoryRead = scanTaskInventory(reader);
        const [inventory, evidenceResult] = await Promise.allSettled([
          inventoryRead,
          loadNotificationEvidence(reader, inventoryRead),
        ]);
        if (closed) return;
        if (inventory.status === "fulfilled")
          addNativeScan(reader, inventory.value);
        if (evidenceResult.status === "rejected") throw evidenceResult.reason;
        const evidence = evidenceResult.value;
        evidenceByInstance.set(instanceId, evidence);
        rememberDepartmentDirectory(instanceId, evidence);
        recentGaps.task_deadline.set(instanceId, evidence.inventory.gaps);
        if (
          evidence.inventory.gaps.some(
            ({ reasonCode }) => reasonCode !== "parent_task_unassigned",
          )
        )
          continue;
        backgroundReaders.set(instanceId, reader);
        const policy = effectivePolicy(instanceId);
        notification.control.cancelIncompatible(
          mode,
          config.taskDeadlineAdjust.enabled ? mode : "off",
          policy.enabled,
          bugMode,
          instanceId,
        );
        const directoryUnavailable =
          !evidence.departmentDirectoryComplete &&
          policy.scopedOverrides.some(
            ({ scope }) =>
              scope.type === "team_or_department" && scope.deptIds?.length,
          );
        if (!policy.enabled) continue;
        const conflictedAccounts = new Set(
          summarizeTaskPolicyForMembers(policy, evidence.members)
            .filter(({ conflicted }) => conflicted)
            .map(({ account }) => account),
        );
        if (directoryUnavailable || conflictedAccounts.size > 0) {
          const gaps = [
            {
              source: "轮次",
              reasonCode: directoryUnavailable
                ? ("read_unavailable" as const)
                : ("task_policy_conflict" as const),
            },
          ];
          recentGaps.task_deadline.set(instanceId, [
            ...evidence.inventory.gaps,
            ...gaps,
          ]);
          emitServerEvent({
            event: "notification_scan",
            scenario: "task_deadline",
            instanceId,
            completeness: "partial",
            gaps,
          });
        }
        for (const scope of collectorRecipients(reader, evidence)) {
          const scopeKey = key(instanceId, scope.account);
          if (directoryUnavailable || conflictedAccounts.has(scope.account)) {
            blocked.add(scopeKey);
          } else {
            scopes.set(scopeKey, scope);
          }
        }
      } catch {
        const gaps = [
          { source: "轮次", reasonCode: "read_unavailable" as const },
        ];
        recentGaps.task_deadline.set(instanceId, gaps);
        emitServerEvent({
          event: "notification_scan",
          scenario: "task_deadline",
          instanceId,
          completeness: "partial",
          gaps,
        });
      }
    }
    if (options.taskNotificationScopes && !closed) {
      for (const source of await options.taskNotificationScopes()) {
        const scopeKey = key(source.instanceId, source.account);
        const instance = config.instances[source.instanceId];
        if (
          !instance ||
          instance.enabled === false ||
          nativeOnlineScopes.has(scopeKey) ||
          blocked.has(scopeKey) ||
          isManaged(source.instanceId) ||
          !source.isAuthorized() ||
          source.signal?.aborted ||
          !source.authorizeRecipientTask
        )
          continue;
        try {
          const { config: team } = await loadInstanceTeamConfig(
            source.instanceId,
          );
          const scope = {
            ...source,
            instanceHash: instanceHashOf(instance.baseUrl),
            invalidate: () => {},
            team,
            clock,
            timezone: config.notify.timezone,
            env: baseEnv,
            settings: taskRiskSettings,
            notificationPolicy: taskPolicy,
            includeParentTasks: parentNotificationsEnabled(source.instanceId),
            isParentTasksEnabled: () =>
              parentNotificationsEnabled(source.instanceId),
            includesProduct: (product: TaskDetail["product"]) =>
              pilotAllowsProduct(source.instanceId, product),
            riskControl: notification.control,
            isAuthorized: () => !closed && source.isAuthorized(),
          };
          nativeOnlineScopes.set(scopeKey, scope);
          if (
            taskPolicy.enabled &&
            taskDiscoveryAllowed(source.instanceId, source.account)
          )
            scopes.set(scopeKey, scope);
        } catch {
          blocked.add(scopeKey);
        }
      }
    }
    for (const [scopeKey, scope] of nativeOnlineScopes) {
      if (closed) return;
      const directoryRead =
        departmentRuleEnabled(scope.instanceId) &&
        !departmentDirectoryAvailable(scope.instanceId)
          ? loadNotificationDirectory(scope).catch(() => undefined)
          : undefined;
      const inventory = await scanTaskInventory(scope);
      const directory = await directoryRead;
      if (directory?.departmentDirectoryComplete)
        rememberDepartmentDirectory(scope.instanceId, directory);
      addNativeScan(scope, inventory);
      const personal = scopes.get(scopeKey);
      if (personal) scopes.set(scopeKey, { ...personal, inventory });
    }
    for (const [instanceId, scans] of nativeScans) {
      if (closed) return;
      const gaps = scans.flatMap(({ inventory }) =>
        inventory.gaps.map(({ source, reasonCode }) => ({
          source,
          reasonCode,
        })),
      );
      const inventoryGapCount = gaps.length;
      try {
        const nativeGaps =
          await notification.adjust.discoverNativeDeadlineChanges(
            scans,
            [...operatorScopes.values()].filter(
              (scope) => scope.instanceId === instanceId,
            ),
          );
        gaps.push(
          ...nativeGaps.map(({ source, reasonCode }) => ({
            source,
            reasonCode,
          })),
        );
      } catch (error) {
        const reported =
          error instanceof BztError
            ? z.array(taskRiskGapSchema).safeParse(error.details?.gaps).data
            : undefined;
        gaps.push(
          ...(reported ?? [
            { source: "改期历史", reasonCode: "read_unavailable" },
          ]),
        );
      }
      const recent = isManaged(instanceId)
        ? [
            ...(recentGaps.task_deadline.get(instanceId) ?? []),
            ...gaps.slice(inventoryGapCount),
          ]
        : gaps;
      recentGaps.task_deadline.set(instanceId, recent.slice(-20));
      if (gaps.length > 0)
        emitServerEvent({
          event: "notification_scan",
          scenario: "task_deadline",
          instanceId,
          completeness: "partial",
          gaps: gaps.slice(-20),
        });
    }
    for (const [scopeKey, scope] of scopes) {
      if (isManaged(scope.instanceId)) continue;
      let directoryRead:
        ReturnType<typeof loadNotificationDirectory> | undefined;
      async function allowsTaskProducts(
        productIds: number[],
        signal: AbortSignal,
      ) {
        if (!taskDiscoveryAllowed(scope.instanceId, scope.account))
          return false;
        if (!requiresRecipientGrant(scope.instanceId)) return true;
        const authorization = notification?.authorization;
        if (!authorization || productIds.length === 0) return false;
        const { directory } = await (directoryRead ??=
          loadNotificationDirectory({
            ...scope,
            signal,
          }));
        signal.throwIfAborted();
        return productIds
          .filter((id) => pilotAllowsProduct(scope.instanceId, id))
          .some((productId) => {
            const decision = authorization.authorizeDelivery({
              instanceId: scope.instanceId,
              recipientAccount: scope.account,
              scenario: "task_daily_digest",
              productId,
              directoryEntry: directory.get(scope.account),
            });
            return (
              decision.valid &&
              notification.hub.mappingMatches(
                scope.instanceId,
                scope.account,
                decision.wecomUserId,
              )
            );
          });
      }
      const upstream = scope.authorizeRecipientTask;
      const upstreamFilter = scope.filterRecipientTask;
      const taskGranted = async (task: TaskDetail, signal: AbortSignal) => {
        if (
          !taskDiscoveryAllowed(scope.instanceId, scope.account) ||
          ((task.isParent || task.children.length > 0) &&
            !parentNotificationsEnabled(scope.instanceId))
        )
          return false;
        if (!requiresRecipientGrant(scope.instanceId)) return true;
        const detail = await resolveTaskDetailProduct(scope.client, task, {
          signal,
          isAuthorized: scope.isAuthorized,
        });
        return allowsTaskProducts(
          typeof detail.product === "number" ? [detail.product] : [],
          signal,
        );
      };
      scopes.set(scopeKey, {
        ...scope,
        authorizeEmptyDigest: async (signal) =>
          (!scope.authorizeEmptyDigest ||
            (await scope.authorizeEmptyDigest(signal))) &&
          allowsTaskProducts(
            Object.keys(scope.team.products).map(Number),
            signal,
          ),
        filterRecipientTask: async (task, signal) =>
          (!upstreamFilter || (await upstreamFilter(task, signal))) &&
          (await taskGranted(task, signal)),
        authorizeRecipientTask: async (task, signal) =>
          (!upstream || (await upstream(task, signal))) &&
          (await taskGranted(task, signal)),
      });
    }
    const legacyRoundGaps = new Map<
      string,
      { source: string; reasonCode: string }[]
    >();
    for (const [scopeKey, scope] of scopes) {
      if (closed) return;
      try {
        const result = await runTaskDeadlineNotifications(
          withTaskCardLinks(scope),
          notification.hub,
          notificationPreviewLink,
        );
        if (!isManaged(scope.instanceId))
          legacyRoundGaps.set(
            scope.instanceId,
            [
              ...(legacyRoundGaps.get(scope.instanceId) ?? []),
              ...result.gaps,
            ].slice(-20),
          );
        if (
          result.completeness === "partial" &&
          result.gaps.some(
            ({ reasonCode }) =>
              reasonCode !== "recipient_acl_denied" &&
              reasonCode !== "parent_task_unassigned",
          )
        )
          blocked.add(scopeKey);
        if (result.gaps.length > 0)
          emitServerEvent({
            event: "notification_scan",
            scenario: "task_deadline",
            instanceId: scope.instanceId,
            completeness: result.completeness,
            gaps: result.gaps.map(({ source, reasonCode }) => ({
              source,
              reasonCode,
            })),
          });
      } catch {
        blocked.add(scopeKey);
      }
    }
    for (const [instanceId, gaps] of legacyRoundGaps) {
      const combined = [
        ...(recentGaps.task_deadline.get(instanceId) ?? []),
        ...gaps,
      ];
      const unique = new Map(combined.map((gap) => [JSON.stringify(gap), gap]));
      recentGaps.task_deadline.set(instanceId, [...unique.values()].slice(-20));
    }
    const active = [...scopes.values()].filter((scope) => scope.isAuthorized());
    if (
      closed ||
      (active.length === 0 &&
        backgroundReaders.size === 0 &&
        operatorScopes.size === 0 &&
        nativeScans.size === 0)
    )
      return;
    await notification.hub.flushPending({
      scenarios: [
        ...taskPolicyScenarios,
        ...taskRiskScenarios,
        "task_deadline_changed",
      ],
      revalidate: async (record, signal) => {
        if (record.scenario === "task_deadline_changed") {
          const change = notification.hub.findDeadlineChangeByRequestId(
            record.eventVersion,
          );
          if (!change)
            return { valid: false, reasonCode: "missing_deadline_change" };
          if (
            change.source === "bzt_workbench" &&
            !deadlineAllowed(change.instanceId, change.operatorAccount)
          )
            return { valid: false, reasonCode: "adjustment_disabled" };
          const manager = operatorScopes.get(
            key(change.instanceId, record.recipientAccount),
          );
          const operator = operatorScopes.get(
            key(change.instanceId, change.operatorAccount),
          );
          const nativeReaders = nativeScans.get(change.instanceId);
          const scope =
            change.source === "zentao_native"
              ? manager?.isAuthorized()
                ? manager
                : (nativeReaders?.find(
                    ({ scope, inventory }) =>
                      scope.isAuthorized() &&
                      inventory.tasks.some(({ id }) => id === change.taskId),
                  )?.scope ??
                  nativeReaders?.find(({ scope }) => scope.isAuthorized())
                    ?.scope)
              : isManaged(change.instanceId)
                ? backgroundReaders.get(change.instanceId)
                : manager?.isAuthorized()
                  ? manager
                  : operator;
          if (!scope?.isAuthorized())
            throw new BztError(
              "AUTH_FAILED",
              "等待主管或改期操作人的有效会话复核。",
            );
          return notification.adjust.revalidateAdjustment(scope, change)(
            record,
            signal,
          );
        }
        if (!taskDiscoveryAllowed(record.instanceId, record.recipientAccount))
          return { valid: false, reasonCode: "recipient_scenario_denied" };
        const owner = key(record.instanceId, record.recipientAccount);
        const entry = scopes.get(owner);
        if (!entry || !entry.isAuthorized() || blocked.has(owner))
          throw new BztError(
            "ZENTAO_UNAVAILABLE",
            "等待完整的个人任务权限复核。",
          );
        return (
          entry.notificationPolicy?.enabled
            ? revalidatePolicyTaskNotification(entry, notification.hub)
            : revalidateTaskRisk(entry)
        )(record, signal);
      },
    });
    if (!closed) notification.control.reconcile();
  }

  async function scheduleBugRound(): Promise<BugLifecycleScanResult[]> {
    const results: BugLifecycleScanResult[] = [];
    if (
      !notification ||
      !config.notify.enabled ||
      bugSettings.mode === "off" ||
      closed
    )
      return results;
    pruneExpiredSessions();
    const roundDeadline = clock() + collectorRoundBudgetMs;
    const roundTimer = AbortSignal.timeout(collectorRoundBudgetMs);
    const online = portalSessions().sort(
      (first, second) => second.lastUsedAt - first.lastUsedAt,
    );
    const record = (result: BugLifecycleScanResult) => {
      results.push(result);
      recentGaps.bug_lifecycle.set(result.instanceId, result.gaps.slice(-20));
      if (result.gaps.length > 0)
        emitServerEvent({
          event: "notification_scan",
          instanceId: result.instanceId,
          scenario: "bug_lifecycle",
          completeness: "partial",
          gaps: result.gaps.map(({ source, reasonCode }) => ({
            source,
            reasonCode,
          })),
        });
    };
    const onlineInstances = new Set([
      ...collectors.keys(),
      ...online.map(({ instanceId }) => instanceId),
    ]);
    for (const instanceId of onlineInstances) {
      if (closed || roundTimer.aborted || clock() >= roundDeadline) break;
      const scannerAllowed = (account: string) =>
        pilotAllowsAccount(instanceId, account) &&
        (!requiresRecipientGrant(instanceId) ||
          stores?.grants.get(instanceId, account)?.mappingStatus ===
            "approved");
      const session = online.find(
        (candidate) =>
          candidate.instanceId === instanceId &&
          scannerAllowed(candidate.account) &&
          (bugSettings.scannerAccounts?.includes(candidate.account) ?? true) &&
          !candidate.revoked &&
          !sessionExpiryReason(candidate, clock()),
      );
      const managed = isManaged(instanceId);
      const background = managed
        ? await collectorScope(instanceId).catch(() => undefined)
        : undefined;
      const reader = managed
        ? background
        : session && sessionReadScope(session);
      if (!reader) {
        record({
          instanceId,
          mode: bugSettings.mode,
          completeness: "partial",
          gaps: [
            {
              source: "bugs",
              reasonCode: "scanner_session_unavailable",
              reason: "等待配置中扫描账号的有效会话。",
            },
          ],
          baselineEstablished: false,
          acceptedNotified: 0,
          releasedNotified: 0,
          undeliverable: 0,
        });
        continue;
      }
      if (!reader.isAuthorized()) continue;
      const boundary = {
        roundDeadline,
        isAuthorized: () =>
          reader.isAuthorized() &&
          (managed ||
            (session !== undefined && scannerAllowed(session.account))),
        signal: reader.signal
          ? AbortSignal.any([reader.signal, roundTimer])
          : roundTimer,
      };
      const team =
        background?.team ??
        (await loadInstanceTeamConfig(instanceId)
          .then(({ config }) => config)
          .catch(() => undefined));
      const products = bugSettings.products.filter(
        (id) =>
          pilotAllowsProduct(instanceId, id) &&
          (!managed ||
            collectorConfig?.instances[instanceId]?.products.includes(id)),
      );
      if (products.length === 0 || (managed && !notification.authorization))
        continue;
      const notifier = createBugLifecycleNotifier({
        instanceId,
        client: reader.client,
        hub: notification.hub,
        dataDir: config.dataDir,
        config: { ...bugSettings, products },
        clock,
        timezone: config.notify.timezone,
        productNames: Object.fromEntries(
          Object.entries(team?.products ?? {}).map(([id, { name }]) => [
            id,
            name,
          ]),
        ),
        moduleNames: Object.fromEntries(
          Object.entries(team?.modules ?? {}).map(([id, { name }]) => [
            id,
            name,
          ]),
        ),
        env: baseEnv,
        authorizeRecipient: (input) => {
          if (!pilotAllowsAccount(input.instanceId, input.recipientAccount))
            return { valid: false, reasonCode: "recipient_not_approved" };
          if (!pilotAllowsProduct(input.instanceId, input.productId))
            return { valid: false, reasonCode: "recipient_product_denied" };
          return requiresRecipientGrant(input.instanceId)
            ? (notification.authorization?.authorizeDelivery(input) ?? {
                valid: false,
                reasonCode: "recipient_not_approved",
              })
            : undefined;
        },
        managedAuthorization: managed,
        externalPrincipals: () => feedbackPrincipalsFor(instanceId),
        recipientScope: managed
          ? undefined
          : (account) => {
              for (const candidate of online) {
                if (
                  candidate.instanceId !== instanceId ||
                  candidate.account !== account
                )
                  continue;
                const scope = sessionReadScope(candidate);
                if (scope.isAuthorized()) return scope;
              }
              return undefined;
            },
      });
      activeBugNotifier = notifier;
      try {
        const result = await notifier.scan(boundary);
        record(result);
        if (!closed) await notifier.flushPending(boundary, result.gaps);
      } finally {
        notifier.close();
        activeBugNotifier = undefined;
      }
    }
    return results;
  }

  async function simulateNotificationRound(scope: TaskDeadlineAdjustScope) {
    if (!scope.isAuthorized() || !notification?.authorization)
      throw new BztError("PERMISSION_DENIED", "通知模拟不可用。");
    const dataDir = await mkdtemp(join(config.dataDir, "notification-sim-"));
    let simulation: ReturnType<typeof createNotificationHub> | undefined;
    let notifier: BugLifecycleNotifier | undefined;
    try {
      // 独立账本不接入真实企微通道。所有消息强制 dry-run。
      simulation = createNotificationHub({
        dataDir,
        clock,
        timezone: config.notify.timezone,
        identityResolver: identities,
        env: baseEnv,
        logSink: () => {},
      });
      const policy = effectivePolicy(scope.instanceId);
      const baseSettings = scope.settings ?? configuredTaskSettings;
      const dryScope: TaskDeadlineScope = {
        ...scope,
        riskControl: undefined,
        settings: {
          mode: "dry-run",
          runAt: policy.global.digestRunAt,
          workdaysOnly: policy.global.workdaysOnly,
          overdueMaxPerWorkday: 1,
          ...(baseSettings?.dueSoonWorkdays !== undefined
            ? { dueSoonWorkdays: baseSettings.dueSoonWorkdays }
            : {}),
          ...(baseSettings?.maxPagesPerExecution !== undefined
            ? { maxPagesPerExecution: baseSettings.maxPagesPerExecution }
            : {}),
          maxConcurrency: baseSettings?.maxConcurrency ?? 1,
          roundBudgetMs:
            baseSettings?.roundBudgetMs ??
            (scope.backgroundRead ? collectorRoundBudgetMs : 60_000),
        },
        notificationPolicy: { ...policy, enabled: true },
      };
      const evidence = await loadNotificationEvidence(dryScope);
      const recipients = collectorRecipients(dryScope, evidence);
      const people = summarizeTaskPolicyForMembers(policy, evidence.members);
      const conflicts = people.flatMap(({ conflicts }) => conflicts);
      const taskResults = [];
      const conflicted = new Set(
        people
          .filter(({ conflicted }) => conflicted)
          .map(({ account }) => account),
      );
      const departmentUnavailable =
        !evidence.departmentDirectoryComplete &&
        policy.scopedOverrides.some(
          ({ scope }) =>
            scope.type === "team_or_department" && scope.deptIds?.length,
        );
      if (!departmentUnavailable)
        for (const source of recipients)
          if (!conflicted.has(source.account))
            taskResults.push(
              await runTaskDeadlineNotifications(source, simulation),
            );
      const scopeProducts =
        collectorConfig?.instances[scope.instanceId]?.products ??
        Object.keys(scope.team.products).map(Number);
      const products = (
        bugSettings.mode === "off"
          ? scopeProducts
          : bugSettings.products.filter((id) => scopeProducts.includes(id))
      ).filter((id) => pilotAllowsProduct(scope.instanceId, id));
      if (products.length > 0) {
        notifier = createBugLifecycleNotifier({
          instanceId: scope.instanceId,
          client: scope.client,
          hub: simulation,
          dataDir,
          clock,
          config: { mode: "dry-run", products },
          authorizeRecipient: notification.authorization.authorizeDelivery,
          externalPrincipals: () => feedbackPrincipalsFor(scope.instanceId),
          timezone: config.notify.timezone,
          env: baseEnv,
        });
      }
      const bugs = await notifier?.scan({
        signal: scope.signal,
        isAuthorized: scope.isAuthorized,
      });
      const taskGaps = [
        ...evidence.inventory.gaps,
        ...taskResults.flatMap((result) => result.gaps),
        ...(departmentUnavailable
          ? [{ source: "轮次", reasonCode: "read_unavailable" as const }]
          : conflicted.size
            ? [{ source: "轮次", reasonCode: "task_policy_conflict" as const }]
            : []),
      ];
      if (departmentUnavailable || conflicted.size > 0)
        emitServerEvent({
          event: "notification_scan",
          scenario: "task_deadline",
          instanceId: scope.instanceId,
          completeness: "partial",
          gaps: taskGaps.map(({ source, reasonCode }) => ({
            source,
            reasonCode,
          })),
        });
      return {
        mode: "dry-run" as const,
        completeness: taskGaps.length
          ? ("partial" as const)
          : ("complete" as const),
        reader: scope.backgroundRead ? "collector" : "admin_read_only",
        recipients: recipients.length,
        tasks: evidence.inventory.tasks.length,
        conflicts,
        taskGaps,
        bugs,
        outbox: simulation.summary(scope.instanceId),
        details: simulation.listOutbox(scope.instanceId, { limit: 100 }).items,
      };
    } finally {
      notifier?.close();
      simulation?.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }

  async function peopleAdminAction(
    sessionId: string,
    action: "directory" | "roles" | "roles/save",
    body: unknown,
  ) {
    const session = getActiveSession(sessionId, true, "portal");
    const { instanceId, account } = session;
    const canManagePeople = peopleAdmins.includes(account);
    const canManageNotifications = admins.includes(account);
    const authorize = () => {
      getActiveSession(sessionId, false, "portal");
      if (!(
        canManagePeople ||
        (action === "directory" && canManageNotifications)
      ))
        throw new BztError("PERMISSION_DENIED", "当前账号无权维护人员授权。");
    };
    authorize();
    if (action === "directory") {
      const team = await loadInstanceTeamConfig(instanceId);
      authorize();
      team.assertUnchanged();
      return {
        instanceId,
        canManagePeople,
        canManageNotifications,
        people: buildPeopleDirectory(
          team.config,
          stores?.grants.list(instanceId) ?? [],
        ),
      };
    }
    const instance = config.instances[instanceId];
    if (!instance || instance.enabled === false)
      throw new BztError("PERMISSION_DENIED", "所选禅道实例不可用。");
    return editPersonRoles({
      action,
      body,
      path: instance.teamConfigPath,
      instanceId,
      actor: account,
      env: baseEnv,
      authorize,
      verifyActiveAccount: async (target) => {
        if (isWecomOnlyPrincipalKey(target))
          throw new BztError("INVALID_INPUT", "纯企微反馈者不支持禅道职责。");
        const { items, truncated } = await listUsers(
          session.client,
          sessionReadScope(session),
        );
        if (
          !items.some(
            ({ account, enabled, deleted }) =>
              account === target && enabled !== false && !deleted,
          )
        )
          throw new BztError(
            truncated ? "ZENTAO_UNAVAILABLE" : "NOT_FOUND",
            "无法在当前禅道实例中确认该账号可用。",
          );
      },
      logSink,
      onCommitted: (target) => {
        peopleRevisions.set(
          instanceId,
          (peopleRevisions.get(instanceId) ?? 0) + 1,
        );
        for (const active of sessions.values()) {
          if (active.instanceId !== instanceId || active.account !== target)
            continue;
          active.previews.clear();
          try {
            active.userContext.snapshots.invalidate();
          } catch {
            // 快照层在清理失败时停用缓存。团队版本仍然拒绝旧结果与预览。
          }
        }
        previewScans.delete(instanceId + "\n" + target);
      },
    });
  }

  async function notificationAdminAction(
    sessionId: string,
    action: NotificationAdminAction,
    body: unknown,
  ) {
    if (action === "people/roles" || action === "people/roles/save")
      return peopleAdminAction(
        sessionId,
        action === "people/roles" ? "roles" : "roles/save",
        body,
      );
    const session = getActiveSession(sessionId, true, "portal");
    const service = notification?.admin;
    if (!service || !admins.includes(session.account))
      throw new BztError("PERMISSION_DENIED", "当前账号无权管理通知。");
    session.busy++;
    try {
      const { config: team } = await loadInstanceTeamConfig(session.instanceId);
      const scope = deadlineScope(session, team);
      const { instanceId } = scope;
      const reader = async () => (await collectorScope(instanceId)) ?? scope;
      const adminScanScope = (
        target: TaskDeadlineAdjustScope,
      ): TaskDeadlineAdjustScope => {
        if (target.settings) return target;
        const policy = effectivePolicy(instanceId);
        return {
          ...target,
          settings: {
            mode: "dry-run",
            runAt: policy.global.digestRunAt,
            workdaysOnly: policy.global.workdaysOnly,
            overdueMaxPerWorkday: 1,
            ...(configuredTaskSettings?.maxPagesPerExecution !== undefined
              ? {
                  maxPagesPerExecution:
                    configuredTaskSettings.maxPagesPerExecution,
                }
              : {}),
            maxConcurrency: configuredTaskSettings?.maxConcurrency ?? 1,
            roundBudgetMs: target.backgroundRead
              ? collectorRoundBudgetMs
              : (configuredTaskSettings?.roundBudgetMs ?? 60_000),
          },
        };
      };
      const launchStore =
        (action === "state" || action === "bugs") &&
        existsSync(join(config.dataDir, "bug-lifecycle.db"))
          ? openBugLifecycleStore(databaseOptions)
          : undefined;
      try {
        const launches = launchStore?.listLaunchBoundaries(instanceId) ?? [];
        return await service(
          {
            scope,
            collector: collectors.get(instanceId),
            managedAuthorization: collectors.has(instanceId),
            recentCollectorEvents: collectorEvents.get(instanceId) ?? [],
            recentGaps: [
              ...(recentGaps.task_deadline.get(instanceId) ?? []),
              ...(recentGaps.bug_lifecycle.get(instanceId) ?? []),
            ],
            launches,
            bug: bugSettings,
            bugPreLaunchExcluded: (scopeKey, bugId) =>
              launchStore?.get(scopeKey, bugId)?.preLaunchExcluded,
            reportDelivery: (() => {
              const cached = new Map<
                number,
                ReturnType<
                  NonNullable<typeof launchStore>["listReporterNotifications"]
                >
              >();
              return (productId, bugId) => {
                const rows =
                  cached.get(productId) ??
                  launchStore?.listReporterNotifications(
                    [
                      instanceId,
                      "product",
                      productId,
                      ...(bugSettings.mode === "dry-run" ? ["dry-run"] : []),
                    ].join(":"),
                  ) ??
                  [];
                cached.set(productId, rows);
                return rows.filter((row) => row.bugId === bugId);
              };
            })(),
            wecomChannelConfigured: channel.configured(),
            readWecomDirectory: channel.configured()
              ? () => channel.readVisibleDirectory(scope.signal)
              : undefined,
            workbenchUrl: notificationPreviewLink,
            readDirectory: async () => {
              const { directory, departments } =
                await loadNotificationDirectory(adminScanScope(await reader()));
              const names = new Map(
                flattenDepartments(departments).map(({ id, name }) => [
                  id,
                  name,
                ]),
              );
              return [...directory.values()].map(
                ({ account, realname, dept, deleted, enabled }) => ({
                  account,
                  realname,
                  deptId: dept,
                  deptName: names.get(dept ?? 0) ?? null,
                  deleted,
                  enabled: !deleted && enabled !== false,
                }),
              );
            },
            evidence: async (fresh) => {
              if (!fresh) return evidenceByInstance.get(instanceId);
              const result = await loadNotificationEvidence(
                adminScanScope(await reader()),
              ).catch(() => undefined);
              if (result && scope.isAuthorized())
                evidenceByInstance.set(instanceId, result);
              return result;
            },
            readTask: async (id) => {
              const boundary = {
                signal: scope.signal,
                isAuthorized: scope.isAuthorized,
              };
              const task = await getTaskDetail(scope.client, id, boundary);
              const detail = await resolveTaskDetailProduct(
                scope.client,
                task,
                boundary,
              );
              if (detail.project != null) return detail;
              const { items, truncated } = await listExecutions(
                scope.client,
                boundary,
              );
              const execution = items.find(
                (row) => row.id === detail.execution,
              );
              if (truncated || !execution) {
                throw new BztError(
                  "ZENTAO_UNAVAILABLE",
                  "无法核对任务所属项目。",
                );
              }
              return { ...detail, project: execution.project };
            },
            remediate: (id, recipientKey) =>
              notification.adjust.remediateDeadlineChangeNotifications(
                scope,
                id,
                recipientKey,
              ),
            resolveDeadlineReview: (input) =>
              notification.adjust.resolveDeadlineReview(scope, input),
            catalogReader: async () => adminScanScope(await reader()),
            simulate: async () => simulateNotificationRound(await reader()),
          },
          action,
          body,
        );
      } finally {
        launchStore?.close();
      }
    } finally {
      session.busy--;
      if (session.busy === 0 && session.revoked)
        releaseUserContext(session.userContext);
    }
  }

  function buildIdentity(session: ServerSession, teamConfig: TeamConfig) {
    const roles = effectiveRoleGrants(teamConfig, session.account).map(
      ({ role: id, label, actions, productIds }) => ({
        id,
        label,
        actions: productIds
          ? actions.filter((action) => productBoundPortalTools.has(action))
          : actions,
        products: productIds ?? "native",
      }),
    );
    const granted = new Set<string>(roles.map(({ id }) => id));
    for (const [opId, grant] of session.previews) {
      if (!granted.has(grant.role)) session.previews.delete(opId);
    }
    const wb = createServerWorkbench({
      client: session.client,
      viewer: session.viewer,
      config: teamConfig,
      stateDir: config.dataDir,
      clock,
      baseUrl: session.baseUrl,
      store: session.userContext.store,
      env: { ...baseEnv, ZENTAO_BASE_URL: session.baseUrl },
      logSink,
      writeCoordinator,
    });
    const teams = wb.portalTeams();
    return {
      instanceId: session.instanceId,
      account: session.account,
      displayName: session.displayName,
      csrfToken: session.csrfToken,
      serverMode: true,
      ...(peopleAdmins.includes(session.account) ? { peopleAdmin: true } : {}),
      readOnly: config.readOnly,
      // 原有写后企微群提醒和 CR-015 应用消息的授权、接收渠道各自独立。
      ...(baseEnv.BZT_WECOM_WEBHOOK?.trim() && !config.readOnly
        ? { writeNotificationEvents: teamConfig.notify.events }
        : {}),
      ...(config.notify.enabled ? { notificationPreview: true } : {}),
      ...(admins.includes(session.account) ? { notificationAdmin: true } : {}),
      ...(deadlineAllowed(session.instanceId, session.account)
        ? { taskDeadlineAdjust: true }
        : {}),
      dataMonth: formatLocalDate(clock(), teamConfig.timezone).slice(0, 7),
      roles,
      ...(roles.some((role) => role.actions.includes("get_plan_progress"))
        ? { releaseCalendar: wb.releaseCalendar }
        : {}),
      ...(roles.some(
        (role) => role.id === "DM" && role.products === "native",
      ) && teams.designMaintainers
        ? { designMaintainers: teams.designMaintainers }
        : {}),
      ...(roles.some(
        (role) =>
          role.products === "native" &&
          ["DM", "PM", "PJ", "RM"].includes(role.id),
      )
        ? { developmentTeams: teams.developmentTeams }
        : {}),
      ...(roles.some((role) => role.actions.includes("create_story"))
        ? { intakeCatalog: wb.intakeCatalog() }
        : {}),
    };
  }

  async function projectLinks(session: ServerSession, value: unknown) {
    session.linkProjector ??= (async () => {
      const key = "portal-link-route-v1";
      try {
        const saved = session.userContext.store.cache.get(key);
        if (saved) {
          const info = instanceWebRouteDto.parse(JSON.parse(saved));
          return portalLinkProjector(
            session.baseUrl,
            info.requestType,
            info.moduleVar,
            info.methodVar,
          );
        }
      } catch {
        // 路由缓存损坏时回退。
      }
      try {
        const info = await getInstanceWebRoute(session.client);
        try {
          session.userContext.store.cache.set(
            key,
            JSON.stringify(info),
            7 * 24 * 60 * 60_000,
          );
        } catch {
          // 缓存失败不影响业务响应。
        }
        return portalLinkProjector(
          session.baseUrl,
          info.requestType,
          info.moduleVar,
          info.methodVar,
        );
      } catch {
        session.linkProjector = undefined;
        return portalLinkProjector(session.baseUrl);
      }
    })();
    return (await session.linkProjector)(value);
  }

  return {
    startup() {
      return {
        mode: "server" as const,
        readOnly: config.readOnly,
        instances: Object.entries(config.instances)
          .filter(([, instance]) => instance.enabled !== false)
          .map(([id, instance]) => ({ id, name: instance.name })),
      };
    },

    async login(
      input: {
        readonly instanceId: string;
        readonly account: string;
        readonly password: string;
        readonly previousSessionId?: string;
      },
      agent?: { readonly baseUrl: string },
    ) {
      const started = clock();
      const channel = agent ? "agent" : "portal";
      const sessionTraceId = `st_${randomBytes(16).toString("base64url")}`;
      const instanceId = input.instanceId;
      const account = input.account.trim();
      const auditInstanceId = Object.hasOwn(config.instances, instanceId)
        ? instanceId
        : "[unregistered]";
      let verifiedAccount: string | undefined;
      let failureCode: ErrorCode | undefined;
      let statusCode = 200;
      try {
        if (closed) throw new BztError("ZENTAO_UNAVAILABLE", "服务正在关闭。");
        if (isWecomOnlyPrincipalKey(account))
          throw new BztError("AUTH_FAILED", "请使用有效的禅道账号登录。");
        pruneExpiredSessions();
        if (input.previousSessionId) {
          const previous = sessions.get(input.previousSessionId);
          if (previous?.channel === channel) revokeSession(previous, "relogin");
        }
        const instance = config.instances[input.instanceId];
        if (!instance || instance.enabled === false)
          throw new BztError(
            "PERMISSION_DENIED",
            "所选禅道实例未登记或已停用。",
          );
        if (
          agent &&
          (!config.centralAgent ||
            normalizeZentaoBaseUrl(agent.baseUrl)?.href !== instance.baseUrl)
        )
          throw new BztError(
            "PERMISSION_DENIED",
            "集中接入未启用或凭据实例不匹配。",
          );

        const instanceHash = instanceHashOf(instance.baseUrl);
        const exchange = () =>
          exchangeZentaoSessionToken({
            baseUrl: instance.baseUrl,
            account,
            password: input.password,
            clock,
            env: baseEnv,
            logSink,
            readPool,
            instanceHash,
          });
        const { token } = await exchange();
        // ADR-27（提议）：登录时额外换取读取池 Token；任何一次失败只缩小池，不影响登录。
        const poolSize = Math.min(
          config.http.tokensPerSession,
          config.http.perUserConcurrency,
          config.http.perInstanceConcurrency,
        );
        const extraTokens =
          poolSize > 1
            ? await Promise.allSettled(
                Array.from({ length: poolSize - 1 }, () => exchange()),
              )
            : [];
        const tokens = [
          ...new Set(
            [
              token,
              ...extraTokens.flatMap((result) =>
                result.status === "fulfilled" ? [result.value.token] : [],
              ),
            ].filter((value) => typeof value === "string" && value),
          ),
        ];

        const team = await loadInstanceTeamConfig(input.instanceId);
        const bound: { session?: ServerSession } = {};
        const connect = (token: string, tokens?: readonly string[]) =>
          createZentaoReadClient({
            baseUrl: instance.baseUrl,
            account,
            token,
            ...(tokens && { tokens }),
            clock,
            timezone: team.config.timezone,
            env: baseEnv,
            logSink,
            readPool,
            instanceHash,
            sessionTraceId,
            onAuthFailed: () => {
              if (bound.session) {
                bound.session.userContext.snapshots.invalidate();
                revokeSession(bound.session, "auth_rejected");
              }
            },
            isRevoked: () => bound.session?.revoked === true,
          });
        // 同一路径在读取池中固定走同一通道。建池前逐一验证，避免只核对到一个令牌。
        const primary = connect(token);
        const viewer = await getCurrentUser(primary);
        if (viewer.account !== account) {
          revokeZentaoReadClient(primary);
          throw new BztError("AUTH_FAILED", "登录账号与禅道返回的身份不一致。");
        }
        let client = primary;
        if (tokens.length > 1) {
          revokeZentaoReadClient(primary);
          await Promise.all(
            tokens.slice(1).map(async (extra) => {
              const candidate = connect(extra);
              try {
                const identity = await getCurrentUser(candidate);
                if (identity.account !== account || identity.id !== viewer.id)
                  throw new BztError(
                    "AUTH_FAILED",
                    "登录账号与禅道返回的身份不一致。",
                  );
              } finally {
                revokeZentaoReadClient(candidate);
              }
            }),
          );
          client = connect(token, tokens);
        }
        verifiedAccount = viewer.account;
        team.assertUnchanged();

        const userKey = userKeyOf(instanceHash, account);
        const userSessions = [...sessions.values()]
          .filter(
            (entry) =>
              !entry.revoked &&
              userKeyOf(entry.instanceHash, entry.account) === userKey,
          )
          .sort(
            (left, right) =>
              Number(left.channel === "portal") -
                Number(right.channel === "portal") ||
              left.lastUsedAt - right.lastUsedAt,
          );
        while (userSessions.length >= config.session.maxSessionsPerUser) {
          const oldest = userSessions.shift();
          if (channel === "agent" && oldest?.channel === "portal")
            throw new BztError(
              "ZENTAO_UNAVAILABLE",
              "当前账号的在线会话数已达上限。",
            );
          if (oldest) revokeSession(oldest, "session_limit");
        }
        if (sessions.size >= config.session.maxSessions)
          throw new BztError("ZENTAO_UNAVAILABLE", "当前在线会话数已达上限。");

        const userContext = acquireUserContext(
          instance.baseUrl,
          instanceHash,
          account,
        );
        const sessionId = randomBytes(32).toString("hex");
        const csrfToken = randomBytes(32).toString("hex");
        const now = clock();
        const session: ServerSession = {
          sessionId,
          channel,
          sessionTraceId,
          csrfToken,
          instanceId,
          instanceHash,
          baseUrl: instance.baseUrl,
          account,
          displayName: viewer.realname || account,
          viewer,
          client,
          userContext,
          createdAt: now,
          lastUsedAt: now,
          revoked: false,
          busy: 0,
          previews: new Map(),
          deadlineLifetime: new AbortController(),
        };
        bound.session = session;
        sessions.set(sessionId, session);
        return {
          sessionId,
          identity: buildIdentity(session, team.config),
        };
      } catch (error) {
        const projected = projectServerError(error, baseEnv);
        failureCode = projected.body.code;
        statusCode = projected.statusCode;
        throw error;
      } finally {
        emitServerEvent({
          event: "login",
          sessionTraceId,
          instanceId: auditInstanceId,
          account: verifiedAccount ?? auditUnverifiedAccount(account),
          outcome: failureCode === undefined ? "ok" : "failed",
          statusCode,
          ...(failureCode === undefined ? {} : { code: failureCode }),
          durationMs: Math.max(0, clock() - started),
        });
      }
    },

    assertSessionChannel(sessionId: string, channel: ServerSession["channel"]) {
      getActiveSession(sessionId, false, channel);
    },

    verifyCsrf(sessionId: string, provided: string | undefined): void {
      const session = getActiveSession(sessionId, false);
      if (!provided || !safeEqual(session.csrfToken, provided))
        throw new BztError("PERMISSION_DENIED", "CSRF 校验失败。");
    },

    getDeadlineCandidates(sessionId: string) {
      return withDeadlineSession(sessionId, (scope, service) =>
        service.candidates(scope),
      );
    },

    submitDeadlineAdjust(sessionId: string, input: TaskDeadlineAdjustInput) {
      return withDeadlineSession(sessionId, (scope, service) =>
        service.change(scope, input),
      );
    },

    listDeadlineNotificationRemediation(sessionId: string) {
      return withDeadlineSession(
        sessionId,
        async (scope, service) =>
          service.listDeadlineNotificationsForRemediation(scope),
        true,
      );
    },

    remediateDeadlineChangeNotifications(sessionId: string, requestId: string) {
      return withDeadlineSession(
        sessionId,
        (scope, service) =>
          service.remediateDeadlineChangeNotifications(scope, requestId),
        true,
      );
    },

    runTaskDeadlineScheduler(): Promise<void> {
      scheduling ??= scheduleDeadlineRound().finally(() => {
        scheduling = undefined;
      });
      return scheduling;
    },

    runBugLifecycleScheduler(): Promise<BugLifecycleScanResult[]> {
      bugScheduling ??= scheduleBugRound().finally(() => {
        bugScheduling = undefined;
      });
      return bugScheduling;
    },

    async scheduleBackgroundNotificationRound() {
      scheduling ??= scheduleDeadlineRound().finally(() => {
        scheduling = undefined;
      });
      await scheduling;
      bugScheduling ??= scheduleBugRound().finally(() => {
        bugScheduling = undefined;
      });
      return bugScheduling;
    },

    notificationAdminAction,
    peopleAdminAction,

    async resolveEffectiveAuthorization(
      sessionId: string,
      request: AuthorizationRequest,
    ) {
      const session = getActiveSession(sessionId, true, "portal");
      return authorizationFor(
        session,
        await loadInstanceTeamConfig(session.instanceId),
        request,
      );
    },

    async getNotificationPreview(sessionId: string) {
      const session = getActiveSession(sessionId, false, "portal");
      if (!config.notify.enabled)
        throw new BztError("PERMISSION_DENIED", "管理员尚未启用通知预览。");
      const cacheKey = session.instanceId + "\n" + session.account;
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        const scope = deadlineScope(session, team.config);
        if (!scope.isAuthorized())
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        const admin = admins.includes(session.account);
        const initialGrant = stores?.grants.get(
          session.instanceId,
          session.account,
        );
        const previewAuthorization = (grant: typeof initialGrant) =>
          JSON.stringify([
            grant,
            pilotScope(session.instanceId),
            requiresRecipientGrant(session.instanceId),
          ]);
        const grantVersion = previewAuthorization(initialGrant);
        const version = `${team.version}\n${hashText(grantVersion ?? "")}`;
        const now = clock();
        for (const [key, entry] of previewScans)
          if (now - entry.at > 30_000) previewScans.delete(key);
        const cached = previewScans.get(cacheKey);
        // 个人预览只关心本人任务：用“指派给我”的清单代替逐执行扫描；
        // 复用 30 秒内的清单时逐条回读本人任务，转派或完成后不再保留。
        const previewScope = cached
          ? cached.version === version && now - cached.at <= 30_000
            ? {
                ...scope,
                inventory: cached.inventory,
                revalidateInventory: true,
              }
            : { ...scope, inventorySource: "assigned" as const }
          : { ...scope, inventorySource: "assigned" as const };
        const { personalPolicy, ...preview } = await buildNotificationPreview(
          withTaskCardLinks(previewScope),
          {
            admin,
            pilotAccount: pilotAllowsAccount(
              session.instanceId,
              session.account,
            ),
            taskDiscoveryAllowed: taskDiscoveryAllowed(
              session.instanceId,
              session.account,
            ),
            grant: initialGrant,
            collectorState:
              collectors.get(session.instanceId)?.status().state ??
              (isManaged(session.instanceId) ? "unavailable" : undefined),
            bug: bugSettings,
            identities,
            adjustEnabled: deadlineAllowed(session.instanceId, session.account),
            canAdjust: (task) => canOpenDeadline(scope, task),
            workbenchUrl: notificationPreviewLink,
            managerScopes: managerRules(session.instanceId),
            onScan: (scan) =>
              previewScans.set(cacheKey, {
                at: clock(),
                version,
                inventory: scan,
              }),
          },
        );
        if (!scope.isAuthorized())
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        team.assertUnchanged();
        const grant = stores?.grants.get(session.instanceId, session.account);
        if (previewAuthorization(grant) !== grantVersion)
          throw new BztError(
            "PERMISSION_DENIED",
            "接收授权已更新，请刷新预览。",
          );
        return {
          ...preview,
          effectivePolicy: {
            enabled: scope.notificationPolicy?.enabled ?? false,
            conflicted: personalPolicy?.conflicted ?? false,
            conflictRuleIds: personalPolicy?.conflictRuleIds ?? [],
            conflictReasons: personalPolicy?.conflictReasons ?? [],
            conflictValues: personalPolicy?.conflictValues ?? [],
            digestRunAt: personalPolicy?.schedule?.digestRunAt ?? null,
            dueSoonWorkdays: personalPolicy?.dueSoonWorkdays ?? null,
            workdaysOnly: personalPolicy?.schedule?.workdaysOnly ?? null,
            quietHours: personalPolicy?.schedule?.quietHours ?? null,
            quietHoursPolicy:
              personalPolicy?.schedule?.quietHoursPolicy ?? null,
            emptyDigestBehavior:
              personalPolicy?.schedule?.emptyDigestBehavior ?? null,
            keyEvents: personalPolicy?.keyEvents ?? null,
            grantStatus: grant?.mappingStatus ?? "missing",
            scenarioGrants: {
              taskNotifyAuthorized: grant?.taskNotifyAuthorized ?? false,
              bugNotifyAuthorized: grant?.bugNotifyAuthorized ?? false,
              bugMinimalDisclosureApproved:
                grant?.bugMinimalDisclosureApproved ?? false,
              managerNotifyAuthorized: grant?.managerNotifyAuthorized ?? false,
              taskDeadlineAdjustAuthorized:
                grant?.taskDeadlineAdjustAuthorized ?? false,
            },
          },
          personalSummary: {
            ownDeadlineChanges:
              notification?.hub.listDeadlineChangesForOperator(
                session.instanceId,
                session.account,
                30,
              ) ?? [],
            personalOutboxCounts:
              notification?.hub.summary(session.instanceId, session.account) ??
              {},
          },
          ...(admin
            ? {
                collector: collectors.get(session.instanceId)?.status() ?? {
                  state: "unconfigured",
                },
                taskPolicy: {
                  enabled: scope.notificationPolicy?.enabled ?? false,
                  digestRunAt: scope.notificationPolicy?.global.digestRunAt,
                },
                recentOutbox:
                  notification?.hub.summary(session.instanceId) ?? {},
              }
            : {}),
        };
      } catch (error) {
        if (
          error instanceof BztError &&
          (error.code === "AUTH_FAILED" || error.code === "PERMISSION_DENIED")
        )
          previewScans.delete(cacheKey);
        throw error;
      } finally {
        session.busy -= 1;
        if (session.busy === 0 && session.revoked)
          releaseUserContext(session.userContext);
      }
    },

    async readIdentity(sessionId: string) {
      const session = getActiveSession(sessionId, true, "portal");
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        getActiveSession(sessionId, false);
        team.assertUnchanged();
        return buildIdentity(session, team.config);
      } finally {
        session.busy -= 1;
        if (session.busy === 0 && session.revoked) {
          releaseUserContext(session.userContext);
        }
      }
    },

    async invokeTool(
      sessionId: string,
      request: {
        readonly role?: string;
        readonly tool: string;
        readonly input: unknown;
        readonly readMode?: PortalReadMode;
        readonly month?: string;
      },
      channel: ServerSession["channel"] = "portal",
    ) {
      const session = getActiveSession(sessionId, true, channel);
      const started = clock();
      let failureCode: ErrorCode | undefined;
      let statusCode = 200;
      let auditRole = "[unknown]";
      const auditTool = Object.hasOwn(allTools, request.tool)
        ? request.tool
        : "[unknown]";
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        const roles = portalRoles(team.config.roles, session.account);
        const agent = channel === "agent";
        if (
          agent &&
          (!config.centralAgent || !centralReadTools.has(request.tool))
        )
          throw new BztError("PERMISSION_DENIED", "当前集中入口未开放该工具。");
        const granted = new Set<string>(roles.map(({ id }) => id));
        for (const [opId, grant] of session.previews) {
          if (!granted.has(grant.role)) session.previews.delete(opId);
        }
        const roleId = agent
          ? agentRole(team.config, session.account, request.tool, request.input)
          : request.role;
        const page = roles.find((entry) => entry.id === roleId);
        if (!page)
          throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
        auditRole = page.id;
        if (config.readOnly && writeTools.has(request.tool))
          throw new BztError("PERMISSION_DENIED", "当前服务处于只读模式。");

        let scopedStories: ScopedStoryTargets | undefined;
        const storyAccess = {
          client: session.client,
          boundary: sessionReadScope(session),
        };
        const assertBeforeDispatch = () => {
          getActiveSession(sessionId, false);
          team.assertUnchanged();
        };
        const assertViewer = (current: ServerSession["viewer"]) => {
          if (
            current.account !== session.account ||
            current.id !== session.viewer.id
          ) {
            session.userContext.snapshots.invalidate();
            revokeSession(session, "auth_rejected");
            throw new BztError("AUTH_FAILED", "当前禅道身份与会话不一致。");
          }
        };
        const wb = createServerWorkbench({
          client: session.client,
          viewer: session.viewer,
          assertViewer,
          config: team.config,
          reloadConfig: async () =>
            (await loadInstanceTeamConfig(session.instanceId)).config,
          stateDir: config.dataDir,
          clock,
          baseUrl: session.baseUrl,
          store: session.userContext.store,
          env: { ...baseEnv, ZENTAO_BASE_URL: session.baseUrl },
          logSink,
          writeCoordinator,
          assertBeforeDispatch,
          assertAuthorizedPlan: (plan) => {
            if (!scopedStories) return;
            assertScopedAssignmentPlan(plan, scopedStories);
            assertBeforeDispatch();
          },
          assertAuthorizedStep: async (step) => {
            if (!scopedStories) return;
            await assertScopedAssignmentStep(storyAccess, step, scopedStories);
            assertBeforeDispatch();
          },
        });

        // 集中端独立处理 get_operation 与 confirm_operation（F-07 / SRV-OP-01）：
        // 未执行预览绑定发起会话、角色与配置版本；已派发回执对原主体且具备对应工具权限的角色跨重启可读。
        if (request.tool === "get_operation") {
          const parsed = allTools.get_operation.input.safeParse(request.input);
          if (!parsed.success || !parsed.data.opId)
            throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
          const opId = parsed.data.opId;
          let storedGrant: z.output<typeof storedOpGrantSchema> | undefined;
          try {
            const rawGrant = session.userContext.store.cache.get(
              opGrantPrefix + opId,
              0,
            );
            const parsedGrant = rawGrant
              ? storedOpGrantSchema.safeParse(JSON.parse(rawGrant))
              : undefined;
            if (
              parsedGrant !== undefined &&
              parsedGrant.success &&
              parsedGrant.data.instanceId === session.instanceId &&
              parsedGrant.data.role === page.id
            )
              storedGrant = parsedGrant.data;
          } catch {
            storedGrant = undefined;
          }
          if (!storedGrant)
            throw new BztError("PERMISSION_DENIED", "无权查看该操作回执。");
          const hasPreview = session.previews.get(opId)?.role === page.id;
          let operation = storedGrant.operation;
          if (!hasPreview) {
            let ownedDispatched = false;
            try {
              const record = session.userContext.store.operations.get(opId);
              const meta = storedInstanceSchema.safeParse(
                JSON.parse(record.planJson),
              );
              const roleAllowsKind = page.actions.some(
                (action) => action === record.kind,
              );
              operation ??= record.kind;
              ownedDispatched =
                record.actor === session.account &&
                meta.success &&
                meta.data.instanceHash === session.instanceHash &&
                record.executedAt !== null &&
                roleAllowsKind;
            } catch {
              ownedDispatched = false;
            }
            if (!ownedDispatched)
              throw new BztError("PERMISSION_DENIED", "无权查看该操作回执。");
          }
          if (!operation)
            throw new BztError("PERMISSION_DENIED", "无权查看该操作回执。");
          const authorization = authorizationFor(session, team, {
            role: page.id,
            operation,
            selection: storedGrant.selection ?? { kind: "workspace" },
          });
          const receipt = allTools.get_operation.output.parse(
            wb.getOperation(parsed.data),
          );
          const projected = await projectLinks(session, receipt);
          authorization.assertCurrent();
          return projected;
        }

        if (request.tool === "confirm_operation") {
          const parsed = allTools.confirm_operation.input.safeParse(
            request.input,
          );
          if (!parsed.success)
            throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
          const grant = session.previews.get(parsed.data.opId);
          if (
            !grant ||
            grant.role !== page.id ||
            grant.configVersion !== team.version
          ) {
            if (grant) session.previews.delete(parsed.data.opId);
            throw new BztError("PERMISSION_DENIED", "无权确认该操作计划。");
          }
          if (parsed.data.previewAck !== true)
            throw new BztError("PREVIEW_REQUIRED", "请先确认已阅读预览。");
          const authorization = authorizationFor(session, team, {
            role: page.id,
            operation: grant.operation,
            selection: grant.selection,
          });
          scopedStories = grant.storyTargets;
          if (
            authorization.scope.kind === "products" &&
            grant.operation === "assign_story"
          ) {
            if (!scopedStories)
              throw new BztError(
                "PERMISSION_DENIED",
                "指派预览缺少已核验的需求范围。",
              );
            for (const [id, product] of scopedStories)
              await assertCurrentStoryProduct(storyAccess, id, product);
            authorization.assertCurrent();
          }
          const result = allTools.confirm_operation.output.parse(
            await withZentaoWriteAuthorization(
              () => {
                // 受限指派在实际 Token 槽位同步复核团队文件，其余写入沿用内存版本检查。
                if (
                  closed ||
                  session.revoked ||
                  sessionExpiryReason(session, clock())
                )
                  throw new BztError("AUTH_FAILED", "本次会话已结束。");
                if (scopedStories) team.assertUnchanged();
                else team.assertRevision();
              },
              () => wb.confirmOperation(parsed.data),
              scopedStories,
            ),
          );
          session.previews.delete(parsed.data.opId);
          const receiptStatus = z
            .object({ status: z.string() })
            .parse(result).status;
          if (["confirmed", "partial", "unknown"].includes(receiptStatus))
            session.userContext.snapshots.invalidate();
          const projected = await projectLinks(session, result);
          authorization.assertCurrent();
          if (receiptStatus === "failed") {
            // 明确的失败回执不是工具调用成功；HTTP 仍返回 200 与原始回执。
            failureCode = "ZENTAO_BUSINESS_ERROR";
          }
          return projected;
        }

        const { selection, storyTargets } = await selectPortalAuthorizationData(
          team.config,
          {
            account: session.account,
            ...storyAccess,
          },
          page.id,
          request.tool,
          request.input,
        );
        scopedStories = storyTargets;
        const authorization = authorizationFor(session, team, {
          role: page.id,
          operation: request.tool,
          selection,
        });
        if (
          agent &&
          request.tool === "get_my_work" &&
          allTools.get_my_work.input.safeParse(request.input).data?.groups
            ?.length === 0
        )
          throw new BztError("INVALID_INPUT", "请选择要查询的分组。");
        // 不允许上游在同一 Token 下切换账号后复用应用内职责。
        if (
          centralReadTools.has(request.tool) &&
          request.tool !== "get_my_work" &&
          request.readMode !== "cached"
        ) {
          const current = await withFreshReads(() =>
            getCurrentUser(session.client),
          );
          assertViewer(current);
          authorization.assertCurrent();
        }
        const verifyReport = (value: unknown) => {
          authorization.assertCurrent();
          if (request.tool === "get_my_work" && reportExists(value)) {
            const work = allTools.get_my_work.output.parse(value);
            if (work.scope.filters.account !== session.account) {
              session.userContext.snapshots.invalidate();
              revokeSession(session, "auth_rejected");
              throw new BztError("AUTH_FAILED", "当前禅道身份与会话不一致。");
            }
            if (agent && (work.completeness !== "complete" || work.truncated))
              throw new BztError(
                "ZENTAO_UNAVAILABLE",
                "无法完整核实本人工作，请稍后重试。",
              );
          }
          if (
            request.tool === "query_stories" &&
            authorization.scope.kind === "products" &&
            reportExists(value)
          )
            assertPortalQueryProducts(value, authorization.scope.productIds);
          return value;
        };
        const sessionPreviews = new Map<string, PortalRole>();
        for (const [opId, grant] of session.previews) {
          sessionPreviews.set(opId, grant.role);
        }
        const action = runPortalAction(
          (tool, raw, role, _fresh, month) =>
            // Gate A 边界 1（授权优先于缓存）：Server 模式在快照未命中或直读详情时
            // 始终经 freshTracking 向上游实时验证，避免读回 store.cache 中陈旧对象。
            dispatchPortalTool(wb, tool, raw, role, true, month),
          session.account,
          () => Promise.resolve(roles),
          sessionPreviews,
          {
            read: (role, tool, input, mode, fetchReport) =>
              session.userContext.snapshots.read(
                role,
                tool,
                input,
                mode,
                async () => verifyReport(await fetchReport()),
                team.version,
              ),
            invalidate: () => session.userContext.snapshots.invalidate(),
          },
        );
        const currentMonth = formatLocalDate(
          clock(),
          team.config.timezone,
        ).slice(0, 7);
        const aclStamp = session.userContext.snapshots.aclVersion();
        // 写操作（含确认写入）不做请求级读取缓存：beforeSend 复核与写后回读必须实时。
        const runAction = () =>
          action(
            page.id,
            request.tool,
            request.input,
            request.readMode ?? "default",
            agent ? undefined : (request.month ?? currentMonth),
          );
        const value = portalWriteTools.has(request.tool)
          ? await withFreshReads(runAction)
          : await withReadCache(runAction);
        if (session.revoked) {
          session.userContext.snapshots.invalidate();
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        }
        verifyReport(value);
        const prepared = previewIdSchema.safeParse(value);
        if (prepared.success) {
          session.userContext.store.cache.setPermanent(
            opGrantPrefix + prepared.data.opId,
            JSON.stringify({
              instanceId: session.instanceId,
              role: page.id,
              operation: request.tool,
              selection,
            }),
          );
          session.previews.set(prepared.data.opId, {
            role: page.id,
            configVersion: team.version,
            operation: request.tool,
            selection,
            ...(storyTargets ? { storyTargets } : {}),
          });
        }
        const projected =
          request.readMode === "cached" && !reportExists(value)
            ? value
            : await projectLinks(session, value);
        if (session.revoked) {
          session.userContext.snapshots.invalidate();
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        }
        if (session.userContext.snapshots.aclVersion() !== aclStamp) {
          throw new BztError(
            "PERMISSION_DENIED",
            "上游权限已变更，请重新读取。",
          );
        }
        authorization.assertCurrent();
        return projected;
      } catch (error) {
        const finalError = session.revoked
          ? new BztError("AUTH_FAILED", "本次会话已结束。")
          : error;
        const projected = projectServerError(finalError, baseEnv, true);
        failureCode = projected.body.code;
        statusCode = projected.statusCode;
        throw finalError;
      } finally {
        emitServerEvent({
          event: "tool_call",
          sessionTraceId: session.sessionTraceId,
          instanceId: session.instanceId,
          account: session.account,
          role: auditRole,
          tool: auditTool,
          outcome: failureCode === undefined ? "ok" : "failed",
          statusCode,
          ...(failureCode === undefined ? {} : { code: failureCode }),
          durationMs: Math.max(0, clock() - started),
        });
        session.busy -= 1;
        if (session.busy === 0 && session.revoked) {
          releaseUserContext(session.userContext);
        }
      }
    },

    async checkUpdates(
      sessionId: string,
      request: {
        readonly role: string;
        readonly acknowledge?: string;
        readonly section?: string;
      },
    ) {
      // 后台更新探测不续期空闲超时（SRV-LIFE-01）。
      const session = getActiveSession(sessionId, false, "portal");
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        const authorization = authorizationFor(session, team, {
          role: request.role,
          operation: "get_my_work",
          selection: { kind: "self" },
        });
        const result = await session.userContext.snapshots.check(
          request.role,
          request.acknowledge,
          request.section,
          () => sampleMyActivity(session.client),
        );
        authorization.assertCurrent();
        return result;
      } finally {
        session.busy -= 1;
        if (session.busy === 0 && session.revoked) {
          releaseUserContext(session.userContext);
        }
      }
    },

    logout(sessionId: string): void {
      const session = getActiveSession(sessionId, false);
      revokeSession(session, "logout");
    },

    projectError(error: unknown, toolCall = false) {
      return projectServerError(error, baseEnv, toolCall);
    },

    pruneExpiredSessions,

    close(): void {
      if (closed) return;
      closed = true;
      for (const session of [...sessions.values()]) {
        revokeSession(session, "shutdown");
      }
      for (const context of [...userContexts.values()]) {
        userContexts.delete(context.key);
        context.store.close();
      }
      activeBugNotifier?.close();
      for (const collector of collectors.values()) collector.revoke();
      notification?.hub.close();
      notification?.control.close();
      stores?.grants.close();
      stores?.settings.close();
      try {
        lockDb.close();
      } catch {
        // 关闭锁句柄失败不中断退出。
      }
    },
  };
}
