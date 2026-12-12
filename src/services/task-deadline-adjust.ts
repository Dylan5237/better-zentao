import { assertCapabilityExecutable } from "../api/capabilities.ts";
import { listExecutions } from "../api/execution.ts";
import { getInstanceConfig } from "../api/org.ts";
import {
  getTaskDetail,
  verifiedTaskActions,
  listExecutionTasks,
  type TaskReadBoundary,
} from "../api/task.ts";
import {
  assertTaskDeadlineChange,
  assertTaskDeadlineEditable,
  commentTask,
  findTaskDeadlineWriteAction,
  latestTaskActionId,
  updateTaskDeadline,
  type TaskCommentResult,
} from "../api/task-deadline-write.ts";
import type { WecomApplicationWithVisibility } from "../api/wecom-application.ts";
import { checkZentaoVersion } from "../core/config.ts";
import { z } from "zod";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import {
  formatNotificationDateTime,
  notificationByteLimits,
  type NotificationMessage,
} from "../core/notification-contract.ts";
import {
  assertSafeNotificationData,
  escapeMarkdownField,
  sanitizeNotificationInlineText,
} from "../core/notification-privacy.ts";
import type { TaskDeadlineManagerAuthorization } from "../core/server-config.ts";
import {
  deadlineChangeRequestId,
  taskDeadlineAdjustInput,
  taskDeadlineAdjustReplayInput,
  taskDeadlineReason,
  type TaskDeadlineAdjustInput,
  type DeadlineReviewInput,
} from "../core/task-deadline.ts";
import type { WecomIdentityResolver } from "../core/wecom-identity.ts";
import {
  resolveExplicitManagers,
  taskResponsibleAccounts,
  type ManagerScopeRule,
} from "../domain/manager-routing.ts";
import { selectLeafTasks } from "../domain/task.ts";
import type { NotificationDirectory } from "./background-notifications.ts";
import type {
  DeadlineChange,
  DeadlineNotification,
  NotificationRequest,
  NotificationHub,
  RevalidateDelivery,
} from "./notification-hub.ts";
import {
  assertSafeTaskNotificationText,
  nativeDeadlineActions,
  nativeDeadlineReason,
  safeTaskNotificationText,
  scanResponsibleTasks,
  taskNotificationProductLabel,
  taskDeadlineTimeState,
  taskLocationNames,
  taskPreviewScope,
  type TaskDeadlineScope,
  type TaskScan,
} from "./task-deadline-notify.ts";
import { resolveTaskDetailProduct } from "./task-product.ts";
import type { TargetWriteCoordinator } from "./write-coordinator.ts";

export {
  deadlineChangeRequestId,
  taskDeadlineAdjustInput,
  taskDeadlineAdjustReplayInput,
};

export interface TaskDeadlineAdjustScope extends TaskDeadlineScope {
  readonly instanceHash: string;
  readonly isParentTasksEnabled?: () => boolean;
  readonly invalidate: () => void;
  readonly backgroundRead?: true;
  readonly isAccountAllowed?: () => boolean;
  readonly canAdjustTask?: (product: TaskDetail["product"]) => boolean;
}

type ManagerScope = Pick<
  TaskDeadlineScope,
  "client" | "isAuthorized" | "signal"
>;

interface Options {
  readonly hub: NotificationHub;
  readonly identities: WecomIdentityResolver;
  readonly channel: Pick<
    WecomApplicationWithVisibility,
    "checkRecipientVisible"
  >;
  readonly mode: "off" | "dry-run" | "send";
  readonly managerScope?: (
    instanceId: string,
    managerAccount: string,
  ) => ManagerScope | undefined;
  readonly adminAccounts?: readonly string[];
  readonly managerScopes?: readonly ManagerScopeRule[];
  readonly managerScopesFor?: (
    instanceId: string,
  ) => readonly ManagerScopeRule[];
  readonly authorizeManager?: (
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
    account: string,
    directory?: NotificationDirectory,
  ) => Promise<boolean | undefined>;
  readonly loadManagerDirectory: (
    scope: TaskDeadlineAdjustScope,
    signal?: AbortSignal,
  ) => Promise<NotificationDirectory>;
  readonly authorizeAdjustmentNotice?: (
    receipt: DeadlineChange,
    task: TaskDetail,
  ) => boolean;
  readonly departmentDirectoryAvailable?: (
    instanceId: string,
    source: DeadlineChange["source"],
    operatorAccount?: string,
  ) => boolean;
  readonly departmentForAccount?: (
    instanceId: string,
    account: string,
    source: DeadlineChange["source"],
  ) => number | null | undefined;
  readonly authorizedManagers?: readonly TaskDeadlineManagerAuthorization[];
  readonly coordinator: TargetWriteCoordinator;
  readonly cancelObsolete: (
    instanceId: string,
    taskId: number,
    oldDeadline: string,
  ) => void;
  readonly capabilityGuard?: () => void;
}

const settledDeadlineRecipients = new Set<DeadlineNotification["state"]>([
  "accepted",
  "remediated",
  "unknown",
  "simulated",
]);
const actionIdWatermark = z.int().nonnegative();
const nativeDeadlineBaseline = z.union([
  z.strictObject({
    version: z.literal(2),
    establishedAt: z.int().nonnegative(),
    taskWatermarks: z.record(z.string(), actionIdWatermark),
    legacyFloorActionId: actionIdWatermark.optional(),
  }),
  z
    .strictObject({
      establishedAt: z.int().nonnegative(),
      baselineActionId: actionIdWatermark,
    })
    .transform(({ establishedAt, baselineActionId }) => {
      const taskWatermarks: Record<string, number> = {};
      return {
        version: 2 as const,
        establishedAt,
        taskWatermarks,
        legacyFloorActionId: baselineActionId,
      };
    }),
]);

interface NativeDeadlineScan {
  readonly scope: TaskDeadlineAdjustScope;
  readonly inventory: TaskScan;
}

export function buildTaskDeadlineChangedMessage(
  task: Pick<TaskDetail, "id" | "name" | "product" | "module">,
  receipt: Pick<
    DeadlineChange,
    "oldDeadline" | "newDeadline" | "reason" | "changedAt"
  >,
  scope: Pick<TaskDeadlineAdjustScope, "team" | "account" | "timezone" | "env">,
): Extract<NotificationMessage, { type: "markdown" }> {
  const product = taskNotificationProductLabel(task.product, scope);
  const module =
    sanitizeNotificationInlineText(
      scope.team.modules[`${task.product}:${task.module}`]?.name,
      40,
      scope.env,
    ) ??
    (typeof task.module === "number" && task.module > 0
      ? `模块 #${task.module}`
      : undefined);
  const scopeLabel =
    [product, module]
      .flatMap((label) => (label ? [escapeMarkdownField(label, 240)] : []))
      .join(" / ") || "未指定";
  const safeOperator = escapeMarkdownField(
    scope.account === "__unknown__"
      ? "未记录"
      : safeTaskNotificationText(scope.account, scope.env),
    160,
  );
  const changedAt = receipt.changedAt
    ? formatNotificationDateTime(receipt.changedAt, scope.timezone)
    : "时间未知";
  const prefix = `**【任务改期】截止日期已调整**\n> 任务：#${task.id} `;
  const details = `\n> 归属：${scopeLabel}\n> 截止日：${receipt.oldDeadline || "未设置"} → <font color="warning">${receipt.newDeadline || "未设置"}</font>\n> 原因：`;
  const suffix = `\n<font color="comment">操作人：${safeOperator} · ${changedAt}</font>`;
  const available =
    notificationByteLimits.text - Buffer.byteLength(prefix + details + suffix);
  const name = escapeMarkdownField(
    safeTaskNotificationText(task.name, scope.env),
    available,
  );
  const reason = escapeMarkdownField(
    sanitizeNotificationInlineText(receipt.reason, 500, scope.env) ??
      "详情请在工作台查看",
    available - Buffer.byteLength(name),
  );
  return {
    type: "markdown",
    content: prefix + name + details + reason + suffix,
  };
}

function assertActive(scope: TaskDeadlineAdjustScope): void {
  if (scope.signal?.aborted || !scope.isAuthorized())
    throw new BztError("AUTH_FAILED", "本次会话已结束。");
}

