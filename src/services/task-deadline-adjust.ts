import { assertCapabilityExecutable } from "../api/capabilities.ts";
import { getTaskDetail } from "../api/task.ts";
import {
  assertTaskDeadlineChange,
  assertTaskDeadlineEditable,
  updateTaskDeadline,
} from "../api/task-deadline-write.ts";
import type { WecomApplicationWithVisibility } from "../api/wecom-application.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import {
  notificationByteLimits,
  truncateNotificationText,
} from "../core/notification-contract.ts";
import { assertSafeNotificationData } from "../core/notification-privacy.ts";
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
  taskDeadlineTimeState,
  type TaskDeadlineScope,
} from "./task-deadline-notify.ts";
import type { TargetWriteCoordinator } from "./write-coordinator.ts";

export { taskDeadlineAdjustInput };

export interface TaskDeadlineAdjustScope extends TaskDeadlineScope {
  readonly instanceHash: string;
  readonly invalidate: () => void;
}

interface Options {
  readonly hub: NotificationHub;
  readonly identities: WecomIdentityResolver;
  readonly channel: Pick<
    WecomApplicationWithVisibility,
    "checkRecipientVisible"
  >;
  readonly mode: "off" | "dry-run" | "send";
  readonly coordinator: TargetWriteCoordinator;
  readonly cancelObsolete: (
    instanceId: string,
    taskId: number,
    oldDeadline: string,
  ) => void;
  readonly capabilityGuard?: () => void;
}

function assertActive(scope: TaskDeadlineAdjustScope): void {
  if (scope.signal?.aborted || !scope.isAuthorized())
    throw new BztError("AUTH_FAILED", "本次会话已结束。");
}

export function createTaskDeadlineAdjustService(options: Options) {
  const { hub, identities, mode, channel } = options;
  const guard =
    options.capabilityGuard ??
    (() => assertCapabilityExecutable("task.deadline.update"));

  function manager(
    scope: TaskDeadlineAdjustScope,
    task: TaskDetail,
  ): { account: string; wecomUserId: string } | { reasonCode: string } {
    const route = resolveTaskDeadlineManager(task, scope.team);
    if ("reasonCode" in route) return route;
    if (mode === "off") return { reasonCode: "notification_disabled" as const };
    const identity = identities.resolve(scope.instanceId, route.account);
    if (identity.status !== "approved")
      return { reasonCode: "manager_mapping_missing" as const };
    return {
      account: route.account,
      wecomUserId: identity.mapping.wecomUserId,
    };
  }

  const readinessMessages: Readonly<Record<string, string>> = {
    manager_not_configured: "未配置任务对应的主管，请联系管理员配置。",
    manager_ambiguous: "找到多个可能的主管，请联系管理员明确任务归属。",
    manager_mapping_missing: "主管尚未配置已审批的企微账号映射，请联系管理员。",
    notification_disabled: "主管通知未启用，请联系管理员。",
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
      if (!blockedReason && !("reasonCode" in route) && mode === "send") {
        const previous =
          visibility.get(route.wecomUserId) ??
          visibleManager(scope, route.wecomUserId, visibilityDeadline);
        visibility.set(route.wecomUserId, previous);
        const verdict = await previous;
        if (!verdict.visible) managerReasonCode = verdict.reasonCode;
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
    let writeAvailable = true;
    try {
      guard();
    } catch {
      writeAvailable = false;
    }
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
      if (!scope.isAuthorized())
        throw new BztError("AUTH_FAILED", "本次会话已结束。");
      if (
        record.objectType !== "task" ||
        record.objectId !== receipt.taskId ||
        record.instanceId !== receipt.instanceId ||
        record.recipientAccount !== receipt.managerAccount ||
        record.eventVersion !== receipt.requestId ||
        receipt.operatorAccount !== scope.account ||
        receipt.writeState !== "confirmed"
      )
        return { valid: false, reasonCode: "scope_changed" };
      let detail: TaskDetail;
      try {
        detail = await getTaskDetail(scope.client, receipt.taskId, {
          signal: scope.signal
            ? AbortSignal.any([signal, scope.signal])
            : signal,
          isAuthorized: scope.isAuthorized,
        });
      } catch (error) {
        if (
          error instanceof BztError &&
          ["PERMISSION_DENIED", "NOT_FOUND"].includes(error.code)
        )
          return { valid: false, reasonCode: "acl_denied" };
        throw error;
      }
      const route = manager(scope, detail);
      if (
        detail.id !== receipt.taskId ||
        detail.deleted !== false ||
        detail.assignedTo !== scope.account ||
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
    if (!scope.isAuthorized() || mode === "off")
      return (
        hub.updateDeadlineChange(receipt.requestId, {
          notifyState: "skipped",
        }) ?? confirmed
      );
    const prefix = [
      "任务截止日期已调整",
      "任务 #" + task.id + " " + safeTaskNotificationText(task.name, scope.env),
      "产品 #" +
        (task.product ?? "未指定") +
        "，模块 #" +
        (task.module ?? "未指定"),
      "操作人 " + safeTaskNotificationText(scope.account, scope.env),
      "截止日期 " +
        (receipt.oldDeadline || "未设置") +
        " → " +
        receipt.newDeadline,
      "原因 ",
    ].join("\n");
    const suffix =
      "\n变更时间 " +
      new Intl.DateTimeFormat("zh-CN", {
        timeZone: scope.timezone,
        dateStyle: "short",
        timeStyle: "medium",
        hourCycle: "h23",
      }).format(receipt.changedAt);
    const reason =
      safeTaskNotificationText(receipt.reason, scope.env) ===
      "详情请在工作台查看"
        ? "详情请在工作台查看"
        : receipt.reason;
    const content =
      prefix +
      truncateNotificationText(
        reason,
        notificationByteLimits.text - Buffer.byteLength(prefix + suffix),
      ) +
      suffix;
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
        message: { type: "text", content },
        quietHoursPolicy: "immediate",
        mode,
      },
      {
        revalidate: revalidateAdjustment(scope, confirmed),
        signal: scope.signal,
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
    let task: TaskDetail;
    try {
      task =
        knownTask ??
        (await getTaskDetail(scope.client, receipt.taskId, {
          signal,
          isAuthorized: scope.isAuthorized,
        }));
    } catch {
      // 禅道未能提供确证，留待后续对账。
      return;
    }
    if (
      signal?.aborted ||
      !scope.isAuthorized() ||
      task.id !== receipt.taskId ||
      task.deleted !== false ||
      task.deadline !== receipt.newDeadline ||
      (requireAssignee && task.assignedTo !== scope.account)
    )
      return;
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
        const task = await getTaskDetail(
          scope.client,
          request.taskId,
          boundary,
        );
        assertTaskDeadlineChange(task, scope.account, request);
        guard();
        const route = manager(scope, task);
        if ("reasonCode" in route) throw readinessError(route.reasonCode);
        if (mode === "send") {
          const visibility = await visibleManager(scope, route.wecomUserId);
          if (!visibility.visible)
            throw readinessError(visibility.reasonCode, visibility.retryable);
        }

        let record: DeadlineChange | undefined;
        let write;
        try {
          write = await updateTaskDeadline(scope.client, request, {
            ...boundary,
            capabilityGuard: guard,
            beforeDispatch(current) {
              assertActive(scope);
              const latest = manager(scope, current);
              if (
                !("account" in latest) ||
                latest.account !== route.account ||
                latest.wecomUserId !== route.wecomUserId
              )
                throw new BztError(
                  "PLAN_STALE",
                  "任务主管已变化，请刷新后重新提交。",
                );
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
          return finish(scope, record, write.task);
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
