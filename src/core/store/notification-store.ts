import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { ConfigEnv } from "../config.ts";
import { BztError } from "../errors.ts";
import {
  notificationInstanceSchema,
  notificationMessageSchema,
  notificationModeSchema,
  notificationObjectTypeSchema,
  notificationReasonCodeSchema,
  notificationScenarioSchema,
  notificationStateSchema,
  quietHoursPolicySchema,
} from "../notification-contract.ts";
import { assertSafeNotificationData } from "../notification-privacy.ts";
import { wecomUserIdSchema } from "../wecom-identity.ts";

const account = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const metadataKey = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const id = z.int().positive();
const timestamp = z.int().nonnegative();

export const deliveryRecordSchema = z.strictObject({
  scenario: notificationScenarioSchema,
  instanceId: notificationInstanceSchema,
  recipientAccount: account,
  objectType: notificationObjectTypeSchema,
  objectId: id,
  eventVersion: metadataKey,
});

const payloadSchema = z.strictObject({
  message: notificationMessageSchema,
  mode: notificationModeSchema,
  quietHoursPolicy: quietHoursPolicySchema,
});

const enqueueSchema = z.strictObject({
  ...deliveryRecordSchema.shape,
  dedupeKey: metadataKey,
  wecomUserId: wecomUserIdSchema,
  maxAttempts: z.int().min(1).max(20),
  nextAttemptAt: timestamp,
  reasonCode: notificationReasonCodeSchema.optional(),
  payload: payloadSchema,
});
const outboxRowSchema = enqueueSchema.omit({ payload: true }).extend({
  id,
  wecomUserId: wecomUserIdSchema.nullable(),
  reasonCode: notificationReasonCodeSchema.nullable(),
  payloadJson: z.string(),
  state: notificationStateSchema,
  attemptCount: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  sentAt: timestamp.nullable(),
});

export type NotificationState = z.infer<typeof notificationStateSchema>;
export type OutboxInput = z.infer<typeof enqueueSchema>;
export type OutboxRow = Omit<z.infer<typeof outboxRowSchema>, "payloadJson"> & {
  payload: z.infer<typeof payloadSchema>;
};

const deadlineWrite = z.enum(["pending", "confirmed", "failed", "unknown"]);
const deadlineNotify = z.enum([
  "pending",
  "accepted",
  "failed",
  "unknown",
  "cancelled",
  "simulated",
  "skipped",
]);
const dateOrUnset = z.union([z.iso.date(), z.literal("")]);
const deadlineInput = z.strictObject({
  requestId: metadataKey,
  instanceId: notificationInstanceSchema,
  taskId: id,
  operatorAccount: account,
  managerAccount: account,
  oldDeadline: dateOrUnset,
  newDeadline: z.iso.date(),
  // 账本保留原原因，继续兼容已有的短原因记录。
  reason: z
    .string()
    .trim()
    .min(1)
    .refine((value) => [...value].length <= 512),
  changedAt: timestamp,
  writeState: deadlineWrite,
  notifyState: deadlineNotify,
  outboxId: id.nullable().optional(),
});
const deadlinePatch = deadlineInput
  .pick({ writeState: true, notifyState: true, outboxId: true })
  .partial();
const deadlineRow = deadlineInput.extend({
  id,
  outboxId: id.nullable(),
  updatedAt: timestamp,
});

export type DeadlineChangeInput = z.infer<typeof deadlineInput>;
export type DeadlineChangePatch = z.infer<typeof deadlinePatch>;
export type DeadlineChange = z.infer<typeof deadlineRow>;

const schemaSql = `
CREATE TABLE IF NOT EXISTS notification_outbox (
  id INTEGER PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  scenario TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  recipient_account TEXT NOT NULL,
  wecom_user_id TEXT,
  object_type TEXT NOT NULL,
  object_id INTEGER NOT NULL,
  event_version TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sending','accepted','failed','unknown','cancelled','simulated')),
  reason_code TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS notification_due ON notification_outbox(state, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS notification_recipient ON notification_outbox(instance_id, recipient_account, state);
CREATE INDEX IF NOT EXISTS notification_object ON notification_outbox(instance_id, object_type, object_id, state);
CREATE TABLE IF NOT EXISTS notification_baselines (
  scope_key TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS task_deadline_changes (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  instance_id TEXT NOT NULL,
  task_id INTEGER NOT NULL,
  operator_account TEXT NOT NULL,
  manager_account TEXT NOT NULL,
  old_deadline TEXT NOT NULL,
  new_deadline TEXT NOT NULL,
  reason TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  write_state TEXT NOT NULL CHECK (write_state IN ('pending','confirmed','failed','unknown')),
  notify_state TEXT NOT NULL CHECK (notify_state IN ('pending','accepted','failed','unknown','cancelled','simulated','skipped')),
  outbox_id INTEGER REFERENCES notification_outbox(id),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS deadline_operator ON task_deadline_changes(instance_id, operator_account, changed_at DESC, id DESC);
`;

