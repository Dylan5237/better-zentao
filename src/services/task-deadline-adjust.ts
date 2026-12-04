import { assertCapabilityExecutable } from "../api/capabilities.ts";
import { getInstanceConfig } from "../api/org.ts";
import { getTaskDetail } from "../api/task.ts";
import {
  assertTaskDeadlineChange,
  assertTaskDeadlineEditable,
  updateTaskDeadline,
} from "../api/task-deadline-write.ts";
import type { WecomApplicationWithVisibility } from "../api/wecom-application.ts";
import { checkZentaoVersion } from "../core/config.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import {
  formatNotificationDateTime,
  notificationByteLimits,
  truncateNotificationText,
  type NotificationMessage,
} from "../core/notification-contract.ts";
import {
  assertSafeNotificationData,
  sanitizeNotificationInlineText,
} from "../core/notification-privacy.ts";
import type { TaskDeadlineManagerAuthorization } from "../core/server-config.ts";
import {
  taskDeadlineAdjustInput,
  type TaskDeadlineAdjustInput,
} from "../core/task-deadline.ts";
import type { WecomIdentityResolver } from "../core/wecom-identity.ts";
import { resolveTaskDeadlineManager } from "../domain/manager-routing.ts";
import type {
  DeadlineChange,
  NotificationHub,
  RevalidateDelivery,
} from "./notification-hub.ts";
import {
  assertSafeTaskNotificationText,
  safeTaskNotificationText,
  scanResponsibleTasks,
  taskNotificationProductLabel,
  taskDeadlineTimeState,
  type TaskDeadlineScope,
} from "./task-deadline-notify.ts";
import { resolveTaskDetailProduct } from "./task-product.ts";
import type { TargetWriteCoordinator } from "./write-coordinator.ts";

export { taskDeadlineAdjustInput };

