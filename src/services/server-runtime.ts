import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  createZentaoReadClient,
  exchangeZentaoSessionToken,
  revokeZentaoReadClient,
  type ZentaoReadClient,
} from "../api/client.ts";
import { sampleMyActivity } from "../api/my.ts";
import { createWecomApplicationChannel } from "../api/wecom-application.ts";
import { getCurrentUser, getInstanceWebRoute } from "../api/org.ts";
import { allTools } from "../contracts/tools/index.ts";
import { formatLocalDate } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import {
  loadFileConfig,
  type ConfigEnv,
  type TeamConfig,
} from "../core/config.ts";
import { instanceWebRouteDto } from "../core/dto/org.ts";
import { BztError, type ErrorCode } from "../core/errors.ts";
import { createPartitionedReadPool } from "../core/http-policy.ts";
import { writeServerEvent, type ServerEvent } from "../core/logger.ts";
import { loadServerConfig, type ServerConfig } from "../core/server-config.ts";
import { taskNotificationControl } from "../core/store/task-notification-control.ts";
import type { TaskDeadlineAdjustInput } from "../core/task-deadline.ts";
import { createWecomIdentityResolver } from "../core/wecom-identity.ts";
import { validateTaskPolicyConfig } from "../domain/task-notify-policy.ts";
import {
  createBugLifecycleNotifier,
  type BugLifecycleNotifier,
  type BugLifecycleScanResult,
} from "./bug-lifecycle-notify.ts";
import { createNotificationHub } from "./notification-hub.ts";
import { buildNotificationPreview } from "./notification-preview.ts";
import {
  createTaskDeadlineAdjustService,
  type TaskDeadlineAdjustScope,
} from "./task-deadline-adjust.ts";
import {
  runTaskDeadlineNotifications,
  revalidateTaskRisk,
  revalidatePolicyTaskNotification,
  taskPolicyScenarios,
  taskRiskScenarios,
  type TaskDeadlineScope,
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
  runPortalAction,
  type PortalRole,
} from "./portal.ts";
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
    perUserLimit: config.http.perUserConcurrency,
    authReserve: config.http.authReserve,
  });
  const writeCoordinator = createTargetWriteCoordinator();
  const idleTimeoutMs = config.session.idleTimeoutMinutes * 60_000;
  const absoluteTimeoutMs = config.session.absoluteTimeoutMinutes * 60_000;
  const reportTtlMs = config.cache.reportTtlSeconds * 1000;

  const sessions = new Map<string, ServerSession>();
  const userContexts = new Map<string, UserContext>();
  let closed = false;
  let scheduling: Promise<void> | undefined;
  let bugScheduling: Promise<BugLifecycleScanResult[]> | undefined;
  let activeBugNotifier: BugLifecycleNotifier | undefined;
  const setting = config.notify.taskDeadlineNotify;
  const taskPolicy = config.taskNotifyPolicy;
  if (
    taskPolicy.enabled &&
    validateTaskPolicyConfig(taskPolicy.global, taskPolicy.scopedOverrides)
      .length
  )
    throw new BztError(
      "INVALID_INPUT",
      "任务通知策略范围重叠且配置冲突，请修正后启用。",
    );
  const taskRiskSettings =
    config.notify.enabled && setting && setting.mode !== "off"
      ? setting
      : undefined;
  const mode = taskRiskSettings?.mode ?? "off";
  const bugSettings = config.notify.bugLifecycleNotify;
  const bugMode = config.notify.enabled ? bugSettings.mode : "off";
  const channel = createWecomApplicationChannel({
    env: baseEnv,
    clock,
    config: config.notify.wecomApp,
  });
  const identities = createWecomIdentityResolver(
    config.notify.identities ?? [],
  );
  const lockDb = acquireDataDirLock(config.dataDir);
  const notification = (() => {
    if (
      !taskRiskSettings &&
      !config.taskDeadlineAdjust.enabled &&
      bugMode === "off" &&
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
      });
      const control = taskNotificationControl(config.dataDir, clock);
      try {
        control.cancelIncompatible(
          mode,
          config.taskDeadlineAdjust.enabled ? mode : "off",
          taskPolicy.enabled,
          bugMode,
        );
        control.reconcile();
        return {
          hub,
          control,
          adjust: createTaskDeadlineAdjustService({
            hub,
            channel,
            identities,
            mode,
            coordinator: writeCoordinator,
            cancelObsolete: control.cancelObsolete,
            capabilityGuard: options.deadlineCapabilityGuard,
            managerScope,
            adminAccounts: config.adminAccounts,
            managerScopes: config.managerScopes,
            departmentForAccount: (instanceId, account) =>
              onlineSession(instanceId, account)?.viewer.dept,
            authorizedManagers: config.taskDeadlineAdjust.authorizedManagers,
          }),
        };
      } catch (error) {
        control.close();
        throw error;
      }
    } catch (error) {
      hub?.close();
      lockDb.close();
      throw error;
    }
  })();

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
  ): ServerSession {
    if (!sessionId) throw new BztError("AUTH_FAILED", "请先登录。");
    const session = sessions.get(sessionId);
    if (!session || session.revoked)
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

  async function loadInstanceTeamConfig(
    instanceId: string,
  ): Promise<{ config: TeamConfig; version: string }> {
    const instance = config.instances[instanceId];
    if (!instance || instance.enabled === false)
      throw new BztError("PERMISSION_DENIED", "所选禅道实例不可用。");
    // 集中模式不读取宿主机个人 config.json，仅按实例不可变快照加载。
    const loaded = await loadFileConfig({
      env: { BZT_CONFIG: instance.teamConfigPath },
      optionalTeamConfig: false,
      includeTeamDocument: true,
    });
    const version = hashText(loaded.teamDocument?.contents ?? "");
    return { config: loaded.config, version };
  }

  function deadlineAllowed(instanceId: string, account: string): boolean {
    const policy = config.taskDeadlineAdjust;
    return (
      policy.enabled &&
      (policy.allowedInstances?.includes(instanceId) ?? true) &&
      (policy.allowedAccounts?.includes(account) ?? true)
    );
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
    const session = [...sessions.values()]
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
      notificationPolicy: taskPolicy,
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

  async function withDeadlineSession<T>(
    sessionId: string,
    run: (
      scope: TaskDeadlineAdjustScope,
      service: NonNullable<typeof notification>["adjust"],
    ) => Promise<T>,
    admin = false,
  ): Promise<T> {
    const session = getActiveSession(sessionId, true);
    if (
      !notification ||
      !(admin
        ? config.adminAccounts.includes(session.account)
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
      return await run(
        deadlineScope(session, team.config),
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
    const key = (instanceId: string, account: string) =>
      JSON.stringify([instanceId, account]);
    const scopes = new Map<string, TaskDeadlineScope>();
    const operatorScopes = new Map<string, TaskDeadlineAdjustScope>();
    const blocked = new Set<string>();
    const online = [...sessions.values()].sort(
      (first, second) => second.lastUsedAt - first.lastUsedAt,
    );
    for (const session of online) {
      if (closed) return;
      const scopeKey = key(session.instanceId, session.account);
      if (scopes.has(scopeKey)) continue;
      try {
        getActiveSession(session.sessionId, false);
        const { config: team } = await loadInstanceTeamConfig(
          session.instanceId,
        );
        const scope = deadlineScope(session, team);
        if (!scope.isAuthorized()) continue;
        scopes.set(scopeKey, scope);
        operatorScopes.set(scopeKey, scope);
      } catch {
        blocked.add(scopeKey);
      }
    }
    if (taskPolicy.enabled && options.taskNotificationScopes && !closed) {
      for (const source of await options.taskNotificationScopes()) {
        const scopeKey = key(source.instanceId, source.account);
        const instance = config.instances[source.instanceId];
        if (
          !instance ||
          instance.enabled === false ||
          scopes.has(scopeKey) ||
          !source.isAuthorized() ||
          source.signal?.aborted ||
          !source.authorizeRecipientTask
        )
          continue;
        try {
          const { config: team } = await loadInstanceTeamConfig(
            source.instanceId,
          );
          scopes.set(scopeKey, {
            ...source,
            team,
            clock,
            timezone: config.notify.timezone,
            env: baseEnv,
            settings: taskRiskSettings,
            notificationPolicy: taskPolicy,
            riskControl: notification.control,
            isAuthorized: () => !closed && source.isAuthorized(),
          });
        } catch {
          blocked.add(scopeKey);
        }
      }
    }
    for (const [scopeKey, scope] of scopes) {
      if (closed) return;
      try {
        const result = await runTaskDeadlineNotifications(
          scope,
          notification.hub,
          config.notify.wecomApp?.verifiedWorkbenchUrl,
        );
        if (
          result.completeness === "partial" &&
          result.gaps.some(
            ({ reasonCode }) => reasonCode !== "recipient_acl_denied",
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
    const active = [...scopes.values()].filter((scope) => scope.isAuthorized());
    if (closed || active.length === 0) return;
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
          if (!deadlineAllowed(change.instanceId, change.operatorAccount))
            return { valid: false, reasonCode: "adjustment_disabled" };
          const manager = operatorScopes.get(
            key(change.instanceId, record.recipientAccount),
          );
          const operator = operatorScopes.get(
            key(change.instanceId, change.operatorAccount),
          );
          const scope = manager?.isAuthorized() ? manager : operator;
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
        const owner = key(record.instanceId, record.recipientAccount);
        const entry = scopes.get(owner);
        if (!entry || !entry.isAuthorized() || blocked.has(owner))
          throw new BztError(
            "ZENTAO_UNAVAILABLE",
            "等待完整的个人任务权限复核。",
          );
        return (
          taskPolicy.enabled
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
    const roundDeadline = clock() + 30_000;
    const roundTimer = AbortSignal.timeout(30_000);
    const online = [...sessions.values()].sort(
      (first, second) => second.lastUsedAt - first.lastUsedAt,
    );
    const record = (result: BugLifecycleScanResult) => {
      results.push(result);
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
    const onlineInstances = new Set(online.map(({ instanceId }) => instanceId));
    for (const instanceId of onlineInstances) {
      if (closed || roundTimer.aborted || clock() >= roundDeadline) break;
      const session = online.find(
        (candidate) =>
          candidate.instanceId === instanceId &&
          (bugSettings.scannerAccounts?.includes(candidate.account) ?? true) &&
          !candidate.revoked &&
          !sessionExpiryReason(candidate, clock()),
      );
      if (!session) {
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
      const reader = sessionReadScope(session);
      if (!reader.isAuthorized()) continue;
      const boundary = {
        roundDeadline,
        isAuthorized: reader.isAuthorized,
        signal: AbortSignal.any([reader.signal, roundTimer]),
      };
      const team = await loadInstanceTeamConfig(session.instanceId)
        .then(({ config }) => config)
        .catch(() => undefined);
      const notifier = createBugLifecycleNotifier({
        instanceId: session.instanceId,
        client: reader.client,
        hub: notification.hub,
        dataDir: config.dataDir,
        config: bugSettings,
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
        recipientScope: (account) => {
          for (const candidate of online) {
            if (
              candidate.instanceId !== session.instanceId ||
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

  function buildIdentity(session: ServerSession, teamConfig: TeamConfig) {
    const roles = portalRoles(teamConfig.roles, session.account);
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
      readOnly: config.readOnly,
      ...(config.notify.enabled ? { notificationPreview: true } : {}),
      ...(deadlineAllowed(session.instanceId, session.account)
        ? { taskDeadlineAdjust: true }
        : {}),
      dataMonth: formatLocalDate(clock(), teamConfig.timezone).slice(0, 7),
      roles,
      ...(roles.some((role) => role.id !== "FB")
        ? { releaseCalendar: wb.releaseCalendar }
        : {}),
      ...(roles.some((role) => role.id === "DM") && teams.designMaintainers
        ? { designMaintainers: teams.designMaintainers }
        : {}),
      ...(roles.some((role) => ["DM", "PM", "PJ", "RM"].includes(role.id))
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

    async login(input: {
      readonly instanceId: string;
      readonly account: string;
      readonly password: string;
      readonly previousSessionId?: string;
    }) {
      const started = clock();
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
        pruneExpiredSessions();
        if (input.previousSessionId) {
          const previous = sessions.get(input.previousSessionId);
          if (previous) revokeSession(previous, "relogin");
        }
        const instance = config.instances[input.instanceId];
        if (!instance || instance.enabled === false)
          throw new BztError(
            "PERMISSION_DENIED",
            "所选禅道实例未登记或已停用。",
          );

        const instanceHash = instanceHashOf(instance.baseUrl);
        const { token } = await exchangeZentaoSessionToken({
          baseUrl: instance.baseUrl,
          account,
          password: input.password,
          clock,
          env: baseEnv,
          logSink,
          readPool,
          instanceHash,
        });

        const team = await loadInstanceTeamConfig(input.instanceId);
        const bound: { session?: ServerSession } = {};
        const client = createZentaoReadClient({
          baseUrl: instance.baseUrl,
          account,
          token,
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
        // 登录必须先回读并核对禅道身份，核对通过前不创建会话也不打开 state.db。
        const viewer = await getCurrentUser(client);
        if (viewer.account !== account)
          throw new BztError("AUTH_FAILED", "登录账号与禅道返回的身份不一致。");
        verifiedAccount = viewer.account;

        const userKey = userKeyOf(instanceHash, account);
        const userSessions = [...sessions.values()]
          .filter(
            (entry) =>
              !entry.revoked &&
              userKeyOf(entry.instanceHash, entry.account) === userKey,
          )
          .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
        while (userSessions.length >= config.session.maxSessionsPerUser) {
          const oldest = userSessions.shift();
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

    async getNotificationPreview(sessionId: string) {
      const session = getActiveSession(sessionId, false);
      if (!config.notify.enabled)
        throw new BztError("PERMISSION_DENIED", "管理员尚未启用通知预览。");
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        const scope = deadlineScope(session, team.config);
        if (!scope.isAuthorized())
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        const preview = await buildNotificationPreview(scope, {
          bug: bugSettings,
          identities,
          adjustEnabled: deadlineAllowed(session.instanceId, session.account),
          workbenchUrl: config.notify.wecomApp?.verifiedWorkbenchUrl,
        });
        if (!scope.isAuthorized())
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        return {
          ...preview,
          recentOutbox: notification?.hub.summary() ?? {
            pending: 0,
            sending: 0,
            accepted: 0,
            failed: 0,
            unknown: 0,
            cancelled: 0,
            simulated: 0,
          },
        };
      } finally {
        session.busy -= 1;
        if (session.busy === 0 && session.revoked)
          releaseUserContext(session.userContext);
      }
    },

    async readIdentity(sessionId: string) {
      const session = getActiveSession(sessionId, true);
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        if (session.revoked)
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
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
        readonly role: string;
        readonly tool: string;
        readonly input: unknown;
        readonly readMode?: PortalReadMode;
        readonly month?: string;
      },
    ) {
      const session = getActiveSession(sessionId, true);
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
        auditRole = roles.some(({ id }) => id === request.role)
          ? request.role
          : "[unknown]";
        const granted = new Set<string>(roles.map(({ id }) => id));
        for (const [opId, grant] of session.previews) {
          if (!granted.has(grant.role)) session.previews.delete(opId);
        }
        const page = roles.find((entry) => entry.id === request.role);
        if (!page)
          throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
        if (config.readOnly && writeTools.has(request.tool))
          throw new BztError("PERMISSION_DENIED", "当前服务处于只读模式。");

        const wb = createServerWorkbench({
          client: session.client,
          viewer: session.viewer,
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
          assertBeforeDispatch: () => {
            if (session.revoked)
              throw new BztError("AUTH_FAILED", "本次会话已结束。");
          },
        });

        // 集中端独立处理 get_operation 与 confirm_operation（F-07 / SRV-OP-01）：
        // 未执行预览绑定发起会话、角色与配置版本；已派发回执对原主体且具备对应工具权限的角色跨重启可读。
        if (request.tool === "get_operation") {
          const parsed = allTools.get_operation.input.safeParse(request.input);
          if (!parsed.success || !parsed.data.opId)
            throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
          const opId = parsed.data.opId;
          let grantMatches = false;
          try {
            const rawGrant = session.userContext.store.cache.get(
              opGrantPrefix + opId,
              0,
            );
            const parsedGrant = rawGrant
              ? storedOpGrantSchema.safeParse(JSON.parse(rawGrant))
              : undefined;
            grantMatches =
              parsedGrant !== undefined &&
              parsedGrant.success &&
              parsedGrant.data.instanceId === session.instanceId &&
              parsedGrant.data.role === page.id;
          } catch {
            grantMatches = false;
          }
          if (!grantMatches)
            throw new BztError("PERMISSION_DENIED", "无权查看该操作回执。");
          const hasPreview = session.previews.get(opId)?.role === page.id;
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
          const receipt = allTools.get_operation.output.parse(
            wb.getOperation(parsed.data),
          );
          const projected = await projectLinks(session, receipt);
          if (session.revoked)
            throw new BztError("AUTH_FAILED", "本次会话已结束。");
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
          const result = allTools.confirm_operation.output.parse(
            await wb.confirmOperation(parsed.data),
          );
          session.previews.delete(parsed.data.opId);
          const receiptStatus = z
            .object({ status: z.string() })
            .parse(result).status;
          if (["confirmed", "partial", "unknown"].includes(receiptStatus))
            session.userContext.snapshots.invalidate();
          const projected = await projectLinks(session, result);
          if (session.revoked)
            throw new BztError("AUTH_FAILED", "本次会话已结束。");
          if (receiptStatus === "failed") {
            // 明确的失败回执不是工具调用成功；HTTP 仍返回 200 与原始回执。
            failureCode = "ZENTAO_BUSINESS_ERROR";
          }
          return projected;
        }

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
                fetchReport,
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
        const value = await action(
          request.role,
          request.tool,
          request.input,
          request.readMode ?? "default",
          request.month ?? currentMonth,
        );
        if (session.revoked) {
          session.userContext.snapshots.invalidate();
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
        }
        const prepared = previewIdSchema.safeParse(value);
        if (prepared.success) {
          session.userContext.store.cache.setPermanent(
            opGrantPrefix + prepared.data.opId,
            JSON.stringify({
              instanceId: session.instanceId,
              role: page.id,
            }),
          );
          session.previews.set(prepared.data.opId, {
            role: page.id,
            configVersion: team.version,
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
      const session = getActiveSession(sessionId, false);
      session.busy += 1;
      try {
        const team = await loadInstanceTeamConfig(session.instanceId);
        const roles = portalRoles(team.config.roles, session.account);
        if (!roles.some(({ id }) => id === request.role))
          throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
        const result = await session.userContext.snapshots.check(
          request.role,
          request.acknowledge,
          request.section,
          () => sampleMyActivity(session.client),
        );
        if (session.revoked)
          throw new BztError("AUTH_FAILED", "本次会话已结束。");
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
      notification?.hub.close();
      notification?.control.close();
      try {
        lockDb.close();
      } catch {
        // 关闭锁句柄失败不中断退出。
      }
    },
  };
}