const outboxColumns = `id, dedupe_key AS dedupeKey, scenario, instance_id AS instanceId,
  recipient_account AS recipientAccount, wecom_user_id AS wecomUserId, object_type AS objectType,
  object_id AS objectId, event_version AS eventVersion, payload_json AS payloadJson, state,
  reason_code AS reasonCode, attempt_count AS attemptCount, max_attempts AS maxAttempts,
  next_attempt_at AS nextAttemptAt, created_at AS createdAt, updated_at AS updatedAt, sent_at AS sentAt`;

const deadlineColumns = `id, request_id AS requestId, instance_id AS instanceId, task_id AS taskId,
  operator_account AS operatorAccount, manager_account AS managerAccount, old_deadline AS oldDeadline,
  new_deadline AS newDeadline, reason, changed_at AS changedAt, write_state AS writeState,
  notify_state AS notifyState, outbox_id AS outboxId, updated_at AS updatedAt`;

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "通知存储字段不合法。");
  return result.data;
}

function decodeOutbox(input: unknown): OutboxRow {
  const { payloadJson, ...row } = validate(outboxRowSchema, input);
  return { ...row, payload: validate(payloadSchema, JSON.parse(payloadJson)) };
}

interface ClaimFilter {
  readonly id?: number;
  readonly scenarios?: readonly z.infer<typeof notificationScenarioSchema>[];
}