export interface TaskDeadlineAdjustScope extends TaskDeadlineScope {
  readonly instanceHash: string;
  readonly invalidate: () => void;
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
  readonly authorizedManagers?: readonly TaskDeadlineManagerAuthorization[];
  readonly coordinator: TargetWriteCoordinator;
  readonly cancelObsolete: (
    instanceId: string,
    taskId: number,
    oldDeadline: string,
  ) => void;
  readonly capabilityGuard?: () => void;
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
  const scopeLabel = [product, module].filter(Boolean).join(" / ") || "未指定";
  const safeOperator = safeTaskNotificationText(scope.account, scope.env);
  const changedAt = formatNotificationDateTime(
    receipt.changedAt,
    scope.timezone,
  );
  const prefix = `**【任务改期】截止日期已调整**\n> 任务：#${task.id} `;
  const details = `\n> 归属：${scopeLabel}\n> 截止日：${receipt.oldDeadline || "未设置"} → <font color="warning">${receipt.newDeadline}</font>\n> 原因：`;
  const suffix = `\n<font color="comment">操作人：${safeOperator} · ${changedAt}</font>`;
  const available =
    notificationByteLimits.text - Buffer.byteLength(prefix + details + suffix);
  const name = truncateNotificationText(
    safeTaskNotificationText(task.name, scope.env),
    available,
  );
  const reason = truncateNotificationText(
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

export function createTaskDeadlineAdjustService(options: Options) {
  const { hub, identities, mode, channel } = options;

  async function deadlineCapability(scope: TaskDeadlineAdjustScope) {
    if (options.capabilityGuard) {
      options.capabilityGuard();
      return { capabilityGuard: options.capabilityGuard };
    }
    const instance = await getInstanceConfig(scope.client, {
      signal: scope.signal,
      isAuthorized: scope.isAuthorized,
    });
    const instanceVersion = checkZentaoVersion(instance).ok
      ? instance.version
      : "unverified";
    assertCapabilityExecutable("task.deadline.update", { instanceVersion });
    return { instanceVersion };
  }

  function manager(
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
  ): { account: string; wecomUserId: string } | { reasonCode: string } {
    if (mode === "off") return { reasonCode: "notification_disabled" };
    if (mode === "dry-run") return { reasonCode: "manager_notify_not_live" };
    if (typeof task.product !== "number")
      return { reasonCode: "manager_authorization_unverified" };
    const route = resolveTaskDeadlineManager(task, scope.team);
    if ("reasonCode" in route) return route;
    const identity = identities.resolve(scope.instanceId, route.account);
    if (identity.status !== "approved")
      return { reasonCode: "manager_mapping_missing" as const };
    return {
      account: route.account,
      wecomUserId: identity.mapping.wecomUserId,
    };
  }

  const managerAuthorizationUnverified =
    "主管当前未登录工作台且缺少该产品的管理员显式授权，无法核验通知权限。";
  const readinessMessages: Readonly<Record<string, string>> = {
    manager_not_configured: "未配置任务对应的主管，请联系管理员配置。",
    manager_ambiguous: "找到多个可能的主管，请联系管理员明确任务归属。",
    manager_mapping_missing: "主管尚未配置已审批的企微账号映射，请联系管理员。",
    notification_disabled: "主管通知未启用，请联系管理员。",
    manager_notify_not_live:
      "当前任务通知未开启真实发送（send），禁止提交真实改期。",
    manager_acl_denied: "主管在禅道无权查看该任务，已拦截改期。",
    manager_authorization_unverified: managerAuthorizationUnverified,
    manager_authorization_unavailable:
      "暂时无法核验主管在禅道的任务权限，请稍后重试。",
    not_visible: "主管不在禅道企微应用的可见范围内，请联系管理员。",
    invalid_user: "主管的企微成员不可用，请联系管理员。",
    app_config_missing: "企微应用配置缺失，请联系管理员。",
  };

  function readinessError(reasonCode: string, retryable = false): BztError {
    return new BztError(
      retryable ? "ZENTAO_UNAVAILABLE" : "RULE_VIOLATION",
      readinessMessages[reasonCode] ?? "暂时无法核验主管在企微应用中的可见性。",
      { reasonCode },
    );
  }

  function visibleManager(
    scope: TaskDeadlineAdjustScope,
    recipient: string,
    timeout = AbortSignal.timeout(15_000),
  ) {
    const signal = scope.signal
      ? AbortSignal.any([scope.signal, timeout])
      : timeout;
    return channel.checkRecipientVisible(recipient, signal);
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
      throw readinessError("manager_authorization_unavailable", true);
    }
  }

  async function verifyManagerAuthorization(
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
    managerAccount: string,
    signal = scope.signal,
  ): Promise<
    | { allowed: true; session?: ManagerScope }
    | {
        allowed: false;
        reasonCode: "manager_acl_denied" | "manager_authorization_unverified";
      }
  > {
    const session = onlineManager(scope.instanceId, managerAccount);
    if (session) {
      const detail = await readManagerTask(session, task.id, signal);
      return typeof task.product === "number" &&
        detail?.product === task.product
        ? { allowed: true, session }
        : { allowed: false, reasonCode: "manager_acl_denied" };
    }
    return hasProductGrant(scope.instanceId, managerAccount, task.product)
      ? { allowed: true }
      : { allowed: false, reasonCode: "manager_authorization_unverified" };
  }

  async function candidates(scope: TaskDeadlineAdjustScope) {
    const scan = await scanResponsibleTasks(scope);
    assertActive(scope);
    await reconcileUnknown(scope, scan.tasks);
    assertActive(scope);
    const visibility = new Map<string, ReturnType<typeof visibleManager>>();
    const visibilityDeadline = AbortSignal.timeout(15_000);
    const tasks = [];
    for (const task of scan.tasks) {
      let blockedReason: string | undefined;
      try {
        assertTaskDeadlineEditable(task, scope.account);
      } catch (error) {
        blockedReason =
          error instanceof BztError && error.code === "CAPABILITY_UNVERIFIED"
            ? "multi_person_blocked"
            : "task_not_actionable";
      }
      if (blockedReason === "task_not_actionable") continue;
      const route = manager(scope, task);
      const managerAccount = "account" in route ? route.account : undefined;
      let managerReasonCode =
        "reasonCode" in route ? route.reasonCode : undefined;
      if (!blockedReason && !("reasonCode" in route)) {
        try {
          const proof = await verifyManagerAuthorization(
            scope,
            task,
            route.account,
            AbortSignal.any(
              scope.signal
                ? [scope.signal, visibilityDeadline]
                : [visibilityDeadline],
            ),
          );
          if (!proof.allowed) managerReasonCode = proof.reasonCode;
        } catch {
          managerReasonCode = "manager_authorization_unavailable";
        }
        if (!managerReasonCode) {
          const previous =
            visibility.get(route.wecomUserId) ??
            visibleManager(scope, route.wecomUserId, visibilityDeadline);
          visibility.set(route.wecomUserId, previous);
          const verdict = await previous;
          if (!verdict.visible) managerReasonCode = verdict.reasonCode;
        }
      }
      assertActive(scope);
      tasks.push({
        id: task.id,
        name: task.name,
        product: task.product ?? null,
        module: task.module ?? null,
        status: task.status,
        deadline: task.deadline,
        estStarted: task.estStarted,
        lastEditedDate: task.lastEditedDate ?? undefined,
        managerAccount,
        managerReasonCode,
        blockedReason,
        timeState: taskDeadlineTimeState(task, scope),
      });
    }
    let writeAvailable = mode === "send";
    if (writeAvailable) {
      try {
        await deadlineCapability(scope);
      } catch {
        writeAvailable = false;
      }
    }
    assertActive(scope);
    return {
      tasks,
      completeness: scan.completeness,
      gaps: scan.gaps,
      writeAvailable,
      recent: hub
        .listDeadlineChangesForOperator(scope.instanceId, scope.account, 20)
        .map(
          ({
            requestId,
            taskId,
            oldDeadline,
            newDeadline,
            reason,
            writeState,
            notifyState,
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
              notifyState,
              changedAt,
            };
          },
        ),
    };
  }

  function revalidateAdjustment(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
  ): RevalidateDelivery {
    return async (record, signal) => {
      if (
        record.objectType !== "task" ||
        record.objectId !== receipt.taskId ||
        record.instanceId !== receipt.instanceId ||
        record.recipientAccount !== receipt.managerAccount ||
        record.eventVersion !== receipt.requestId ||
        receipt.instanceId !== scope.instanceId ||
        receipt.writeState !== "confirmed"
      )
        return { valid: false, reasonCode: "scope_changed" };
      const reader = onlineManager(receipt.instanceId, receipt.managerAccount);
      let detail: TaskDetail | undefined;
      if (reader) {
        detail = await readManagerTask(reader, receipt.taskId, signal);
        if (!detail) return { valid: false, reasonCode: "manager_acl_denied" };
      } else {
        if (scope.account !== receipt.operatorAccount || !isActive(scope))
          throw new BztError(
            "AUTH_FAILED",
            "等待主管或改期操作人的有效会话复核。",
          );
        const boundary = {
          signal: scope.signal
            ? AbortSignal.any([signal, scope.signal])
            : signal,
          isAuthorized: scope.isAuthorized,
        };
        try {
          detail = await getTaskDetail(scope.client, receipt.taskId, boundary);
          if (detail.id !== receipt.taskId || detail.deleted !== false)
            return { valid: false, reasonCode: "manager_or_deadline_changed" };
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
            throw new BztError(
              "AUTH_FAILED",
              "操作人无法复核任务，等待主管会话。",
            );
          throw error;
        }
        // 主管在操作人读取期间上线时，以主管会话的 ACL 为准。
        const proof = await verifyManagerAuthorization(
          scope,
          detail,
          receipt.managerAccount,
          signal,
        );
        if (!proof.allowed) {
          if (proof.reasonCode === "manager_acl_denied")
            return { valid: false, reasonCode: proof.reasonCode };
          throw new BztError("AUTH_FAILED", managerAuthorizationUnverified);
        }
      }
      const route = manager(scope, detail);
      if (
        detail.id !== receipt.taskId ||
        detail.deleted !== false ||
        detail.assignedTo !== receipt.operatorAccount ||
        detail.deadline !== receipt.newDeadline ||
        !("account" in route) ||
        route.account !== receipt.managerAccount
      )
        return { valid: false, reasonCode: "manager_or_deadline_changed" };
      return { valid: true };
    };
  }

  async function finish(
    scope: TaskDeadlineAdjustScope,
    receipt: DeadlineChange,
    task: TaskDetail,
  ): Promise<DeadlineChange> {
    const confirmed =
      hub.updateDeadlineChange(receipt.requestId, {
        writeState: "confirmed",
      }) ?? receipt;
    options.cancelObsolete(scope.instanceId, task.id, receipt.oldDeadline);
    scope.invalidate();
    if (mode !== "send")
      return (
        hub.updateDeadlineChange(receipt.requestId, {
          notifyState: "skipped",
        }) ?? confirmed
      );
    const dispatched = await hub.enqueueAndDeliver(
      {
        instanceId: scope.instanceId,
        recipientAccount: receipt.managerAccount,
        dedupeKey: [
          "deadline-change",
          receipt.requestId,
          task.id,
          receipt.managerAccount,
        ].join(":"),
        scenario: "task_deadline_changed",
        objectType: "task",
        objectId: task.id,
        eventVersion: receipt.requestId,
        message: buildTaskDeadlineChangedMessage(task, receipt, scope),
        quietHoursPolicy: "immediate",
        mode,
      },
      {
        revalidate: revalidateAdjustment(scope, confirmed),
        // 已确认的写入须保留待发项，退出的操作人会话不能用于复核。
        signal: isActive(scope) ? scope.signal : undefined,
      },
    );
    const notifyState =
      dispatched.state === "sending" ? "pending" : dispatched.state;
    return (
      hub.updateDeadlineChange(receipt.requestId, {
        notifyState,
        outboxId: dispatched.outboxId,
      }) ?? confirmed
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
  ): Promise<DeadlineChange | undefined> {
    const boundary = { signal, isAuthorized: scope.isAuthorized };
    let task: TaskDetail;
    try {
      task =
        knownTask ??
        (await getTaskDetail(scope.client, receipt.taskId, boundary));
      if (
        task.id !== receipt.taskId ||
        task.deleted !== false ||
        task.deadline !== receipt.newDeadline ||
        (requireAssignee && task.assignedTo !== scope.account)
      )
        return;
      task = await resolveTaskDetailProduct(scope.client, task, boundary);
    } catch {
      // 禅道未能提供确证，留待后续对账。
      return;
    }
    if (signal?.aborted || !scope.isAuthorized()) return;
    return finish(scope, receipt, task);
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
      );
    }
  }