async function authorizeTaskProduct(
  scope: TaskDeadlineAdjustScope,
  task: TaskDetail,
) {
  if (!scope.canAdjustTask || scope.canAdjustTask(task.product)) return task;
  const resolved =
    typeof task.product === "number"
      ? task
      : await resolveTaskDetailProduct(scope.client, task, {
          signal: scope.signal,
          isAuthorized: scope.isAuthorized,
        });
  if (!scope.canAdjustTask(resolved.product))
    throw new BztError("PERMISSION_DENIED", "当前账号无权调整该产品的任务。");
  return resolved;
}

async function verifyNotExecutionParent(
  scope: TaskDeadlineAdjustScope,
  task: TaskDetail,
  boundary: TaskReadBoundary,
  missingIsBlocked = false,
): Promise<void> {
  if (task.isParent || task.children.length > 0) {
    throw new BztError("RULE_VIOLATION", "父任务请在禅道页面调整。", {
      reasonCode: "parent_task_blocked",
    });
  }
  const page = await listExecutionTasks(scope.client, task.execution, "all", {
    ...boundary,
    maxPages: scope.settings?.maxPagesPerExecution ?? 20,
  });
  if (
    page.truncated ||
    page.items.some((row) => row.execution !== task.execution)
  ) {
    throw new BztError(
      "RULE_VIOLATION",
      "无法确认当前任务是否为父任务，请刷新后在禅道页面调整。",
      { reasonCode: "parent_task_unverified" },
    );
  }
  const hasChild = page.items.some(
    (row) => !row.deleted && row.parent === task.id,
  );
  if (hasChild) {
    throw new BztError("RULE_VIOLATION", "父任务请在禅道页面调整。", {
      reasonCode: "parent_task_blocked",
    });
  }
  const targetRows = page.items.filter((row) => row.id === task.id);
  const [targetRow] = targetRows;
  if (missingIsBlocked && (!targetRow || targetRow.deleted === true))
    throw new BztError("RULE_VIOLATION", "当前执行没有可通知的叶子任务。", {
      reasonCode: "parent_task_blocked",
    });
  if (targetRows.length !== 1 || !targetRow || targetRow.deleted === true) {
    throw new BztError(
      "RULE_VIOLATION",
      "无法确认当前任务是否为父任务，请刷新后在禅道页面调整。",
      { reasonCode: "parent_task_unverified" },
    );
  }
  const leafIds = new Set(selectLeafTasks(page.items).map(({ id }) => id));
  if (targetRow.isParent || !leafIds.has(task.id)) {
    throw new BztError("RULE_VIOLATION", "父任务请在禅道页面调整。", {
      reasonCode: "parent_task_blocked",
    });
  }
}