export function openNotificationStore(config: {
  dataDir: string;
  clock: Clock;
  env?: ConfigEnv;
}) {
  const { clock, env } = config;
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(config.dataDir, "notifications.db"), {
    timeout: 5000,
  });
  try {
    db.exec(schemaSql);
    db.prepare(
      "UPDATE notification_outbox SET state = 'unknown', reason_code = COALESCE(reason_code, 'interrupted_sending'), updated_at = ? WHERE state = 'sending'",
    ).run(clock());
  } catch (error) {
    db.close();
    throw error;
  }

  function safe<T>(schema: z.ZodType<T>, input: unknown): T {
    const data = validate(schema, input);
    assertSafeNotificationData(data, env);
    return data;
  }

  function findOutbox(id: number): OutboxRow | undefined {
    const row = db
      .prepare(
        "SELECT " + outboxColumns + " FROM notification_outbox WHERE id = ?",
      )
      .get(id);
    return row && decodeOutbox(row);
  }

  function enqueue(input: OutboxInput): { created: boolean; row: OutboxRow } {
    const record = safe(enqueueSchema, input);
    const now = clock();
    const result = db
      .prepare(
        `INSERT INTO notification_outbox (dedupe_key, channel, scenario, instance_id,
        recipient_account, wecom_user_id, object_type, object_id, event_version, payload_json,
        state, reason_code, max_attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, 'wecom_application', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
      ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(
        record.dedupeKey,
        record.scenario,
        record.instanceId,
        record.recipientAccount,
        record.wecomUserId,
        record.objectType,
        record.objectId,
        record.eventVersion,
        JSON.stringify(record.payload),
        record.reasonCode ?? null,
        record.maxAttempts,
        record.nextAttemptAt,
        now,
        now,
      );
    const row = db
      .prepare(
        "SELECT " +
          outboxColumns +
          " FROM notification_outbox WHERE dedupe_key = ?",
      )
      .get(record.dedupeKey);
    return { created: result.changes !== 0, row: decodeOutbox(row) };
  }

  function dueQuery(now: number, limit: number, filter: ClaimFilter) {
    const args: (number | string)[] = [now];
    let where =
      "state = 'pending' AND next_attempt_at <= ? AND attempt_count < max_attempts";
    if (filter.id !== undefined) {
      where += " AND id = ?";
      args.push(filter.id);
    }
    if (filter.scenarios !== undefined) {
      if (filter.scenarios.length === 0) where += " AND 0";
      else {
        where +=
          " AND scenario IN (" +
          filter.scenarios.map(() => "?").join(", ") +
          ")";
        args.push(...filter.scenarios);
      }
    }
    args.push(validate(z.int().min(1).max(1000), limit));
    return { where: where + " ORDER BY next_attempt_at, id LIMIT ?", args };
  }

  function listDue(
    now: number,
    limit: number,
    filter: ClaimFilter = {},
  ): OutboxRow[] {
    const { where, args } = dueQuery(now, limit, filter);
    return db
      .prepare(
        "SELECT " + outboxColumns + " FROM notification_outbox WHERE " + where,
      )
      .all(...args)
      .map(decodeOutbox);
  }

  function claimDue(
    now: number,
    limit: number,
    filter: ClaimFilter = {},
  ): OutboxRow[] {
    const { where, args } = dueQuery(now, limit, filter);
    return db
      .prepare(
        "UPDATE notification_outbox SET state = 'sending', attempt_count = attempt_count + 1, reason_code = NULL, updated_at = ? " +
          "WHERE id IN (SELECT id FROM notification_outbox WHERE " +
          where +
          ") RETURNING " +
          outboxColumns,
      )
      .all(now, ...args)
      .map(decodeOutbox);
  }

  function settleClaim(
    id: number,
    now: number,
    state: Exclude<NotificationState, "pending" | "sending">,
    reasonCode?: string,
  ): OutboxRow | undefined {
    const reason = safe(notificationReasonCodeSchema.optional(), reasonCode);
    const row = db
      .prepare(
        "UPDATE notification_outbox SET state = ?, reason_code = ?, updated_at = ?, sent_at = ? WHERE id = ? AND state = 'sending' RETURNING " +
          outboxColumns,
      )
      .get(state, reason ?? null, now, state === "accepted" ? now : null, id);
    return row && decodeOutbox(row);
  }

  function scheduleRetry(
    id: number,
    now: number,
    nextAttemptAt: number,
    reasonCode: string,
  ): OutboxRow | undefined {
    const reason = safe(notificationReasonCodeSchema, reasonCode);
    const row = db
      .prepare(
        `UPDATE notification_outbox SET
      state = CASE WHEN attempt_count < max_attempts THEN 'pending' ELSE 'failed' END,
      next_attempt_at = CASE WHEN attempt_count < max_attempts THEN ? ELSE next_attempt_at END,
      reason_code = ?, updated_at = ? WHERE id = ? AND state = 'sending' RETURNING ` +
          outboxColumns,
      )
      .get(nextAttemptAt, reason, now, id);
    return row && decodeOutbox(row);
  }

  function postpone(
    id: number,
    nextAttemptAt: number,
    reasonCode: string,
    fromClaim = false,
  ): OutboxRow | undefined {
    const reason = safe(notificationReasonCodeSchema, reasonCode);
    const row = db
      .prepare(
        "UPDATE notification_outbox SET state = 'pending', next_attempt_at = ?, reason_code = ?, updated_at = ?, attempt_count = attempt_count - ? WHERE id = ? AND state = ? RETURNING " +
          outboxColumns,
      )
      .get(
        nextAttemptAt,
        reason,
        clock(),
        fromClaim ? 1 : 0,
        id,
        fromClaim ? "sending" : "pending",
      );
    return row && decodeOutbox(row);
  }

  function cancelPendingForRecipient(
    instanceId: string,
    recipientAccount: string,
    reasonCode: string,
  ): number {
    const reason = safe(notificationReasonCodeSchema, reasonCode);
    return Number(
      db
        .prepare(
          "UPDATE notification_outbox SET state = 'cancelled', reason_code = ?, updated_at = ? WHERE instance_id = ? AND recipient_account = ? AND state = 'pending'",
        )
        .run(reason, clock(), instanceId, recipientAccount).changes,
    );
  }

  function cancelPending(
    id: number,
    reasonCode: string,
  ): OutboxRow | undefined {
    const reason = safe(notificationReasonCodeSchema, reasonCode);
    const row = db
      .prepare(
        "UPDATE notification_outbox SET state = 'cancelled', reason_code = ?, updated_at = ? WHERE id = ? AND state = 'pending' RETURNING " +
          outboxColumns,
      )
      .get(reason, clock(), id);
    return row && decodeOutbox(row);
  }

  function cancelPendingForObject(
    instanceId: string,
    objectType: OutboxInput["objectType"],
    objectId: number,
    reasonCode: string,
  ): number {
    const reason = safe(notificationReasonCodeSchema, reasonCode);
    return Number(
      db
        .prepare(
          "UPDATE notification_outbox SET state = 'cancelled', reason_code = ?, updated_at = ? WHERE instance_id = ? AND object_type = ? AND object_id = ? AND state = 'pending'",
        )
        .run(reason, clock(), instanceId, objectType, objectId).changes,
    );
  }

  function getBaseline<T>(
    scopeKey: string,
    schema: z.ZodType<T>,
  ): T | undefined {
    const row = db
      .prepare(
        "SELECT snapshot_json FROM notification_baselines WHERE scope_key = ?",
      )
      .get(scopeKey);
    return typeof row?.snapshot_json === "string"
      ? validate(schema, JSON.parse(row.snapshot_json))
      : undefined;
  }

  function saveBaseline(scopeKey: string, data: unknown): void {
    const key = safe(metadataKey, scopeKey);
    const snapshot = safe(z.json(), data);
    db.prepare(
      `INSERT INTO notification_baselines(scope_key, snapshot_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(snapshot), clock());
  }

  function findDeadlineChangeByRequestId(
    requestId: string,
  ): DeadlineChange | undefined {
    const row = db
      .prepare(
        "SELECT " +
          deadlineColumns +
          " FROM task_deadline_changes WHERE request_id = ?",
      )
      .get(requestId);
    return row && validate(deadlineRow, row);
  }

  function recordDeadlineChange(input: DeadlineChangeInput): {
    created: boolean;
    row: DeadlineChange;
  } {
    const record = safe(deadlineInput, input);
    const result = db
      .prepare(
        `INSERT INTO task_deadline_changes(request_id, instance_id, task_id, operator_account, manager_account,
      old_deadline, new_deadline, reason, changed_at, write_state, notify_state, outbox_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`,
      )
      .run(
        record.requestId,
        record.instanceId,
        record.taskId,
        record.operatorAccount,
        record.managerAccount,
        record.oldDeadline,
        record.newDeadline,
        record.reason,
        record.changedAt,
        record.writeState,
        record.notifyState,
        record.outboxId ?? null,
        clock(),
      );
    const row = findDeadlineChangeByRequestId(record.requestId);
    if (!row) throw new BztError("NOT_FOUND", "无法读取任务截止日调整记录。");
    return { created: result.changes !== 0, row };
  }

  function updateDeadlineChange(
    requestId: string,
    patch: DeadlineChangePatch,
  ): DeadlineChange | undefined {
    const data = safe(deadlinePatch, patch);
    const row = db
      .prepare(
        `UPDATE task_deadline_changes SET write_state = COALESCE(?, write_state),
      notify_state = COALESCE(?, notify_state), outbox_id = CASE WHEN ? THEN ? ELSE outbox_id END, updated_at = ?
      WHERE request_id = ? RETURNING ` + deadlineColumns,
      )
      .get(
        data.writeState ?? null,
        data.notifyState ?? null,
        Number(data.outboxId !== undefined),
        data.outboxId ?? null,
        clock(),
        requestId,
      );
    return row && validate(deadlineRow, row);
  }

  function listDeadlineChangesForOperator(
    instanceId: string,
    operatorAccount: string,
    limit = 100,
    writeState?: "unknown",
  ): DeadlineChange[] {
    return db
      .prepare(
        "SELECT " +
          deadlineColumns +
          " FROM task_deadline_changes WHERE instance_id = ? AND operator_account = ?" +
          (writeState === "unknown" ? " AND write_state = 'unknown'" : "") +
          " ORDER BY changed_at DESC, id DESC LIMIT ?",
      )
      .all(
        instanceId,
        operatorAccount,
        validate(z.int().min(1).max(1000), limit),
      )
      .map((row) => validate(deadlineRow, row));
  }

  function countsByState(): Record<NotificationState, number> {
    const counts = {
      pending: 0,
      sending: 0,
      accepted: 0,
      failed: 0,
      unknown: 0,
      cancelled: 0,
      simulated: 0,
    };
    for (const row of db
      .prepare(
        "SELECT state, COUNT(*) AS count FROM notification_outbox GROUP BY state",
      )
      .all()) {
      counts[validate(notificationStateSchema, row.state)] = validate(
        timestamp,
        row.count,
      );
    }
    return counts;
  }

  return {
    enqueue,
    findOutbox,
    listDue,
    claimDue,
    settleClaim,
    scheduleRetry,
    postpone,
    cancelPending,
    cancelPendingForRecipient,
    cancelPendingForObject,
    getBaseline,
    saveBaseline,
    recordDeadlineChange,
    findDeadlineChangeByRequestId,
    updateDeadlineChange,
    listDeadlineChangesForOperator,
    countsByState,
    close: () => db.close(),
  };
}