  async function change(
    scope: TaskDeadlineAdjustScope,
    raw: TaskDeadlineAdjustInput,
  ): Promise<DeadlineChange> {
    const parsed = taskDeadlineAdjustInput.safeParse(raw);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "任务改期字段不合法。");
    const request = parsed.data;
    assertSafeNotificationData(request, scope.env);
    assertSafeTaskNotificationText(request.reason, scope.env);
    const boundary = { signal: scope.signal, isAuthorized: scope.isAuthorized };
    return options.coordinator.withTargets(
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
          if (
            existing.writeState === "confirmed" ||
            existing.writeState === "failed"
          )
            return existing;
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
        const detail = await getTaskDetail(
          scope.client,
          request.taskId,
          boundary,
        );
        assertTaskDeadlineChange(detail, scope.account, request);
        const capability = await deadlineCapability(scope);
        const task = await resolveTaskDetailProduct(
          scope.client,
          detail,
          boundary,
        );
        const route = manager(scope, task);
        if ("reasonCode" in route) throw readinessError(route.reasonCode);
        const visibility = await visibleManager(scope, route.wecomUserId);
        if (!visibility.visible)
          throw readinessError(visibility.reasonCode, visibility.retryable);
        let record: DeadlineChange | undefined;
        let managerSession: ManagerScope | undefined;
        let write;
        try {
          write = await updateTaskDeadline(scope.client, request, {
            ...boundary,
            ...capability,
            isDispatchAuthorized: () =>
              managerSession
                ? isActive(managerSession)
                : !onlineManager(scope.instanceId, route.account),
            async beforeDispatch(detailBeforeWrite) {
              assertActive(scope);
              const current = await resolveTaskDetailProduct(
                scope.client,
                detailBeforeWrite,
                boundary,
              );
              const latest = manager(scope, current);
              if (
                current.product !== task.product ||
                !("account" in latest) ||
                latest.account !== route.account ||
                latest.wecomUserId !== route.wecomUserId
              )
                throw new BztError(
                  "PLAN_STALE",
                  "任务产品或主管已变化，请刷新后重新提交。",
                );
              const proof = await verifyManagerAuthorization(
                scope,
                current,
                latest.account,
              );
              if (!proof.allowed) throw readinessError(proof.reasonCode);
              assertActive(scope);
              managerSession = proof.session;
              const reservation = hub.recordDeadlineChange({
                instanceId: scope.instanceId,
                requestId: request.requestId,
                taskId: request.taskId,
                operatorAccount: scope.account,
                managerAccount: route.account,
                oldDeadline: current.deadline ?? "",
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
              task.product,
            ),
          );
        return (
          hub.updateDeadlineChange(record.requestId, {
            writeState: write.state,
            notifyState: "skipped",
          }) ?? record
        );
      },
    );
  }

  return { candidates, change, revalidateAdjustment };
}
