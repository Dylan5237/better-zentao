import type { DeadlineReviewInput } from "../core/task-deadline.ts";
import { z } from "zod";
import type {
  WecomApplicationChannel,
  WecomDeliveryResult,
} from "../api/wecom-application.ts";
import { untilAbort } from "../core/abort.ts";
import { isInQuietHours, nextQuietHoursEndMs } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import { assertNoConfigCredentials, type ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { writeServerEvent } from "../core/logger.ts";
import { assertSafeNotificationData } from "../core/notification-privacy.ts";
import {
  notificationMessageSchema,
  notificationModeSchema,
  notificationReasonCodeSchema,
  notificationScenarioSchema,
  quietHoursPolicySchema,
  quietHoursSchema,
  type NotificationMessage,
} from "../core/notification-contract.ts";
import {
  deliveryRecordSchema,
  openNotificationStore,
  type DeadlineChange,
  type DeadlineChangeInput,
  type DeadlineChangePatch,
  type DeadlineNotification,
  type DeadlineNotificationInput,
  type DeadlineRemediation,
  type NotificationState,
  type OutboxRow,
} from "../core/store/notification-store.ts";
import {
  wecomUserIdSchema,
  type WecomIdentityResolver,
  type WecomIdentityResolution,
} from "../core/wecom-identity.ts";

export type {
  NotificationMessage,
  NotificationState,
  DeadlineChange,
  DeadlineChangeInput,
  DeadlineChangePatch,
  DeadlineNotification,
};
export type NotificationScenario = z.infer<typeof notificationScenarioSchema>;
export type NotificationDeliveryRecord = Readonly<
  z.infer<typeof deliveryRecordSchema>
>;

export type NotificationRequest = NotificationDeliveryRecord & {
  readonly dedupeKey: string;
  readonly message: NotificationMessage;
  readonly quietHoursPolicy?: "defer" | "immediate" | "skip";
  readonly quietHours?: readonly [string, string];
  readonly mode: "dry-run" | "send";
  readonly maxAttempts?: number;
};

export type RevalidateDelivery = (
  record: NotificationDeliveryRecord,
  signal: AbortSignal,
) => Promise<
  | { valid: true; message?: NotificationMessage }
  | { valid: false; reasonCode: string }
>;

export interface NotificationDeliveryResult {
  readonly state: NotificationState;
  readonly reasonCode?: string;
  readonly outboxId?: number;
  readonly attemptCount?: number;
  readonly nextAttemptAt?: number;
}

export interface NotificationDeliveryOptions {
  readonly signal?: AbortSignal;
  readonly revalidate?: RevalidateDelivery;
}

export interface FlushPendingOptions extends NotificationDeliveryOptions {
  readonly limit?: number;
  readonly scenarios?: readonly NotificationScenario[];
  readonly instanceId?: string;
  readonly mode?: NotificationRequest["mode"];
}

export interface NotificationHub {
  enqueueAndDeliver(
    request: NotificationRequest,
    options?: NotificationDeliveryOptions,
  ): Promise<NotificationDeliveryResult>;
  flushPending(
    options: FlushPendingOptions,
  ): Promise<NotificationDeliveryResult[]>;
  cancelPendingForRecipient(
    instanceId: string,
    account: string,
    reasonCode: string,
  ): number;
  cancelPendingForObject(
    instanceId: string,
    objectType: NotificationDeliveryRecord["objectType"],
    objectId: number,
    reasonCode: string,
  ): number;
  getBaseline<T>(scopeKey: string, schema: z.ZodType<T>): T | undefined;
  saveBaseline(scopeKey: string, data: unknown): void;
  recordDeadlineChange(input: DeadlineChangeInput): {
    created: boolean;
    row: DeadlineChange;
  };
  findDeadlineChangeByRequestId(requestId: string): DeadlineChange | undefined;
  findDeadlineChangeByZentaoAction(
    instanceId: string,
    actionId: number,
    deliveryMode?: DeadlineChange["deliveryMode"],
  ): DeadlineChange | undefined;
  hasNativeDeadlineCoverage(
    instanceId: string,
    taskId: number,
    mode: DeadlineChange["deliveryMode"],
  ): boolean;
  claimNativeReviewActionForWorkbench: ReturnType<
    typeof openNotificationStore
  >["claimNativeReviewActionForWorkbench"];
  listUnlinkedBztDeadlineChanges(
    instanceId: string,
    taskId: number,
  ): DeadlineChange[];
  updateDeadlineChange(
    requestId: string,
    patch: DeadlineChangePatch,
  ): DeadlineChange | undefined;
  resolveDeadlineReview(
    instanceId: string,
    actor: string,
    input: DeadlineReviewInput,
  ): DeadlineChange;
  claimDeadlineComment: ReturnType<
    typeof openNotificationStore
  >["claimDeadlineComment"];
  listDeadlineChangesForOperator(
    instanceId: string,
    operatorAccount: string,
    limit?: number,
    writeState?: "unknown",
  ): DeadlineChange[];
  listPendingWorkbenchDeadlineChanges: ReturnType<
    typeof openNotificationStore
  >["listPendingWorkbenchDeadlineChanges"];
  listDeadlineChangeNotifications(requestId: string): DeadlineNotification[];
  listDeadlineNotificationsForRemediation(
    instanceId: string,
    limit?: number,
  ): DeadlineRemediation[];
  saveDeadlineChangeNotification(input: DeadlineNotificationInput): void;
  finishDeadlineNotificationRouting(requestId: string): void;
  retryFailedDeadlineNotification(
    request: NotificationRequest,
    options: NotificationDeliveryOptions,
  ): Promise<NotificationDeliveryResult>;
  findDelivery(
    mode: NotificationRequest["mode"],
    dedupeKey: string,
  ): NotificationDeliveryResult | undefined;
  summary(
    instanceId?: string,
    account?: string,
  ): Record<NotificationState, number>;
  listOutbox: ReturnType<typeof openNotificationStore>["listOutbox"];
  recordOutboxReview: ReturnType<
    typeof openNotificationStore
  >["recordOutboxReview"];
  recordDeadlineChangeScope: ReturnType<
    typeof openNotificationStore
  >["recordDeadlineChangeScope"];
  listDeadlineChangeProducts: ReturnType<
    typeof openNotificationStore
  >["listDeadlineChangeProducts"];
  hasLaterConfirmedDeadlineChange: ReturnType<
    typeof openNotificationStore
  >["hasLaterConfirmedDeadlineChange"];
  hasLaterConfirmedTaskChange: ReturnType<
    typeof openNotificationStore
  >["hasLaterConfirmedTaskChange"];
  mappingStatus(
    instanceId: string,
    account: string,
  ): WecomIdentityResolution["status"];
  mappingMatches(
    instanceId: string,
    account: string,
    wecomUserId: string,
  ): boolean;
  deliveryResult(outboxId: number): NotificationDeliveryResult | undefined;
  close(): void;
}

export interface NotificationHubOptions {
  readonly dataDir: string;
  readonly clock: Clock;
  readonly identityResolver: WecomIdentityResolver;
  readonly channel?: WecomApplicationChannel;
  readonly timezone?: string;
  readonly quietHours?: readonly [string, string];
  readonly logSink?: (line: string) => void;
  readonly env?: ConfigEnv;
  readonly grantFingerprint?: (
    record: NotificationDeliveryRecord,
  ) => string | undefined;
  readonly alwaysRevalidateBeforeDispatch?: (
    record: NotificationDeliveryRecord,
  ) => boolean;
  readonly sendQuotaLimit?: (instanceId: string) => number | undefined;
  readonly onRecipientPendingCancelled?: (
    instanceId: string,
    recipientAccount: string,
  ) => void;
}

const requestSchema = deliveryRecordSchema
  .extend({
    dedupeKey: z
      .string()
      .min(1)
      .max(500)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    message: notificationMessageSchema,
    quietHoursPolicy: quietHoursPolicySchema.default("defer"),
    quietHours: quietHoursSchema.optional(),
    mode: notificationModeSchema,
    maxAttempts: z.int().min(1).max(20).default(3),
  })
  .refine(
    ({ scenario, objectType, objectId }) =>
      scenario.startsWith(objectType + "_") &&
      (scenario === "task_daily_digest" ? objectId === 0 : objectId > 0),
  );

const revalidationSchema = z.discriminatedUnion("valid", [
  z.strictObject({
    valid: z.literal(true),
    message: notificationMessageSchema.optional(),
  }),
  z.strictObject({ valid: z.literal(false), reasonCode: z.string() }),
]);

const retryBaseMs = 60_000;
const revalidationPauseMs = 60_000;
const maximumBackoffMs = 60 * 60_000;

function deliveryFields(
  record: NotificationDeliveryRecord,
): NotificationDeliveryRecord {
  const {
    scenario,
    instanceId,
    recipientAccount,
    objectType,
    objectId,
    eventVersion,
  } = record;
  return {
    scenario,
    instanceId,
    recipientAccount,
    objectType,
    objectId,
    eventVersion,
  };
}

function resultOf(row: OutboxRow): NotificationDeliveryResult {
  return {
    state: row.state,
    outboxId: row.id,
    attemptCount: row.attemptCount,
    ...(row.reasonCode === null ? {} : { reasonCode: row.reasonCode }),
    ...(row.state === "pending" ? { nextAttemptAt: row.nextAttemptAt } : {}),
  };
}

export function createNotificationHub(
  options: NotificationHubOptions,
): NotificationHub {
  const {
    clock,
    identityResolver,
    channel,
    timezone = "Asia/Shanghai",
    quietHours,
    env,
    logSink,
  } = options;
  const store = openNotificationStore(options);
  const stopping = new AbortController();
  let active = 0;

  function audit(
    record: NotificationDeliveryRecord,
    result: NotificationDeliveryResult,
  ): NotificationDeliveryResult {
    try {
      writeServerEvent(
        {
          event: "notification",
          scenario: record.scenario,
          instanceId: record.instanceId,
          objectType: record.objectType,
          objectId: record.objectId,
          state: result.state,
          reasonCode: result.reasonCode,
        },
        logSink,
        env,
      );
    } catch {
      // 已落库的回执不会因审计写入失败而丢失。
    }
    return result;
  }

  function safeReason(raw: string, fallback: string): string {
    try {
      assertNoConfigCredentials(raw, env);
      return notificationReasonCodeSchema.safeParse(raw).data ?? fallback;
    } catch {
      return fallback;
    }
  }

  function rejectRequest(
    request: NotificationRequest,
    reasonCode: "invalid_fields" | "unsafe_content",
  ): NotificationDeliveryResult {
    try {
      writeServerEvent(
        {
          event: "notification_rejected",
          status: "invalid_request",
          reasonCode,
          scenario: notificationScenarioSchema.safeParse(request?.scenario)
            .data,
          objectId: z.int().positive().safeParse(request?.objectId).data,
        },
        logSink,
        env,
      );
    } catch {
      // 拒绝通知不依赖审计输出是否可用。
    }
    return { state: "failed", reasonCode: "invalid_request" };
  }

  function quietEnd(
    time: number,
    policy: NonNullable<NotificationRequest["quietHoursPolicy"]>,
    hours = quietHours,
  ): number | undefined {
    if (
      policy === "immediate" ||
      !hours ||
      !isInQuietHours(time, timezone, hours)
    )
      return undefined;
    return nextQuietHoursEndMs(time, timezone, hours);
  }

  function recipient(record: NotificationDeliveryRecord) {
    const identity = identityResolver.resolve(
      record.instanceId,
      record.recipientAccount,
    );
    if (
      identity.status === "approved" &&
      identity.mapping.instanceId === record.instanceId &&
      identity.mapping.zentaoAccount === record.recipientAccount &&
      wecomUserIdSchema.safeParse(identity.mapping.wecomUserId).success
    ) {
      try {
        assertNoConfigCredentials(identity.mapping.wecomUserId, env);
        return { wecomUserId: identity.mapping.wecomUserId };
      } catch {
        return { reasonCode: "ambiguous_mapping" };
      }
    }
    const code = identity.status;
    const reasonCode =
      code === "approved" || code === "ambiguous"
        ? "ambiguous_mapping"
        : "mapping_" + code;
    if (code === "missing" || code === "revoked")
      cancelPendingForRecipient(
        record.instanceId,
        record.recipientAccount,
        reasonCode,
      );
    return { reasonCode };
  }

  function current(
    row: OutboxRow,
    update: OutboxRow | undefined,
  ): NotificationDeliveryResult {
    const saved = update ?? store.findOutbox(row.id);
    return saved
      ? resultOf(saved)
      : { state: "unknown", reasonCode: "missing_outbox_row" };
  }

  async function deliver(
    row: OutboxRow,
    signal: AbortSignal,
    revalidate?: RevalidateDelivery,
  ): Promise<NotificationDeliveryResult> {
    if (signal.aborted) return { ...resultOf(row), reasonCode: "aborted" };
    const now = clock();
    const latest = store.findOutbox(row.id);
    if (!latest || latest.state !== "pending" || latest.nextAttemptAt > now)
      return current(row, latest);
    const identity = recipient(row);
    if (!identity.wecomUserId) {
      return audit(
        row,
        current(
          row,
          store.cancelPending(
            row.id,
            identity.reasonCode ?? "ambiguous_mapping",
          ),
        ),
      );
    }
    const until = quietEnd(
      now,
      row.payload.quietHoursPolicy,
      row.payload.quietHours,
    );
    if (until !== undefined && row.payload.quietHoursPolicy === "skip")
      return current(row, store.cancelPending(row.id, "quiet_hours"));
    if (until !== undefined)
      return current(row, store.postpone(row.id, until, "quiet_hours"));
    if (!revalidate)
      return current(row, store.postpone(row.id, now, "revalidation_required"));
    const quota =
      row.payload.mode === "send"
        ? options.sendQuotaLimit?.(row.instanceId)
        : undefined;
    const claimed = store.claimForDelivery(row.id, now, quota);
    if (claimed.status === "missed") return current(row, undefined);
    if (claimed.status === "quota_exceeded")
      return audit(row, current(row, claimed.row));
    const claim = claimed.row;
    if (claim.wecomUserId !== identity.wecomUserId)
      return audit(
        row,
        current(
          row,
          store.settleClaim(row.id, now, "cancelled", "mapping_changed"),
        ),
      );

    const defer = (at: number, reason: string) =>
      current(row, store.postpone(row.id, at, reason, true));
    const settle = (
      state: Exclude<NotificationState, "sending" | "pending">,
      reason?: string,
    ) =>
      audit(
        row,
        current(row, store.settleClaim(row.id, clock(), state, reason)),
      );
    const recordFields = deliveryFields(row);
    let grantBefore = options.grantFingerprint?.(recordFields);
    let message = claim.payload.message;
    try {
      let initialChecked = false;
      for (let pass = 0; pass < 3; pass++) {
        const verdict = revalidationSchema.parse(
          await untilAbort(revalidate(recordFields, signal), signal),
        );
        if (signal.aborted) return defer(clock(), "aborted");
        if (!verdict.valid)
          return settle(
            "cancelled",
            safeReason(verdict.reasonCode, "revalidation_denied"),
          );
        if (verdict.message !== undefined) {
          assertSafeNotificationData(verdict.message, env);
          message = verdict.message;
        }
        const grantAfter = options.grantFingerprint?.(recordFields);
        if (!options.grantFingerprint || grantAfter === grantBefore) {
          initialChecked = true;
          break;
        }
        grantBefore = grantAfter;
      }
      if (!initialChecked)
        return defer(clock() + revalidationPauseMs, "revalidation_unavailable");
    } catch {
      return signal.aborted
        ? defer(clock(), "aborted")
        : defer(clock() + revalidationPauseMs, "revalidation_unavailable");
    }
    const updatedIdentity = recipient(row);
    if (updatedIdentity.wecomUserId !== claim.wecomUserId)
      return settle(
        "cancelled",
        updatedIdentity.reasonCode ?? "mapping_changed",
      );
    const afterValidation = quietEnd(
      clock(),
      row.payload.quietHoursPolicy,
      row.payload.quietHours,
    );
    if (
      afterValidation !== undefined &&
      row.payload.quietHoursPolicy === "skip"
    )
      return settle("cancelled", "quiet_hours");
    if (afterValidation !== undefined)
      return defer(afterValidation, "quiet_hours");
    if (signal.aborted) return defer(clock(), "aborted");
    if (row.payload.mode === "dry-run") return settle("simulated");
    if (!channel) return settle("failed", "app_config_missing");

    let receipt: WecomDeliveryResult;
    let abortedReason: string | undefined;
    let revalidationDeferred = false;
    try {
      receipt = await channel.send(identity.wecomUserId, message, signal, {
        beforeDispatch: async () => {
          const latest = recipient(row);
          if (latest.wecomUserId !== claim.wecomUserId) {
            abortedReason = latest.reasonCode ?? "mapping_changed";
            return abortedReason;
          }
          if (
            options.alwaysRevalidateBeforeDispatch?.(recordFields) ||
            options.grantFingerprint?.(recordFields) !== grantBefore
          ) {
            const nextGrant = options.grantFingerprint?.(recordFields);
            try {
              const verdict = revalidationSchema.parse(
                await untilAbort(revalidate(recordFields, signal), signal),
              );
              if (signal.aborted) {
                revalidationDeferred = true;
                return "aborted";
              }
              if (!verdict.valid) {
                abortedReason = safeReason(
                  verdict.reasonCode,
                  "revalidation_denied",
                );
                return abortedReason;
              }
              if (options.grantFingerprint?.(recordFields) !== nextGrant) {
                revalidationDeferred = true;
                return "revalidation_unavailable";
              }
              // The channel already holds this attempt?s message.
              if (
                verdict.message !== undefined &&
                JSON.stringify(verdict.message) !== JSON.stringify(message)
              ) {
                revalidationDeferred = true;
                return "revalidation_unavailable";
              }
              grantBefore = nextGrant;
            } catch {
              revalidationDeferred = true;
              return signal.aborted ? "aborted" : "revalidation_unavailable";
            }
          }
          const liveQuota = options.sendQuotaLimit?.(row.instanceId);
          if (
            liveQuota !== undefined &&
            !store.isWithinSendQuota(row.instanceId, liveQuota, row.id)
          ) {
            abortedReason = "pilot_send_quota_reached";
            return abortedReason;
          }
          return undefined;
        },
      });
    } catch {
      return settle("unknown", signal.aborted ? "aborted" : "transport_error");
    }
    if (revalidationDeferred)
      return signal.aborted
        ? defer(clock(), "aborted")
        : defer(clock() + revalidationPauseMs, "revalidation_unavailable");
    if (abortedReason) return settle("cancelled", abortedReason);
    if (receipt.status === "accepted") return settle("accepted");
    const reason = safeReason(receipt.reasonCode, "delivery_failed");
    if (receipt.status === "unknown" || !receipt.retryable)
      return settle(receipt.status, reason);
    const backoff = Math.min(
      maximumBackoffMs,
      retryBaseMs * 2 ** (claim.attemptCount - 1),
    );
    const time = clock();
    const retryAt = time + backoff;
    return audit(
      row,
      current(
        row,
        store.scheduleRetry(
          row.id,
          time,
          (row.payload.quietHoursPolicy === "defer"
            ? quietEnd(
                retryAt,
                row.payload.quietHoursPolicy,
                row.payload.quietHours,
              )
            : undefined) ?? retryAt,
          reason,
        ),
      ),
    );
  }

  async function run<T>(
    signal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (stopping.signal.aborted)
      throw new BztError("INVALID_INPUT", "通知中台已关闭。");
    active++;
    try {
      return await fn(
        signal ? AbortSignal.any([stopping.signal, signal]) : stopping.signal,
      );
    } finally {
      active--;
      if (active === 0 && stopping.signal.aborted) store.close();
    }
  }

  function enqueueAndDeliver(
    request: NotificationRequest,
    { signal, revalidate }: NotificationDeliveryOptions = {},
    remediation = false,
  ): Promise<NotificationDeliveryResult> {
    return run(signal, async (signal) => {
      const parsed = requestSchema.safeParse(request);
      if (!parsed.success) return rejectRequest(request, "invalid_fields");
      try {
        assertSafeNotificationData(parsed.data, env);
      } catch {
        return rejectRequest(request, "unsafe_content");
      }
      if (signal.aborted) return { state: "cancelled", reasonCode: "aborted" };
      const record = deliveryFields(parsed.data);
      const identity = recipient(record);
      if (!identity.wecomUserId)
        return audit(record, {
          state: "cancelled",
          reasonCode: identity.reasonCode,
        });

      const {
        dedupeKey,
        message,
        mode,
        maxAttempts,
        quietHoursPolicy,
        quietHours,
      } = parsed.data;
      const now = clock();
      const until = quietEnd(now, quietHoursPolicy, quietHours);
      const { row } = store.enqueue({
        ...record,
        dedupeKey: mode + ":" + dedupeKey,
        wecomUserId: identity.wecomUserId,
        maxAttempts,
        nextAttemptAt: quietHoursPolicy === "skip" ? now : (until ?? now),
        reasonCode: until === undefined ? undefined : "quiet_hours",
        payload: { message, mode, quietHoursPolicy, quietHours },
      });
      if (JSON.stringify(deliveryFields(row)) !== JSON.stringify(record))
        return audit(record, {
          state: "failed",
          reasonCode: "dedupe_conflict",
        });
      if (
        remediation &&
        row.scenario === "task_deadline_changed" &&
        mode === "send"
      ) {
        store.reopenFailedDeadlineOutbox(row.id, identity.wecomUserId);
        return deliver(row, signal, revalidate);
      }
      return row.state === "pending" && row.nextAttemptAt <= now
        ? deliver(row, signal, revalidate)
        : resultOf(row);
    });
  }

  function cancelPendingForRecipient(
    instanceId: string,
    account: string,
    reasonCode: string,
  ): number {
    const count = store.cancelPendingForRecipient(
      instanceId,
      account,
      reasonCode,
    );
    options.onRecipientPendingCancelled?.(instanceId, account);
    return count;
  }

  function flushPending({
    signal,
    revalidate,
    limit = 50,
    scenarios,
    instanceId,
    mode,
  }: FlushPendingOptions): Promise<NotificationDeliveryResult[]> {
    return run(signal, async (signal) => {
      const results: NotificationDeliveryResult[] = [];
      for (const row of store.listDue(clock(), limit, {
        scenarios,
        instanceId,
        mode,
      })) {
        if (signal.aborted) break;
        results.push(await deliver(row, signal, revalidate));
      }
      return results;
    });
  }

  return {
    enqueueAndDeliver,
    flushPending,
    cancelPendingForRecipient,
    cancelPendingForObject: store.cancelPendingForObject,
    getBaseline: store.getBaseline,
    saveBaseline: store.saveBaseline,
    recordDeadlineChange: store.recordDeadlineChange,
    findDeadlineChangeByRequestId: store.findDeadlineChangeByRequestId,
    findDeadlineChangeByZentaoAction: store.findDeadlineChangeByZentaoAction,
    hasNativeDeadlineCoverage: store.hasNativeDeadlineCoverage,
    claimNativeReviewActionForWorkbench:
      store.claimNativeReviewActionForWorkbench,
    listUnlinkedBztDeadlineChanges: store.listUnlinkedBztDeadlineChanges,
    updateDeadlineChange: store.updateDeadlineChange,
    resolveDeadlineReview: store.resolveDeadlineReview,
    claimDeadlineComment: store.claimDeadlineComment,
    listDeadlineChangesForOperator: store.listDeadlineChangesForOperator,
    listPendingWorkbenchDeadlineChanges:
      store.listPendingWorkbenchDeadlineChanges,
    listDeadlineChangeNotifications: store.listDeadlineChangeNotifications,
    listDeadlineNotificationsForRemediation:
      store.listDeadlineNotificationsForRemediation,
    saveDeadlineChangeNotification: store.saveDeadlineChangeNotification,
    finishDeadlineNotificationRouting: store.finishDeadlineNotificationRouting,
    retryFailedDeadlineNotification: (request, options) =>
      enqueueAndDeliver(request, options, true),
    findDelivery(mode, key) {
      const row = store.findOutboxByKey(mode + ":" + key);
      return row && resultOf(row);
    },
    summary: store.countsByState,
    listOutbox: store.listOutbox,
    recordOutboxReview: store.recordOutboxReview,
    hasLaterConfirmedDeadlineChange: store.hasLaterConfirmedDeadlineChange,
    hasLaterConfirmedTaskChange: store.hasLaterConfirmedTaskChange,
    recordDeadlineChangeScope: store.recordDeadlineChangeScope,
    listDeadlineChangeProducts: store.listDeadlineChangeProducts,
    mappingStatus: (instanceId, account) =>
      identityResolver.resolve(instanceId, account).status,
    mappingMatches(instanceId, account, wecomUserId) {
      const identity = identityResolver.resolve(instanceId, account);
      return (
        identity.status === "approved" &&
        identity.mapping.wecomUserId === wecomUserId
      );
    },
    deliveryResult(outboxId) {
      const row = store.findOutbox(outboxId);
      return row && resultOf(row);
    },
    close() {
      if (stopping.signal.aborted) return;
      stopping.abort();
      if (active === 0) store.close();
    },
  };
}