export function createTaskDeadlineAdjustService(options: Options) {
  const { hub, identities, mode, channel } = options;

  async function verifiedInstanceVersion(scope: TaskDeadlineAdjustScope) {
    const instance = await getInstanceConfig(scope.client, {
      signal: scope.signal,
      isAuthorized: scope.isAuthorized,
    });
    return checkZentaoVersion(instance).ok ? instance.version : "unverified";
  }

  async function deadlineCapability(scope: TaskDeadlineAdjustScope) {
    if (options.capabilityGuard) {
      options.capabilityGuard();
      return { capabilityGuard: options.capabilityGuard };
    }
    const instanceVersion = await verifiedInstanceVersion(scope);
    assertCapabilityExecutable("task.deadline.update", { instanceVersion });
    return { instanceVersion };
  }

  function managers(
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
    source: DeadlineChange["source"] = "bzt_workbench",
    directory?: NotificationDirectory,
  ) {
    const responsibleAccounts = taskResponsibleAccounts(
      task,
      task.isParent || task.children.length > 0,
    );
    return resolveExplicitManagers(
      { ...task, instanceId: scope.instanceId, responsibleAccounts },
      managerRules(scope.instanceId),
      {
        teamKeys: Object.entries(scope.team.teams)
          .filter(([, team]) =>
            team.members.some((account) =>
              responsibleAccounts.includes(account),
            ),
          )
          .map(([key]) => key),
        deptIds: responsibleAccounts.flatMap((account) => {
          if (directory) {
            const person = directory.directory.get(account);
            return person &&
              !person.deleted &&
              person.enabled !== false &&
              person.dept &&
              directory.validDepartments.has(person.dept)
              ? [person.dept]
              : [];
          }
          if (!options.departmentForAccount)
            return account === scope.account
              ? (scope.membership?.deptIds ?? [])
              : [];
          const dept = options.departmentForAccount(
            scope.instanceId,
            account,
            source,
          );
          return typeof dept === "number" && dept > 0 ? [dept] : [];
        }),
      },
    );
  }

  function managerRules(instanceId: string) {
    return (
      options.managerScopesFor?.(instanceId) ?? options.managerScopes ?? []
    );
  }

  function managerDirectoryReady(
    instanceId: string,
    receipt?: Pick<DeadlineChange, "source" | "operatorAccount">,
    directory?: NotificationDirectory,
  ) {
    return (
      (directory?.departmentDirectoryComplete ??
        options.departmentDirectoryAvailable?.(
          instanceId,
          receipt?.source ?? "zentao_native",
          receipt?.operatorAccount,
        )) !== false ||
      !managerRules(instanceId).some(
        ({ enabled, revokedAt, scope }) =>
          enabled &&
          !revokedAt &&
          scope.type === "team_or_department" &&
          Boolean(scope.deptIds?.length),
      )
    );
  }

  function assertManagerDirectory(
    instanceId: string,
    receipt?: Pick<DeadlineChange, "source" | "operatorAccount">,
    directory?: NotificationDirectory,
  ) {
    if (!managerDirectoryReady(instanceId, receipt, directory))
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "通知主管所需的部门目录暂不可用。",
      );
  }

  async function freshManagerDirectory(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    signal?: AbortSignal,
  ) {
    const directory = await options.loadManagerDirectory(scope, signal);
    assertManagerDirectory(scope.instanceId, receipt, directory);
    return directory;
  }

  async function notificationLeafAllowed(
    scope: TaskDeadlineAdjustScope,
    reader: ManagerScope,
    task: TaskDetail,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (scope.isParentTasksEnabled?.() ?? scope.includeParentTasks) return true;
    try {
      await verifyNotExecutionParent(
        { ...scope, client: reader.client },
        task,
        { signal, isAuthorized: reader.isAuthorized },
        true,
      );
      return true;
    } catch (error) {
      if (
        error instanceof BztError &&
        error.details?.reasonCode === "parent_task_blocked"
      )
        return false;
      throw error;
    }
  }

  async function nativeProject(
    instanceId: string,
    task: TaskDetail,
    reader: ManagerScope,
    signal = reader.signal,
  ): Promise<TaskDetail> {
    if (
      task.project != null ||
      !managerRules(instanceId).some(
        (rule) =>
          rule.instanceId === instanceId &&
          rule.enabled &&
          !rule.revokedAt &&
          rule.scope.type === "project_or_execution" &&
          rule.scope.projectId !== undefined,
      )
    )
      return task;
    const page = await listExecutions(reader.client, {
      signal,
      isAuthorized: () => isActive(reader),
    });
    const execution = page.items.find(({ id }) => id === task.execution);
    if (page.truncated || !execution) throw readinessError();
    return { ...task, project: execution.project };
  }

  function readinessError(): BztError {
    return new BztError(
      "ZENTAO_UNAVAILABLE",
      "暂时无法核验主管在禅道的任务权限。",
      { reasonCode: "manager_authorization_unavailable" },
    );
  }

  function requireAdmin(scope: TaskDeadlineAdjustScope): void {
    assertActive(scope);
    if (!options.adminAccounts?.includes(scope.account))
      throw new BztError("PERMISSION_DENIED", "当前账号无权补救任务改期通知。");
  }

  function summary(receipt: DeadlineChange, persist = false) {
    const notifications = hub.listDeadlineChangeNotifications(
      receipt.requestId,
    );
    if (notifications.length === 0) return { ...receipt, notifications };
    const states = new Set(notifications.map(({ state }) => state));
    const notifyState = hasUnfinishedRouting(notifications)
      ? "pending"
      : states.has("unknown")
        ? "unknown"
        : states.has("pending")
          ? "pending"
          : states.has("failed") ||
              states.has("mapping_missing") ||
              states.has("unauthorized")
            ? "failed"
            : states.has("unrouted") || states.has("skipped")
              ? "skipped"
              : states.has("simulated")
                ? "simulated"
                : "accepted";
    const managerAccounts = notifications.flatMap(({ managerAccount }) =>
      managerAccount ? [managerAccount] : [],
    );
    const managerAccount =
      managerAccounts.length > 1
        ? "__multiple__"
        : (managerAccounts[0] ?? "__unrouted__");
    const outboxId =
      notifications.length === 1 ? (notifications[0]?.outboxId ?? null) : null;
    const patch = { notifyState, managerAccount, outboxId } as const;
    if (persist) hub.updateDeadlineChange(receipt.requestId, patch);
    return { ...receipt, ...patch, notifications };
  }

  const isActive = (session: ManagerScope) =>
    !session.signal?.aborted && session.isAuthorized();

  function onlineManager(instanceId: string, managerAccount: string) {
    const session = options.managerScope?.(instanceId, managerAccount);
    return session && isActive(session) ? session : undefined;
  }

  function hasProductGrant(
    instanceId: string,
    managerAccount: string,
    product: TaskDetail["product"],
  ): boolean {
    return (
      typeof product === "number" &&
      (options.authorizedManagers?.some(
        (grant) =>
          grant.instanceId === instanceId &&
          grant.managerAccount === managerAccount &&
          grant.products.includes(product),
      ) ??
        false)
    );
  }

  async function readManagerTask(
    session: ManagerScope,
    taskId: number,
    signal?: AbortSignal,
  ): Promise<TaskDetail | undefined> {
    const signals = [session.signal, signal].filter(
      (value) => value !== undefined,
    );
    const boundary = {
      signal: AbortSignal.any(signals),
      isAuthorized: () => isActive(session),
    };
    try {
      const task = await getTaskDetail(session.client, taskId, boundary);
      const detail =
        task.id === taskId && task.deleted === false
          ? await resolveTaskDetailProduct(session.client, task, boundary)
          : undefined;
      if (!isActive(session) || boundary.signal.aborted)
        throw new BztError("AUTH_FAILED", "主管会话已结束或本次复核已中止。");
      return detail;
    } catch (error) {
      if (
        isActive(session) &&
        !boundary.signal.aborted &&
        error instanceof BztError &&
        (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
      )
        return undefined;
      throw readinessError();
    }
  }

  async function verifyManagerAuthorization(
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
    managerAccount: string,
    directory?: NotificationDirectory,
    signal = scope.signal,
  ): Promise<
    | { allowed: true; session?: ManagerScope }
    | {
        allowed: false;
        reasonCode: "manager_acl_denied" | "manager_authorization_unverified";
      }
  > {
    const granted = await options.authorizeManager?.(
      scope,
      task,
      managerAccount,
      directory,
    );
    if (granted === false)
      return { allowed: false, reasonCode: "manager_acl_denied" };
    const session = onlineManager(scope.instanceId, managerAccount);
    if (session) {
      const detail = await readManagerTask(session, task.id, signal);
      return typeof task.product === "number" &&
        detail?.product === task.product
        ? { allowed: true, session }
        : { allowed: false, reasonCode: "manager_acl_denied" };
    }
    return granted === true ||
      hasProductGrant(scope.instanceId, managerAccount, task.product)
      ? { allowed: true }
      : { allowed: false, reasonCode: "manager_authorization_unverified" };
  }

  async function candidates(scope: TaskDeadlineAdjustScope) {
    const budgetMs = Math.min(scope.settings?.roundBudgetMs ?? 30_000, 300_000);
    const requestDeadline = AbortSignal.timeout(budgetMs);
    const requestSignal = scope.signal
      ? AbortSignal.any([scope.signal, requestDeadline])
      : requestDeadline;
    const assertWithinBudget = () => {
      // 超时中止与用户会话失效分开报错，避免前端误判为 401 登出。
      if (requestDeadline.aborted && !scope.signal?.aborted)
        throw new BztError("ZENTAO_UNAVAILABLE", "任务扫描超时，请稍后重试。");
      assertActive(scope);
    };
    const boundedScope: TaskDeadlineAdjustScope = {
      ...scope,
      signal: requestSignal,
      settings: scope.settings
        ? { ...scope.settings, roundBudgetMs: budgetMs }
        : undefined,
    };
    const scan = await scanResponsibleTasks({
      ...boundedScope,
      includeParentTasks: true,
    });
    assertWithinBudget();
    await reconcileUnknown(boundedScope, scan.tasks);
    assertWithinBudget();
    const tasks = [];
    for (const task of scan.tasks) {
      if (boundedScope.canAdjustTask?.(task.product) === false) continue;
      let blockedReason: string | undefined;
      let blockedMessage: string | undefined;
      try {
        assertTaskDeadlineEditable(task, boundedScope.account);
      } catch (error) {
        if (!(error instanceof BztError)) throw error;
        const reason = error.details?.reasonCode;
        if (
          reason !== "multi_person_blocked" &&
          reason !== "parent_task_blocked"
        )
          continue;
        blockedReason = reason;
        blockedMessage = error.message;
      }
      const routes = managers(boundedScope, task);
      const managerAccount = routes[0]?.managerAccount;
      const managerReasonCode = !managerAccount
        ? "manager_not_configured"
        : mode !== "send"
          ? mode === "off"
            ? "notification_disabled"
            : "manager_notify_not_live"
          : routes.some(
                ({ managerAccount }) =>
                  identities.resolve(boundedScope.instanceId, managerAccount)
                    .status !== "approved",
              )
            ? "manager_mapping_missing"
            : undefined;
      assertWithinBudget();
      tasks.push({
        id: task.id,
        name: task.name,
        product: task.product ?? null,
        module: task.module ?? null,
        ...taskLocationNames(task, boundedScope),
        status: task.status,
        deadline: task.deadline,
        estStarted: task.estStarted,
        lastEditedDate: task.lastEditedDate ?? undefined,
        managerAccount,
        managers: routes,
        managerReasonCode,
        blockedReason,
        blockedMessage,
        timeState: taskDeadlineTimeState(
          task,
          taskPreviewScope(boundedScope, task),
        ),
      });
    }
    let writeAvailable = true;
    try {
      await deadlineCapability(boundedScope);
    } catch {
      writeAvailable = false;
    }
    assertWithinBudget();
    if (boundedScope.isAccountAllowed?.() === false)
      throw new BztError(
        "PERMISSION_DENIED",
        "当前账号未开通任务截止日期调整。",
      );
    const authorizedTasks = tasks.filter(
      (task) =>
        boundedScope.canAdjustTask?.(task.product ?? undefined) !== false,
    );
    const rawRecent = hub.listDeadlineChangesForOperator(
      scope.instanceId,
      scope.account,
      500,
    );
    const recentProducts = boundedScope.canAdjustTask
      ? hub.listDeadlineChangeProducts(rawRecent.map((row) => row.requestId))
      : undefined;
    const authorizedRecent = (
      boundedScope.canAdjustTask
        ? rawRecent.filter((receipt) =>
            boundedScope.canAdjustTask!(
              recentProducts?.get(receipt.requestId) ?? null,
            ),
          )
        : rawRecent
    ).slice(0, 20);
    return {
      tasks: authorizedTasks,
      completeness: scan.completeness,
      gaps: scan.gaps,
      writeAvailable,
      recent: authorizedRecent
        .map((receipt) => summary(receipt))
        .map(
          ({
            requestId,
            taskId,
            oldDeadline,
            newDeadline,
            reason,
            writeState,
            commentState,
            commentActionId,
            commentReasonCode,
            notifyState,
            notifications,
            changedAt,
          }) => {
            let safeId: string | undefined;
            try {
              assertSafeNotificationData(requestId, scope.env);
              safeId =
                taskDeadlineAdjustInput.shape.requestId.safeParse(
                  requestId,
                ).data;
            } catch {
              // 历史记录中不符合客户端编号规则的内容不回传。
            }
            return {
              requestId: safeId,
              taskId,
              oldDeadline,
              newDeadline,
              reason,
              writeState,
              commentState,
              commentActionId,
              commentReasonCode,
              notifyState,
              notifications,
              changedAt,
            };
          },
        ),
    };
  }

  function revalidateAdjustment(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    routingDirectory?: NotificationDirectory,
  ): RevalidateDelivery {
    return async (record, signal) => {
      if (
        mode === "off" ||
        mode !== receipt.deliveryMode ||
        record.scenario !== "task_deadline_changed" ||
        record.objectType !== "task" ||
        record.objectId !== receipt.taskId ||
        record.instanceId !== receipt.instanceId ||
        record.eventVersion !== receipt.requestId ||
        receipt.instanceId !== scope.instanceId ||
        receipt.writeState !== "confirmed"
      )
        return { valid: false, reasonCode: "scope_changed" };

      const managerAccount = record.recipientAccount;
      if (
        hub
          .listDeadlineChangeNotifications(receipt.requestId)
          .some(
            ({ recipientKey, state }) =>
              recipientKey === managerAccount &&
              settledDeadlineRecipients.has(state),
          )
      )
        return { valid: false, reasonCode: "deadline_recipient_settled" };
      const directory =
        routingDirectory ??
        (await freshManagerDirectory(scope, receipt, signal));
      const reader = onlineManager(receipt.instanceId, managerAccount);
      let detail: TaskDetail | undefined;
      if (reader) {
        detail = await readManagerTask(reader, receipt.taskId, signal);
        if (!detail || typeof detail.product !== "number")
          return { valid: false, reasonCode: "manager_acl_denied" };
      } else {
        if (
          !isActive(scope) ||
          (receipt.source === "bzt_workbench" &&
            !scope.backgroundRead &&
            scope.account !== receipt.operatorAccount &&
            !options.adminAccounts?.includes(scope.account))
        )
          throw new BztError("AUTH_FAILED", "等待有效的任务复核会话。");
        const boundary = {
          signal: scope.signal
            ? AbortSignal.any([signal, scope.signal])
            : signal,
          isAuthorized: scope.isAuthorized,
        };
        try {
          detail = await getTaskDetail(scope.client, receipt.taskId, boundary);
          detail = await resolveTaskDetailProduct(
            scope.client,
            detail,
            boundary,
          );
        } catch (error) {
          if (
            error instanceof BztError &&
            (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
          )
            throw new BztError("AUTH_FAILED", "等待主管的有效复核会话。");
          throw error;
        }
        const proof = await verifyManagerAuthorization(
          scope,
          detail,
          managerAccount,
          directory,
          signal,
        );
        if (!proof.allowed) {
          if (proof.reasonCode === "manager_acl_denied")
            return { valid: false, reasonCode: proof.reasonCode };
          throw new BztError("AUTH_FAILED", "等待主管独立权限核验。");
        }
      }
      if (receipt.source === "zentao_native")
        detail = await nativeProject(
          scope.instanceId,
          detail,
          reader ?? scope,
          signal,
        );
      if (
        options.authorizeAdjustmentNotice?.(receipt, detail) === false ||
        (receipt.source === "zentao_native"
          ? !matchesDeadlineChange(
              await verifiedTaskActions(
                (reader ?? scope).client,
                detail,
                { signal, isAuthorized: (reader ?? scope).isAuthorized },
                (receipt.zentaoActionId ?? 1) - 1,
              ),
              receipt,
            )
          : hasLaterConfirmedChange(receipt) ||
            detail.id !== receipt.taskId ||
            detail.deleted !== false ||
            detail.assignedTo !== receipt.operatorAccount ||
            detail.deadline !== receipt.newDeadline) ||
        !managers(scope, detail, receipt.source, directory).some(
          (route) => route.managerAccount === managerAccount,
        )
      )
        return { valid: false, reasonCode: "manager_or_deadline_changed" };
      if (
        reader &&
        (await options.authorizeManager?.(
          scope,
          detail,
          managerAccount,
          directory,
        )) === false
      )
        return { valid: false, reasonCode: "manager_acl_denied" };
      if (
        !(await notificationLeafAllowed(scope, reader ?? scope, detail, signal))
      )
        return { valid: false, reasonCode: "parent_task_blocked" };
      assertManagerDirectory(scope.instanceId, receipt, directory);
      if (options.authorizeAdjustmentNotice?.(receipt, detail) === false)
        return { valid: false, reasonCode: "manager_or_deadline_changed" };
      return receipt.source === "zentao_native"
        ? {
            valid: true,
            message: buildTaskDeadlineChangedMessage(detail, receipt, {
              ...scope,
              account: receipt.operatorAccount,
            }),
          }
        : { valid: true };
    };
  }

  function hasLaterConfirmedChange(receipt: DeadlineChange) {
    return hub.hasLaterConfirmedTaskChange(
      receipt.instanceId,
      receipt.taskId,
      receipt.changedAt,
      receipt.requestId,
    );
  }

  function canResumeComment(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
  ) {
    return (
      receipt.commentState === "skipped" &&
      scope.account === receipt.operatorAccount &&
      !scope.backgroundRead &&
      isActive(scope) &&
      scope.isAccountAllowed?.() !== false
    );
  }

  function hasUnfinishedRouting(notices: readonly DeadlineNotification[]) {
    return notices.some(
      ({ recipientKey, reasonCode }) =>
        recipientKey === "__unrouted__" && reasonCode === "routing_unfinished",
    );
  }

  function needsDeadlineRouting(receipt: DeadlineChange) {
    const notices = hub.listDeadlineChangeNotifications(receipt.requestId);
    return (
      hasUnfinishedRouting(notices) ||
      (receipt.notifyState === "pending" && notices.length === 0)
    );
  }

  function matchesDeadlineChange(task: TaskDetail, receipt: DeadlineChange) {
    return (
      task.id === receipt.taskId &&
      task.deleted === false &&
      receipt.actionLinkState === "linked" &&
      nativeDeadlineActions(task).some(
        ({ action, history }) =>
          action.id === receipt.zentaoActionId &&
          (action.actor ?? "__unknown__") === receipt.operatorAccount &&
          history.old === receipt.oldDeadline &&
          history.new === receipt.newDeadline,
      )
    );
  }

  async function notifyManagers(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    task: TaskDetail,
    remediate = false,
    recipientKey?: string,
    directory?: NotificationDirectory,
  ) {
    assertManagerDirectory(scope.instanceId, receipt, directory);
    const routes = managers(scope, task, receipt.source, directory);
    const existing = new Map(
      hub
        .listDeadlineChangeNotifications(receipt.requestId)
        .map((item) => [item.recipientKey, item]),
    );
    const base = {
      requestId: receipt.requestId,
      instanceId: receipt.instanceId,
      taskId: receipt.taskId,
    };
    const unrouted = "__unrouted__";
    const target = recipientKey ? existing.get(recipientKey) : undefined;
    if (recipientKey && !target)
      throw new BztError("NOT_FOUND", "未找到指定的主管通知记录。");
    const eligibleStates = [
      "failed",
      "unauthorized",
      "mapping_missing",
      "unrouted",
    ];
    if (
      remediate &&
      recipientKey &&
      target &&
      eligibleStates.includes(target.state) &&
      (recipientKey === unrouted
        ? routes.length === 0
        : !routes.some(({ managerAccount }) => managerAccount === recipientKey))
    )
      throw new BztError(
        "RULE_VIOLATION",
        "该主管管理范围已停用或不再命中当前任务，无法补发通知。",
        { reasonCode: "manager_route_inactive" },
      );
    if (routes.length === 0 && (!recipientKey || recipientKey === unrouted)) {
      hub.saveDeadlineChangeNotification({
        ...base,
        recipientKey: unrouted,
        managerAccount: null,
        matchedRuleIds: [],
        state: "unrouted",
        reasonCode: "manager_not_configured",
      });
    }
    for (const route of routes) {
      const { managerAccount, matchedRuleIds } = route;
      const row = existing.get(managerAccount);
      if (
        recipientKey &&
        recipientKey !== managerAccount &&
        (recipientKey !== unrouted || row !== undefined)
      )
        continue;
      if (
        recipientKey === managerAccount &&
        row &&
        !eligibleStates.includes(row.state)
      )
        continue;
      if (
        row &&
        (settledDeadlineRecipients.has(row.state) ||
          (row.state === "pending" && row.outboxId !== undefined))
      )
        continue;
      const save = (
        state: DeadlineNotification["state"],
        reasonCode?: string,
        outboxId?: number,
      ) =>
        hub.saveDeadlineChangeNotification({
          ...base,
          recipientKey: managerAccount,
          managerAccount,
          matchedRuleIds,
          state,
          reasonCode,
          outboxId,
        });
      const dedupeKey = [
        "deadline-change",
        receipt.requestId,
        task.id,
        managerAccount,
      ].join(":");
      const priorDelivery = hub.findDelivery(receipt.deliveryMode, dedupeKey);
      if (
        priorDelivery?.state === "accepted" ||
        priorDelivery?.state === "unknown" ||
        priorDelivery?.state === "simulated"
      ) {
        save(
          priorDelivery.state,
          priorDelivery.reasonCode,
          priorDelivery.outboxId,
        );
        continue;
      }
      if (
        receipt.source === "bzt_workbench" &&
        hasLaterConfirmedChange(receipt)
      )
        continue;
      if (
        mode === "off" ||
        (mode === "dry-run" && receipt.deliveryMode === "send")
      ) {
        save(
          "skipped",
          mode === "off" ? "notification_disabled" : "manager_notify_not_live",
        );
        continue;
      }
      const identity = identities.resolve(scope.instanceId, managerAccount);
      if (identity.status !== "approved") {
        save("mapping_missing", "manager_mapping_missing");
        continue;
      }
      try {
        const proof = await verifyManagerAuthorization(
          scope,
          task,
          managerAccount,
          directory,
        );
        if (!proof.allowed) {
          save("unauthorized", proof.reasonCode);
          continue;
        }
        if (mode === "send") {
          const signal = isActive(scope) ? scope.signal : undefined;
          const preflight = await channel.checkRecipientVisible(
            identity.mapping.wecomUserId,
            signal
              ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
              : AbortSignal.timeout(15_000),
          );
          if (!preflight.visible && !preflight.retryable) {
            save("failed", preflight.reasonCode);
            continue;
          }
        }

        if (
          receipt.source === "bzt_workbench" &&
          hasLaterConfirmedChange(receipt)
        )
          continue;
        const request: NotificationRequest = {
          instanceId: scope.instanceId,
          recipientAccount: managerAccount,
          dedupeKey,
          scenario: "task_deadline_changed",
          objectType: "task",
          objectId: task.id,
          eventVersion: receipt.requestId,
          message: buildTaskDeadlineChangedMessage(task, receipt, {
            ...scope,
            account: receipt.operatorAccount,
          }),
          quietHoursPolicy: "immediate",
          mode,
        };
        const delivery = {
          revalidate: revalidateAdjustment(scope, receipt, directory),
        };
        // 持久化领取记录，子表可按同一个去重键反查已入账的出箱。
        save("pending");
        const result = remediate
          ? await hub.retryFailedDeadlineNotification(request, delivery)
          : await hub.enqueueAndDeliver(request, delivery);
        const state = result.state;
        save(
          state === "cancelled"
            ? "failed"
            : state === "sending"
              ? "pending"
              : state === "accepted" && remediate
                ? "remediated"
                : state,
          result.reasonCode,
          result.outboxId,
        );
      } catch {
        save("failed", "manager_authorization_unavailable");
      }
    }
    if (routes.length) hub.finishDeadlineNotificationRouting(receipt.requestId);
    if (
      routes.length &&
      (!recipientKey || recipientKey === unrouted) &&
      existing.get(unrouted)?.reasonCode === "manager_not_configured"
    ) {
      hub.saveDeadlineChangeNotification({
        ...base,
        recipientKey: unrouted,
        managerAccount: null,
        matchedRuleIds: [],
        state: "remediated",
      });
    }
    return summary(receipt, true);
  }

  async function dispatchComment(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    task: TaskDetail,
    instanceVersion?: string,
  ) {
    let result: TaskCommentResult;
    try {
      const text = sanitizeNotificationInlineText(
        receipt.reason,
        512,
        scope.env,
      );
      let commentProduct = task.product;
      result = text
        ? await commentTask(scope.client, task.id, text, {
            signal: scope.signal,
            isAuthorized: () =>
              isActive(scope) &&
              scope.isAccountAllowed?.() !== false &&
              scope.canAdjustTask?.(commentProduct) !== false,
            async beforeDispatch(current) {
              assertActive(scope);
              if (scope.isAccountAllowed?.() === false)
                throw new BztError(
                  "PERMISSION_DENIED",
                  "当前账号无权调整任务。",
                  { phase: "pre_send" },
                );
              if (
                current.deleted !== false ||
                current.assignedTo !== receipt.operatorAccount ||
                current.deadline !== receipt.newDeadline ||
                hub.hasLaterConfirmedTaskChange(
                  receipt.instanceId,
                  receipt.taskId,
                  receipt.changedAt,
                  receipt.requestId,
                )
              ) {
                throw new BztError(
                  "PLAN_STALE",
                  "任务状态或截止日期已变化，停止补写历史备注。",
                  { phase: "pre_send" },
                );
              }
              commentProduct = (await authorizeTaskProduct(scope, current))
                .product;
              // 详情接口可能省略 parent/children 字段，备注派发前复用执行任务列表门禁防误写父任务（P2-1b）。
              await verifyNotExecutionParent(scope, current, {
                signal: scope.signal,
                isAuthorized: () =>
                  isActive(scope) &&
                  scope.isAccountAllowed?.() !== false &&
                  scope.canAdjustTask?.(commentProduct) !== false,
              });
            },
            instanceVersion:
              instanceVersion ?? (await verifiedInstanceVersion(scope)),
          })
        : { state: "failed" };
    } catch {
      result = { state: "failed" };
    }
    return (
      hub.updateDeadlineChange(receipt.requestId, {
        commentState: result.state,
        commentActionId: result.state === "confirmed" ? result.actionId : null,
      }) ?? receipt
    );
  }

  async function finish(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    task: TaskDetail,
    zentaoActionId: number | null,
    comment?: { instanceVersion?: string },
  ) {
    const confirmed =
      hub.updateDeadlineChange(receipt.requestId, {
        writeState: "confirmed",
        ...workbenchActionLink(zentaoActionId),
        notifyState: "pending",
      }) ?? receipt;
    hub.saveDeadlineChangeNotification({
      requestId: confirmed.requestId,
      instanceId: confirmed.instanceId,
      taskId: confirmed.taskId,
      recipientKey: "__unrouted__",
      managerAccount: null,
      matchedRuleIds: [],
      state: "unrouted",
      reasonCode: "routing_unfinished",
    });
    return finishConfirmedWorkbench(scope, confirmed, task, comment);
  }

  async function finishConfirmedWorkbench(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    task: TaskDetail,
    comment?: { instanceVersion?: string },
  ) {
    const routingPending = needsDeadlineRouting(receipt);
    if (routingPending) {
      hub.recordDeadlineChangeScope(receipt.requestId, task);
      options.cancelObsolete(scope.instanceId, task.id, receipt.oldDeadline);
      scope.invalidate();
    }
    let withComment = receipt;
    if (
      comment &&
      canResumeComment(scope, receipt) &&
      scope.canAdjustTask?.(task.product) !== false
    ) {
      if (hasLaterConfirmedChange(receipt)) {
        hub.claimDeadlineComment(
          receipt.requestId,
          "superseded_deadline_change",
        );
        withComment =
          hub.findDeadlineChangeByRequestId(receipt.requestId) ?? receipt;
      } else if (hub.claimDeadlineComment(receipt.requestId)) {
        withComment = await dispatchComment(
          scope,
          { ...receipt, commentState: "pending" },
          task,
          comment.instanceVersion,
        );
      }
    }
    if (!routingPending)
      return summary(withComment, receipt.notifyState === "pending");
    if (!managerDirectoryReady(scope.instanceId, receipt))
      return summary(withComment);
    return notifyManagers(scope, withComment, task);
  }

  async function resumeConfirmedWorkbench(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
  ) {
    if (!isActive(scope)) return summary(receipt);
    const routingPending = needsDeadlineRouting(receipt);
    const commentPending = canResumeComment(scope, receipt);
    const skipRouting = (latest: DeadlineChange) => {
      if (!routingPending)
        return summary(latest, latest.notifyState === "pending");
      hub.finishDeadlineNotificationRouting(latest.requestId);
      const settled = summary(latest);
      const notifyState = settled.notifications.length
        ? settled.notifyState
        : "skipped";
      hub.updateDeadlineChange(latest.requestId, { notifyState });
      return { ...settled, notifyState };
    };
    if (hasLaterConfirmedChange(receipt)) {
      if (commentPending)
        hub.claimDeadlineComment(
          receipt.requestId,
          "superseded_deadline_change",
        );
      return skipRouting(
        hub.findDeadlineChangeByRequestId(receipt.requestId) ?? receipt,
      );
    }
    if (!routingPending && !commentPending)
      return summary(receipt, receipt.notifyState === "pending");
    const boundary = { signal: scope.signal, isAuthorized: scope.isAuthorized };
    const current = await getTaskDetail(
      scope.client,
      receipt.taskId,
      boundary,
    ).catch(() => undefined);
    if (
      !current ||
      current.id !== receipt.taskId ||
      current.deleted === undefined
    )
      return summary(receipt);
    if (
      current.deleted ||
      current.assignedTo !== receipt.operatorAccount ||
      current.deadline !== receipt.newDeadline
    )
      return skipRouting(receipt);
    const task = await resolveTaskDetailProduct(
      scope.client,
      current,
      boundary,
    ).catch(() => current);
    if (!isActive(scope)) return summary(receipt);
    const currentReceipt =
      routingPending &&
      options.authorizeAdjustmentNotice?.(receipt, task) === false
        ? skipRouting(receipt)
        : receipt;
    return finishConfirmedWorkbench(scope, currentReceipt, task, {});
  }

  function workbenchActionLink(zentaoActionId: number | null) {
    return {
      zentaoActionId,
      actionLinkState: zentaoActionId === null ? "needs_review" : "linked",
    } as const;
  }

  async function discoverNativeDeadlineChanges(
    scans: readonly NativeDeadlineScan[],
    operatorScopes: readonly TaskDeadlineAdjustScope[] = [],
  ): Promise<TaskScan["gaps"]> {
    const first = scans[0];
    if (!first || mode === "off") return [];
    const { instanceId } = first.scope;
    await reconcilePendingWorkbenchChanges(instanceId, [
      ...operatorScopes,
      ...scans.flatMap(({ scope }) => (scope.backgroundRead ? [scope] : [])),
    ]);
    const key = `native-deadline-actions:${instanceId}:${mode}`;
    const baseline = hub.getBaseline(key, nativeDeadlineBaseline);
    const deliveryMode = mode;
    const actionPrefix =
      mode === "dry-run" ? "zentao-action:dry-run" : "zentao-action";
    const complete = scans.every(
      ({ scope, inventory }) =>
        isActive(scope) &&
        inventory.gaps.every(
          ({ reasonCode }) => reasonCode === "parent_task_unassigned",
        ) &&
        (inventory.completeness === "complete" || inventory.gaps.length > 0),
    );
    if (!baseline && !complete) return [];

    const tasks = new Map<
      number,
      { scope: TaskDeadlineAdjustScope; task: TaskDetail }[]
    >();
    for (const { scope, inventory } of scans) {
      if (!isActive(scope)) continue;
      for (const task of inventory.tasks) {
        if (
          scope.includesProduct?.(task.product) === false ||
          (!(scope.isParentTasksEnabled?.() ?? scope.includeParentTasks) &&
            (task.isParent || task.children.length > 0))
        )
          continue;
        const visible = tasks.get(task.id) ?? [];
        visible.push({ scope, task });
        tasks.set(task.id, visible);
      }
    }
    // No task advances while department-scoped routing cannot be evaluated.
    assertManagerDirectory(instanceId);
    const taskWatermarks = { ...baseline?.taskWatermarks };
    const gaps: TaskScan["gaps"] = [];
    let processingFailed = false;
    for (const [taskId, visible] of tasks) {
      const actionViews = visible.filter(
        ({ task }) => task.actionsPresent === true,
      );
      const current = actionViews[0];
      if (!current) {
        gaps.push({
          source: `任务 #${taskId}`,
          reasonCode: "schema_mismatch",
          reason: "任务详情未返回改期动作视图。",
        });
        continue;
      }
      const taskKey = String(taskId);
      try {
        const processed = await options.coordinator.withTargets(
          current.scope.instanceHash,
          [{ type: "task", id: taskId }],
          async () => {
            const maxActionId = Math.max(
              ...actionViews.map(({ task }) => latestTaskActionId(task)),
            );
            const watermark =
              taskWatermarks[taskKey] ??
              (baseline?.legacyFloorActionId !== undefined &&
              hub.hasNativeDeadlineCoverage(instanceId, taskId, deliveryMode)
                ? baseline.legacyFloorActionId
                : undefined);
            if (watermark === undefined) {
              taskWatermarks[taskKey] = maxActionId;
              return true;
            }
            const events = new Map<
              number,
              {
                action: TaskDetail["actions"][number];
                history: ReturnType<
                  typeof nativeDeadlineActions
                >[number]["history"];
                scope: TaskDeadlineAdjustScope;
                task: TaskDetail;
              }
            >();
            for (const { scope, task: raw } of actionViews) {
              // 只核实水位之后的改期，读不到原生账号就保留水位和缺口。
              const task = await verifiedTaskActions(
                scope.client,
                raw,
                { signal: scope.signal, isAuthorized: scope.isAuthorized },
                watermark,
              );
              for (const event of nativeDeadlineActions(task)) {
                if (event.action.id > watermark && !events.has(event.action.id))
                  events.set(event.action.id, { ...event, scope, task });
              }
            }
            for (const event of [...events.values()].sort(
              (a, b) => a.action.id - b.action.id,
            )) {
              if (!(await processEvent(event))) return false;
            }
            taskWatermarks[taskKey] = Math.max(watermark, maxActionId);
            return true;
          },
          { signal: current.scope.signal },
        );
        if (processed) continue;
      } catch {
        // Keep the watermark so this task can be reviewed again.
      }
      processingFailed = true;
      gaps.push({
        source: `任务 #${taskId}`,
        reasonCode: "read_unavailable",
        reason: "任务的原生改期需要后续轮次复核。",
      });
    }
    const legacyFloorActionId =
      complete && gaps.length === 0 ? undefined : baseline?.legacyFloorActionId;
    if (baseline || scans.every(({ scope }) => isActive(scope))) {
      hub.saveBaseline(key, {
        version: 2,
        establishedAt: baseline?.establishedAt ?? first.scope.clock(),
        taskWatermarks,
        ...(legacyFloorActionId === undefined ? {} : { legacyFloorActionId }),
      });
    }
    if (processingFailed)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "部分任务的原生改期需要后续轮次复核。",
        { gaps },
      );
    return gaps;

    async function processEvent({
      action,
      history,
      task,
      scope,
    }: {
      action: TaskDetail["actions"][number];
      history: ReturnType<typeof nativeDeadlineActions>[number]["history"];
      task: TaskDetail;
      scope: TaskDeadlineAdjustScope;
    }) {
      assertActive(scope);
      const existing = hub.findDeadlineChangeByZentaoAction(
        instanceId,
        action.id,
        deliveryMode,
      );
      if (
        deliveryMode === "dry-run" &&
        hub.findDeadlineChangeByZentaoAction(instanceId, action.id)?.source ===
          "bzt_workbench"
      )
        return true;
      if (
        existing &&
        (existing.source === "bzt_workbench" ||
          (existing.notifyState !== "pending" &&
            !hub
              .listDeadlineChangeNotifications(existing.requestId)
              .some(
                ({ reasonCode }) =>
                  reasonCode === "manager_authorization_unavailable",
              ) &&
            (existing.actionLinkState !== "needs_review" ||
              hub.listDeadlineChangeNotifications(existing.requestId).length >
                0)))
      )
        return true;

      const ambiguous = hub
        .listUnlinkedBztDeadlineChanges(instanceId, task.id)
        .some(
          (row) =>
            row.operatorAccount === action.actor &&
            row.oldDeadline === history.old &&
            row.newDeadline === history.new &&
            (row.previousMaxActionId === null ||
              action.id > row.previousMaxActionId),
        );
      const receipt =
        existing ??
        hub.recordDeadlineChange({
          instanceId,
          requestId: [actionPrefix, instanceId, action.id].join(":"),
          deliveryMode,
          taskId: task.id,
          operatorAccount: action.actor ?? "__unknown__",
          managerAccount: "__unrouted__",
          oldDeadline: history.old,
          newDeadline: history.new,
          reason: nativeDeadlineReason(action),
          changedAt: Math.max(0, action.date ?? 0),
          source: "zentao_native",
          zentaoActionId: action.id,
          actionLinkState: ambiguous ? "needs_review" : "linked",
          writeState: "confirmed",
          commentState: "skipped",
          notifyState: ambiguous ? "skipped" : "pending",
        }).row;
      hub.recordDeadlineChangeScope(receipt.requestId, task);
      if (receipt.actionLinkState === "needs_review") {
        hub.saveDeadlineChangeNotification({
          requestId: receipt.requestId,
          instanceId,
          taskId: receipt.taskId,
          managerAccount: null,
          recipientKey: "__review__",
          matchedRuleIds: [],
          state: "unrouted",
          reasonCode: "ambiguous_bzt_action_link",
        });
        return true;
      }
      if (deliveryMode === "send")
        options.cancelObsolete(instanceId, task.id, history.old);
      const result = await notifyManagers(scope, receipt, task);
      return !result.notifications.some(
        ({ state, reasonCode }) =>
          state === "pending" ||
          reasonCode === "manager_authorization_unavailable",
      );
    }
  }

  async function remediateDeadlineChangeNotifications(
    scope: TaskDeadlineAdjustScope,
    requestId: string,
    recipientKey?: string,
  ) {
    if (mode !== "send")
      throw new BztError("RULE_VIOLATION", "补救改期通知需要启用正式投递。");
    requireAdmin(scope);
    const receipt = hub.findDeadlineChangeByRequestId(requestId);
    if (!receipt || receipt.instanceId !== scope.instanceId)
      throw new BztError("NOT_FOUND", "未找到当前实例的任务改期记录。");
    if (
      receipt.deliveryMode !== "send" ||
      receipt.writeState !== "confirmed" ||
      (receipt.actionLinkState === "needs_review" &&
        receipt.source === "zentao_native")
    )
      throw new BztError("RULE_VIOLATION", "只能补救已经确认的任务改期。");
    try {
      return await options.coordinator.withTargets(
        scope.instanceHash,
        [{ type: "task", id: receipt.taskId }],
        async () => {
          if (
            receipt.source === "bzt_workbench" &&
            hasLaterConfirmedChange(receipt)
          )
            return summary(receipt);
          const boundary = {
            signal: scope.signal,
            isAuthorized: scope.isAuthorized,
          };
          const detail = await getTaskDetail(
            scope.client,
            receipt.taskId,
            boundary,
          );
          let task = await resolveTaskDetailProduct(
            scope.client,
            detail,
            boundary,
          );
          const directory = await freshManagerDirectory(
            scope,
            receipt,
            boundary.signal,
          );
          if (
            !(await notificationLeafAllowed(
              scope,
              scope,
              task,
              boundary.signal,
            ))
          )
            throw new BztError("PLAN_STALE", "父任务通知已关闭。");
          if (receipt.source === "zentao_native")
            task = await nativeProject(scope.instanceId, task, scope);
          requireAdmin(scope);
          if (
            receipt.source === "zentao_native"
              ? !matchesDeadlineChange(
                  await verifiedTaskActions(
                    scope.client,
                    task,
                    boundary,
                    (receipt.zentaoActionId ?? 1) - 1,
                  ),
                  receipt,
                ) ||
                options.authorizeAdjustmentNotice?.(receipt, task) === false
              : task.id !== receipt.taskId ||
                task.deleted ||
                task.assignedTo !== receipt.operatorAccount ||
                task.deadline !== receipt.newDeadline
          )
            throw new BztError(
              "PLAN_STALE",
              "当前任务和原改期记录不一致，无法安全补发。",
            );
          return notifyManagers(
            scope,
            receipt,
            task,
            true,
            recipientKey,
            directory,
          );
        },
        { signal: scope.signal },
      );
    } catch (error) {
      assertActive(scope);
      throw error;
    }
  }

  async function resolveDeadlineReview(
    scope: TaskDeadlineAdjustScope,
    input: DeadlineReviewInput,
  ) {
    if (mode !== "send")
      throw new BztError("RULE_VIOLATION", "原生改期结案需要启用正式投递。");
    requireAdmin(scope);
    const receipt = hub.findDeadlineChangeByRequestId(input.requestId);
    if (!receipt || receipt.instanceId !== scope.instanceId)
      throw new BztError("NOT_FOUND", "未找到当前实例的任务改期记录。");
    if (
      receipt.deliveryMode !== "send" ||
      receipt.source !== "zentao_native" ||
      receipt.actionLinkState !== "needs_review"
    )
      throw new BztError("RULE_VIOLATION", "当前改期记录不支持结案。");
    return options.coordinator.withTargets(
      scope.instanceHash,
      [{ type: "task", id: receipt.taskId }],
      async () => {
        requireAdmin(scope);
        if (input.resolution === "link_workbench")
          return summary(
            hub.resolveDeadlineReview(scope.instanceId, scope.account, input),
          );

        const boundary = {
          signal: scope.signal,
          isAuthorized: scope.isAuthorized,
        };
        const detail = await getTaskDetail(
          scope.client,
          receipt.taskId,
          boundary,
        );
        const task = await nativeProject(
          scope.instanceId,
          await resolveTaskDetailProduct(scope.client, detail, boundary),
          scope,
        );
        const directory = await freshManagerDirectory(
          scope,
          receipt,
          boundary.signal,
        );
        const allowed = await notificationLeafAllowed(
          scope,
          scope,
          task,
          scope.signal,
        );
        requireAdmin(scope);
        if (
          !allowed ||
          options.authorizeAdjustmentNotice?.(receipt, task) === false ||
          !matchesDeadlineChange(
            await verifiedTaskActions(
              scope.client,
              task,
              boundary,
              (receipt.zentaoActionId ?? 1) - 1,
            ),
            {
              ...receipt,
              actionLinkState: "linked",
            },
          )
        )
          throw new BztError("PLAN_STALE", "无法核对当前任务的原生改期证据。");
        const resolved = hub.resolveDeadlineReview(
          scope.instanceId,
          scope.account,
          input,
        );
        hub.recordDeadlineChangeScope(resolved.requestId, task);
        options.cancelObsolete(scope.instanceId, task.id, receipt.oldDeadline);
        return notifyManagers(
          scope,
          resolved,
          task,
          false,
          undefined,
          directory,
        );
      },
      { signal: scope.signal },
    );
  }

  async function confirmReadback(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    {
      signal,
      knownTask,
      requireAssignee = false,
    }: {
      signal?: AbortSignal;
      knownTask?: TaskDetail;
      requireAssignee?: boolean;
    },
  ) {
    const boundary = { signal, isAuthorized: scope.isAuthorized };
    let task: TaskDetail;
    try {
      task =
        knownTask ??
        (await getTaskDetail(scope.client, receipt.taskId, boundary));
      task = await verifiedTaskActions(
        scope.client,
        task,
        boundary,
        receipt.previousMaxActionId ?? 0,
      );
      if (
        task.id !== receipt.taskId ||
        task.deleted !== false ||
        task.deadline !== receipt.newDeadline ||
        (requireAssignee && task.assignedTo !== scope.account)
      )
        return;
    } catch {
      // 禅道未能提供确证，留待后续对账。
      return;
    }
    if (signal?.aborted || !scope.isAuthorized()) return;
    const resolved = await resolveTaskDetailProduct(
      scope.client,
      task,
      boundary,
    ).catch(() => task);
    if (signal?.aborted || !scope.isAuthorized()) return;
    const zentaoActionId = findTaskDeadlineWriteAction(
      resolved,
      receipt.operatorAccount,
      receipt.oldDeadline,
      receipt.newDeadline,
      receipt.previousMaxActionId,
    );
    const owner =
      zentaoActionId === null
        ? undefined
        : hub.findDeadlineChangeByZentaoAction(
            receipt.instanceId,
            zentaoActionId,
            "send",
          );
    const confirmed =
      zentaoActionId === null
        ? undefined
        : hub.claimNativeReviewActionForWorkbench(
            receipt.requestId,
            owner?.requestId,
            zentaoActionId,
            resolved,
          );
    if (!confirmed) {
      hub.updateDeadlineChange(receipt.requestId, {
        writeState: "unknown",
        actionLinkState: "needs_review",
        notifyState: "skipped",
      });
      return;
    }
    if (
      hub.hasLaterConfirmedDeadlineChange(
        receipt.instanceId,
        receipt.taskId,
        receipt.operatorAccount,
        receipt.newDeadline,
        receipt.changedAt,
        receipt.requestId,
      )
    ) {
      hub.finishDeadlineNotificationRouting(receipt.requestId);
      const skipped = hub.updateDeadlineChange(receipt.requestId, {
        notifyState: "skipped",
      });
      scope.invalidate();
      return summary(skipped ?? confirmed);
    }
    return finishConfirmedWorkbench(
      scope,
      confirmed,
      resolved,
      requireAssignee ? {} : undefined,
    );
  }

  async function reconcilePendingWorkbenchChanges(
    instanceId: string,
    scopes: readonly TaskDeadlineAdjustScope[],
  ) {
    const timer = AbortSignal.timeout(15_000);
    const operators = scopes.filter(
      (scope) =>
        scope.instanceId === instanceId &&
        !scope.backgroundRead &&
        isActive(scope) &&
        scope.isAccountAllowed?.() !== false,
    );
    for (const row of hub.listPendingWorkbenchDeadlineChanges(
      instanceId,
      operators.map(({ account }) => account),
    )) {
      if (timer.aborted) break;
      const scope =
        operators.find((reader) => reader.account === row.operatorAccount) ??
        scopes.find(
          (reader) =>
            reader.instanceId === instanceId &&
            reader.backgroundRead &&
            isActive(reader),
        );
      if (!scope) continue;
      const signal = scope.signal
        ? AbortSignal.any([timer, scope.signal])
        : timer;
      await options.coordinator
        .withTargets(
          scope.instanceHash,
          [{ type: "task", id: row.taskId }],
          async () => {
            const latest = hub.findDeadlineChangeByRequestId(row.requestId);
            if (latest?.writeState === "confirmed")
              await resumeConfirmedWorkbench({ ...scope, signal }, latest);
          },
          { signal },
        )
        .catch((error: unknown) => {
          if (!signal.aborted) throw error;
        });
    }
  }

  async function reconcileUnknown(
    scope: TaskDeadlineAdjustScope,
    tasks: readonly TaskDetail[],
  ): Promise<void> {
    const indexed = new Map(tasks.map((task) => [task.id, task]));
    const deadline = AbortSignal.timeout(15_000);
    const signal = scope.signal
      ? AbortSignal.any([deadline, scope.signal])
      : deadline;
    for (const row of hub.listDeadlineChangesForOperator(
      scope.instanceId,
      scope.account,
      1000,
      "unknown",
    )) {
      if (signal.aborted || !scope.isAuthorized()) break;
      try {
        await options.coordinator.withTargets(
          scope.instanceHash,
          [{ type: "task", id: row.taskId }],
          async () => {
            if (signal.aborted || !scope.isAuthorized()) return;
            // 与按提交编号复查走同一把任务锁，只有第一个确认者收尾。
            const latest = hub.findDeadlineChangeByRequestId(row.requestId);
            if (latest?.writeState === "unknown")
              await confirmReadback(scope, latest, {
                signal,
                knownTask: indexed.get(latest.taskId),
              });
          },
          { signal },
        );
      } catch (error) {
        if (signal.aborted) break;
        throw error;
      }
    }
  }

  async function change(
    scope: TaskDeadlineAdjustScope,
    raw: TaskDeadlineAdjustInput,
  ) {
    const parsed = taskDeadlineAdjustReplayInput.safeParse(raw);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "任务改期字段不合法。");
    const request = parsed.data;
    assertSafeNotificationData(request, scope.env);
    assertSafeTaskNotificationText(request.reason, scope.env);
    const boundary = { signal: scope.signal, isAuthorized: scope.isAuthorized };
    try {
      return await options.coordinator.withTargets(
        scope.instanceHash,
        [{ type: "task", id: request.taskId }],
        async () => {
          assertActive(scope);
          const existing = hub.findDeadlineChangeByRequestId(request.requestId);
          if (existing) {
            if (
              existing.instanceId !== scope.instanceId ||
              existing.operatorAccount !== scope.account ||
              existing.taskId !== request.taskId ||
              existing.newDeadline !== request.newDeadline ||
              existing.oldDeadline !== (request.expectedOldDeadline ?? "") ||
              existing.reason !== request.reason
            )
              throw new BztError(
                "PLAN_STALE",
                "提交编号已用于其他请求，请刷新后重试。",
              );
            if (existing.writeState === "failed") return summary(existing);
            if (existing.writeState === "confirmed")
              return resumeConfirmedWorkbench(scope, existing);
            const confirmed = await confirmReadback(scope, existing, {
              signal: scope.signal,
              requireAssignee: true,
            });
            if (confirmed) return confirmed;
            assertActive(scope);
            return (
              hub.updateDeadlineChange(request.requestId, {
                writeState: "unknown",
              }) ?? existing
            );
          }
          if (!taskDeadlineReason.safeParse(request.reason).success)
            throw new BztError("INVALID_INPUT", "任务改期字段不合法。");
          const detail = await getTaskDetail(
            scope.client,
            request.taskId,
            boundary,
          );
          assertTaskDeadlineChange(detail, scope.account, request);
          await authorizeTaskProduct(scope, detail);
          await verifyNotExecutionParent(scope, detail, boundary);
          const capability = await deadlineCapability(scope);
          let record: DeadlineChange | undefined;
          let current: TaskDetail | undefined;
          let write;
          try {
            write = await updateTaskDeadline(scope.client, request, {
              ...boundary,
              ...capability,
              isDispatchAuthorized: () =>
                scope.isAccountAllowed?.() !== false &&
                scope.canAdjustTask?.(current?.product) !== false,
              async beforeDispatch(detailBeforeWrite) {
                assertActive(scope);
                current = await authorizeTaskProduct(scope, detailBeforeWrite);
                await verifyNotExecutionParent(scope, current, boundary);
                assertActive(scope);
                const reservation = hub.recordDeadlineChange({
                  instanceId: scope.instanceId,
                  requestId: request.requestId,
                  taskId: request.taskId,
                  operatorAccount: scope.account,
                  managerAccount: "__unrouted__",
                  oldDeadline: detailBeforeWrite.deadline ?? "",
                  previousMaxActionId: detailBeforeWrite.actionsPresent
                    ? latestTaskActionId(detailBeforeWrite)
                    : null,
                  newDeadline: request.newDeadline,
                  reason: request.reason,
                  changedAt: scope.clock(),
                  writeState: "pending",
                  notifyState: "pending",
                });
                if (!reservation.created)
                  throw new BztError(
                    "PLAN_STALE",
                    "提交编号已占用，请刷新后重试。",
                  );
                record = reservation.row;
                hub.recordDeadlineChangeScope(request.requestId, current);
              },
            });
          } catch (error) {
            if (record)
              hub.updateDeadlineChange(record.requestId, {
                writeState: "failed",
                notifyState: "skipped",
              });
            throw error;
          }
          if (!record)
            throw new BztError("ZENTAO_UNAVAILABLE", "未能建立任务改期回执。");
          if (write.state === "confirmed")
            return finish(
              scope,
              record,
              await resolveTaskDetailProduct(
                scope.client,
                write.task,
                boundary,
                current?.execution === write.task.execution
                  ? current.product
                  : undefined,
              ).catch(() => write.task),
              write.zentaoActionId,
              { instanceVersion: capability.instanceVersion },
            );
          return (
            hub.updateDeadlineChange(record.requestId, {
              writeState: write.state,
              notifyState: "skipped",
            }) ?? record
          );
        },
        { signal: scope.signal },
      );
    } catch (error) {
      assertActive(scope);
      throw error;
    }
  }

  return {
    candidates,
    change,
    discoverNativeDeadlineChanges,
    revalidateAdjustment,
    remediateDeadlineChangeNotifications,
    resolveDeadlineReview,
    listDeadlineNotificationsForRemediation(scope: TaskDeadlineAdjustScope) {
      requireAdmin(scope);
      return hub.listDeadlineNotificationsForRemediation(scope.instanceId);
    },
  };
}
