import {
  deadlineReviewInput,
  nativeDeadlineBlankReason,
  nativeDeadlinePrivateReason,
  type DeadlineReviewInput,
} from "../task-deadline.ts";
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
  quietHoursSchema,
} from "../notification-contract.ts";
import {
  assertSafeNotificationData,
  sanitizeReviewEvidenceNote,
} from "../notification-privacy.ts";
import { wecomOnlyPrincipalKeySchema } from "../principal.ts";
import { ensureNotificationAdminAudit } from "./recipient-grant-store.ts";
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
  recipientAccount: z.union([account, wecomOnlyPrincipalKeySchema]),
  objectType: notificationObjectTypeSchema,
  objectId: z.int().nonnegative(),
  eventVersion: metadataKey,
});

const payloadSchema = z.strictObject({
  message: notificationMessageSchema,
  mode: notificationModeSchema,
  quietHoursPolicy: quietHoursPolicySchema,
  quietHours: quietHoursSchema.optional(),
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
const deadlineComment = z.enum([
  "pending",
  "confirmed",
  "failed",
  "unknown",
  "skipped",
]);
const commentStateColumn =
  "comment_state TEXT NOT NULL DEFAULT 'skipped' CHECK (comment_state IN ('pending','confirmed','failed','unknown','skipped'))";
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
const deadlineDeliveryMode = z.enum(["send", "dry-run"]);
const deadlineSource = z.enum(["bzt_workbench", "zentao_native"]);
const actionLinkState = z.enum(["linked", "unlinked", "needs_review"]);
const deadlineInput = z.strictObject({
  requestId: metadataKey,
  instanceId: notificationInstanceSchema,
  taskId: id,
  operatorAccount: account,
  managerAccount: account,
  oldDeadline: dateOrUnset,
  newDeadline: dateOrUnset,
  // 账本保留原原因，继续兼容已有的短原因记录。
  reason: z
    .string()
    .trim()
    .min(1)
    .refine((value) => [...value].length <= 512),
  changedAt: timestamp,
  writeState: deadlineWrite,
  commentState: deadlineComment.optional(),
  commentActionId: id.nullable().optional(),
  zentaoActionId: id.nullable().optional(),
  source: deadlineSource.optional(),
  deliveryMode: deadlineDeliveryMode.optional(),
  actionLinkState: actionLinkState.optional(),
  previousMaxActionId: z.int().nonnegative().nullable().optional(),
  notifyState: deadlineNotify,
  outboxId: id.nullable().optional(),
});
const deadlinePatch = deadlineInput
  .pick({
    writeState: true,
    commentState: true,
    commentActionId: true,
    zentaoActionId: true,
    actionLinkState: true,
    previousMaxActionId: true,
    notifyState: true,
    outboxId: true,
    managerAccount: true,
  })
  .partial();
const deadlineRow = deadlineInput.extend({
  id,
  commentState: deadlineComment,
  commentActionId: id.nullable(),
  commentReasonCode: z.literal("superseded_deadline_change").nullable(),
  zentaoActionId: id.nullable(),
  source: deadlineSource,
  deliveryMode: deadlineDeliveryMode,
  actionLinkState,
  previousMaxActionId: z.int().nonnegative().nullable(),
  outboxId: id.nullable(),
  updatedAt: timestamp,
});

export type DeadlineChangeInput = z.infer<typeof deadlineInput>;
export type DeadlineChangePatch = z.infer<typeof deadlinePatch>;
export type DeadlineChange = z.infer<typeof deadlineRow>;

const deadlineNotificationInput = z.strictObject({
  requestId: metadataKey,
  instanceId: notificationInstanceSchema,
  taskId: id,
  recipientKey: account,
  managerAccount: account.nullable(),
  matchedRuleIds: z.array(metadataKey),
  state: z.enum([
    "unrouted",
    "mapping_missing",
    "unauthorized",
    "pending",
    "accepted",
    "failed",
    "unknown",
    "simulated",
    "skipped",
    "remediated",
    "cancelled",
  ]),
  reasonCode: notificationReasonCodeSchema.optional(),
  outboxId: id.optional(),
});
export type DeadlineNotificationInput = z.infer<
  typeof deadlineNotificationInput
>;
export type DeadlineNotification = DeadlineNotificationInput & {
  createdAt: number;
  updatedAt: number;
};
export type DeadlineRemediation = DeadlineNotification &
  Pick<DeadlineChange, "source" | "actionLinkState" | "deliveryMode">;
const deadlineNotificationRow = deadlineNotificationInput
  .omit({ matchedRuleIds: true })
  .extend({
    matchedRuleIdsJson: z.string(),
    reasonCode: notificationReasonCodeSchema.nullable(),
    outboxId: id.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  });

const deadlineNotificationColumns = `n.request_id AS requestId, n.instance_id AS instanceId,
  n.task_id AS taskId, n.recipient_key AS recipientKey, n.manager_account AS managerAccount,
  n.matched_rule_ids_json AS matchedRuleIdsJson, n.created_at AS createdAt,
  max(n.updated_at, coalesce(o.updated_at, 0)) AS updatedAt, o.id AS outboxId,
  CASE WHEN n.state IN ('accepted', 'unknown', 'simulated', 'remediated') THEN n.state
  ELSE CASE o.state
    WHEN 'sending' THEN 'pending'
    WHEN 'cancelled' THEN CASE
      WHEN o.reason_code LIKE 'mapping_%' THEN 'mapping_missing'
      WHEN o.reason_code = 'manager_acl_denied' THEN 'unauthorized'
      ELSE 'failed' END
    ELSE coalesce(o.state, n.state) END END AS state,
  CASE WHEN n.state IN ('accepted', 'unknown', 'simulated', 'remediated') THEN n.reason_code
    ELSE coalesce(o.reason_code, n.reason_code) END AS reasonCode`;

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
CREATE TABLE IF NOT EXISTS notification_receipt_confirmations (
  outbox_id INTEGER PRIMARY KEY REFERENCES notification_outbox(id),
  confirmed_by TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  note TEXT NOT NULL
) STRICT;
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
  ${commentStateColumn},
  comment_reason_code TEXT,
  comment_action_id INTEGER,
  zentao_action_id INTEGER,
  notify_state TEXT NOT NULL CHECK (notify_state IN ('pending','accepted','failed','unknown','cancelled','simulated','skipped')),
  outbox_id INTEGER REFERENCES notification_outbox(id),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS deadline_operator ON task_deadline_changes(instance_id, operator_account, changed_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS task_deadline_change_scopes (
  request_id TEXT PRIMARY KEY REFERENCES task_deadline_changes(request_id),
  product_id INTEGER,
  module_id INTEGER,
  project_id INTEGER,
  execution_id INTEGER
) STRICT;
`;

const deadlineNotificationSchema = `
CREATE TABLE IF NOT EXISTS task_deadline_change_notifications (
  request_id TEXT NOT NULL REFERENCES task_deadline_changes(request_id),
  recipient_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  task_id INTEGER NOT NULL,
  manager_account TEXT,
  matched_rule_ids_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('unrouted','mapping_missing','unauthorized','pending','accepted','failed','unknown','simulated','skipped','remediated','cancelled')),
  reason_code TEXT,
  outbox_id INTEGER UNIQUE REFERENCES notification_outbox(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, recipient_key)
) STRICT;
CREATE INDEX IF NOT EXISTS deadline_notification_instance ON task_deadline_change_notifications(instance_id, updated_at DESC);
`;

const deadlineNotificationBackfill = `
INSERT OR IGNORE INTO task_deadline_change_notifications
  (request_id, recipient_key, instance_id, task_id, manager_account, matched_rule_ids_json, state, outbox_id, created_at, updated_at)
SELECT request_id, manager_account, instance_id, task_id, manager_account, '[]',
  CASE notify_state WHEN 'cancelled' THEN 'failed' ELSE notify_state END,
  outbox_id, changed_at, updated_at
FROM task_deadline_changes
WHERE source = 'bzt_workbench' AND write_state = 'confirmed' AND manager_account NOT IN ('__unrouted__', '__multiple__');
INSERT OR IGNORE INTO task_deadline_change_notifications
  (request_id, recipient_key, instance_id, task_id, matched_rule_ids_json, state, reason_code, created_at, updated_at)
SELECT request_id, '__unrouted__', instance_id, task_id, '[]', 'unrouted',
  'routing_unfinished', changed_at, updated_at
FROM task_deadline_changes c WHERE c.source = 'bzt_workbench' AND c.write_state = 'confirmed'
  AND NOT (c.notify_state = 'skipped' AND EXISTS (
    SELECT 1 FROM task_deadline_changes later
    WHERE later.instance_id = c.instance_id AND later.task_id = c.task_id
      AND later.operator_account = c.operator_account AND later.new_deadline = c.new_deadline
      AND later.write_state = 'confirmed' AND later.delivery_mode = 'send' AND
        (later.source = 'bzt_workbench' OR later.action_link_state = 'linked') AND
        (later.changed_at > c.changed_at OR (later.changed_at = c.changed_at AND later.id > c.id))
  ))
  AND NOT EXISTS (SELECT 1 FROM task_deadline_change_notifications n WHERE n.request_id = c.request_id);
`;

const outboxColumns = `id, dedupe_key AS dedupeKey, scenario, instance_id AS instanceId,
  recipient_account AS recipientAccount, wecom_user_id AS wecomUserId, object_type AS objectType,
  object_id AS objectId, event_version AS eventVersion, payload_json AS payloadJson, state,
  reason_code AS reasonCode, attempt_count AS attemptCount, max_attempts AS maxAttempts,
  next_attempt_at AS nextAttemptAt, created_at AS createdAt, updated_at AS updatedAt, sent_at AS sentAt`;

const deadlineColumns = `id, request_id AS requestId, instance_id AS instanceId, task_id AS taskId,
  operator_account AS operatorAccount, manager_account AS managerAccount, old_deadline AS oldDeadline,
  new_deadline AS newDeadline, reason, changed_at AS changedAt, write_state AS writeState,
  comment_state AS commentState, comment_action_id AS commentActionId,
  comment_reason_code AS commentReasonCode,
  zentao_action_id AS zentaoActionId, source, delivery_mode AS deliveryMode, action_link_state AS actionLinkState,
  previous_max_action_id AS previousMaxActionId, notify_state AS notifyState, outbox_id AS outboxId, updated_at AS updatedAt`;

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
  readonly instanceId?: string;
  readonly mode?: z.infer<typeof notificationModeSchema>;
}

function migrateLegacyNativeDelivery(
  db: DatabaseSync,
  hadDeliveryModeColumn: boolean,
  now: number,
) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (typeof version === "number" && version >= 1) return;

  const oldRows = db
    .prepare(
      `
    SELECT c.request_id AS requestId, c.instance_id AS instanceId,
      c.zentao_action_id AS actionId, c.task_id AS taskId, c.changed_at AS changedAt,
      c.notify_state AS notifyState, EXISTS (
        SELECT 1 FROM notification_baselines b
        WHERE b.scope_key = 'native-deadline-actions:' || c.instance_id || ':dry-run'
      ) AS hasDryBaseline
    FROM task_deadline_changes c
    WHERE c.source = 'zentao_native' AND c.delivery_mode = 'send'
  `,
    )
    .all();
  const rowSchema = z.object({
    requestId: metadataKey,
    instanceId: notificationInstanceSchema,
    actionId: id.nullable(),
    taskId: id,
    changedAt: timestamp,
    notifyState: z.string(),
    hasDryBaseline: z.literal([0, 1]),
  });
  const notices = db.prepare(
    "SELECT state FROM task_deadline_change_notifications WHERE request_id = ?",
  );
  const dispatches = db.prepare(`
    SELECT dedupe_key AS key FROM notification_outbox
      WHERE instance_id = ? AND scenario = 'task_deadline_changed' AND event_version = ?
  `);
  // Both child tables still point at the old key until all changes in this transaction finish.
  db.exec("PRAGMA defer_foreign_keys = ON");
  for (const entry of oldRows) {
    const row = validate(rowSchema, entry);
    const states = new Set(
      notices.all(row.requestId).map(({ state }) => state),
    );
    const keys = dispatches
      .all(row.instanceId, row.requestId)
      .map(({ key }) => String(key));
    const hasSend = keys.some((key) => key.startsWith("send:"));
    const hasDryRun = keys.some((key) => key.startsWith("dry-run:"));
    if (
      row.notifyState === "simulated" ||
      states.has("simulated") ||
      (hasDryRun && !hasSend)
    ) {
      const dryRequestId =
        row.actionId === null
          ? row.requestId
          : `zentao-action:dry-run:${row.instanceId}:${row.actionId}`;
      const existing = db
        .prepare(
          "SELECT request_id FROM task_deadline_changes WHERE request_id = ? OR (instance_id = ? AND delivery_mode = 'dry-run' AND zentao_action_id = ?)",
        )
        .get(dryRequestId, row.instanceId, row.actionId);
      const duplicate =
        existing !== undefined && existing.request_id !== row.requestId;
      const nextRequestId = row.requestId.startsWith("zentao-action:dry-run:")
        ? row.requestId
        : duplicate
          ? `${dryRequestId}:legacy:${row.requestId}`
          : dryRequestId;
      db.prepare(
        `
        UPDATE task_deadline_changes SET delivery_mode = 'dry-run', request_id = ?,
          zentao_action_id = ?, action_link_state = CASE WHEN ? THEN 'unlinked' ELSE action_link_state END
        WHERE request_id = ?
      `,
      ).run(
        nextRequestId,
        duplicate ? null : row.actionId,
        Number(duplicate),
        row.requestId,
      );
      if (nextRequestId !== row.requestId) {
        db.prepare(
          "UPDATE task_deadline_change_scopes SET request_id = ? WHERE request_id = ?",
        ).run(nextRequestId, row.requestId);
        db.prepare(
          "UPDATE task_deadline_change_notifications SET request_id = ? WHERE request_id = ?",
        ).run(nextRequestId, row.requestId);
        db.prepare(
          `UPDATE notification_outbox SET event_version = ?
          WHERE instance_id = ? AND scenario = 'task_deadline_changed' AND event_version = ?`,
        ).run(nextRequestId, row.instanceId, row.requestId);
      }
    } else if (
      (!hadDeliveryModeColumn || row.hasDryBaseline) &&
      ["unrouted", "skipped", "pending"].includes(row.notifyState) &&
      !hasSend &&
      !hasDryRun &&
      !["accepted", "failed", "unknown", "cancelled", "remediated"].some(
        (state) => states.has(state),
      )
    ) {
      db.prepare(
        `UPDATE task_deadline_changes
        SET action_link_state = 'needs_review', notify_state = 'skipped', updated_at = ?
        WHERE request_id = ?`,
      ).run(now, row.requestId);
      db.prepare(
        "DELETE FROM task_deadline_change_notifications WHERE request_id = ? AND recipient_key = '__unrouted__'",
      ).run(row.requestId);
      db.prepare(
        `INSERT INTO task_deadline_change_notifications
        (request_id, recipient_key, instance_id, task_id, matched_rule_ids_json, state, reason_code, created_at, updated_at)
        VALUES (?, '__review__', ?, ?, '[]', 'unrouted', 'legacy_delivery_mode_unverified', ?, ?)
        ON CONFLICT(request_id, recipient_key) DO NOTHING
      `,
      ).run(row.requestId, row.instanceId, row.taskId, row.changedAt, now);
    }
  }
  db.exec("PRAGMA user_version = 1");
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
    db.exec(deadlineNotificationSchema);
    ensureNotificationAdminAudit(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const column = db.prepare(
        "SELECT 1 FROM pragma_table_info('task_deadline_changes') WHERE name = ?",
      );
      const hadDeliveryModeColumn = Boolean(column.get("delivery_mode"));
      for (const [name, definition] of [
        ["comment_state", commentStateColumn],
        ["comment_reason_code", "comment_reason_code TEXT"],
        ["comment_action_id", "comment_action_id INTEGER"],
        ["zentao_action_id", "zentao_action_id INTEGER"],
        [
          "source",
          "source TEXT NOT NULL DEFAULT 'bzt_workbench' CHECK (source IN ('bzt_workbench', 'zentao_native'))",
        ],
        [
          "action_link_state",
          "action_link_state TEXT NOT NULL DEFAULT 'unlinked' CHECK (action_link_state IN ('linked', 'unlinked', 'needs_review'))",
        ],
        ["previous_max_action_id", "previous_max_action_id INTEGER"],
        ["outbox_id", "outbox_id INTEGER REFERENCES notification_outbox(id)"],
        [
          "delivery_mode",
          "delivery_mode TEXT NOT NULL DEFAULT 'send' CHECK (delivery_mode IN ('send', 'dry-run'))",
        ],
      ] as const) {
        if (!column.get(name))
          db.exec("ALTER TABLE task_deadline_changes ADD COLUMN " + definition);
      }
      const actionIndex = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'deadline_change_zentao_action'",
        )
        .get();
      if (actionIndex && !String(actionIndex.sql).includes("delivery_mode"))
        db.exec("DROP INDEX deadline_change_zentao_action");
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS deadline_change_zentao_action
        ON task_deadline_changes(instance_id, delivery_mode, zentao_action_id) WHERE zentao_action_id IS NOT NULL`);
      const notificationTable = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'task_deadline_change_notifications'",
        )
        .get();
      if (!String(notificationTable?.sql).includes("'cancelled'")) {
        db.exec(`
          ALTER TABLE task_deadline_change_notifications RENAME TO old_deadline_notifications;
          DROP INDEX IF EXISTS deadline_notification_instance;
          ${deadlineNotificationSchema}
          INSERT INTO task_deadline_change_notifications SELECT * FROM old_deadline_notifications;
          DROP TABLE old_deadline_notifications;
        `);
      }
      migrateLegacyNativeDelivery(db, hadDeliveryModeColumn, clock());
      const unsafeNativeReason =
        "source = 'zentao_native' AND reason NOT IN (?, ?)";
      const fixedReasons = [
        nativeDeadlineBlankReason,
        nativeDeadlinePrivateReason,
      ] as const;
      if (
        db
          .prepare(
            "SELECT 1 FROM task_deadline_changes WHERE " +
              unsafeNativeReason +
              " LIMIT 1",
          )
          .get(...fixedReasons)
      ) {
        // Pending native messages are rebuilt from task history when dispatch revalidates them.
        db.prepare(
          `
          UPDATE notification_outbox AS o
          SET payload_json = json_set(payload_json, '$.message.content', ?)
          WHERE scenario = 'task_deadline_changed' AND EXISTS (
            SELECT 1 FROM task_deadline_changes AS c WHERE c.instance_id = o.instance_id
            AND c.request_id = o.event_version AND ${unsafeNativeReason}
          )
        `,
        ).run(nativeDeadlinePrivateReason, ...fixedReasons);
        db.prepare(
          "UPDATE task_deadline_changes SET reason = ? WHERE " +
            unsafeNativeReason,
        ).run(nativeDeadlinePrivateReason, ...fixedReasons);
      }
      db.exec(deadlineNotificationBackfill);
      // 中断可能发生在 POST 派发后，重启时保留未决回执。
      db.prepare(
        "UPDATE task_deadline_changes SET comment_state = 'unknown', updated_at = ? WHERE comment_state = 'pending'",
      ).run(clock());
      db.prepare(
        "UPDATE task_deadline_changes SET write_state = 'unknown', updated_at = ? WHERE write_state = 'pending'",
      ).run(clock());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("PRAGMA secure_delete = ON");
    // Wave 1 可能存过渲染后的题目。保留去重键和回执，仅替换旧 Bug 文案。
    db.exec(`UPDATE notification_outbox SET payload_json = json_set(
      payload_json, '$.message', json_object('type', 'markdown', 'content', 'Bug #' || object_id))
      WHERE scenario IN ('bug_accepted','bug_released')
        AND instr(json_extract(payload_json, '$.message.content'), '> 问题：') > 0`);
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

  function findOutboxByKey(key: string): OutboxRow | undefined {
    const row = db
      .prepare(
        `SELECT ${outboxColumns} FROM notification_outbox WHERE dedupe_key = ?`,
      )
      .get(key);
    return row && decodeOutbox(row);
  }

  function reopenFailedDeadlineOutbox(id: number, wecomUserId: string): void {
    db.prepare(
      `UPDATE notification_outbox SET state = 'pending', attempt_count = 0,
      reason_code = NULL, wecom_user_id = ?, next_attempt_at = ?, updated_at = ?
      WHERE id = ? AND scenario = 'task_deadline_changed' AND state IN ('failed', 'cancelled')`,
    ).run(safe(wecomUserIdSchema, wecomUserId), clock(), clock(), id);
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
    if (filter.instanceId !== undefined) {
      where += " AND instance_id = ?";
      args.push(filter.instanceId);
    }
    if (filter.mode !== undefined) {
      where += " AND json_extract(payload_json, '$.mode') = ?";
      args.push(filter.mode);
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

  function countConsumedSends(instanceId: string, excludeId?: number): number {
    const sql =
      "SELECT COUNT(*) AS count FROM notification_outbox WHERE instance_id = ? AND json_extract(payload_json, '$.mode') = 'send' AND state IN ('sending', 'accepted', 'unknown')" +
      (excludeId === undefined ? "" : " AND id <> ?");
    const args =
      excludeId === undefined ? [instanceId] : [instanceId, excludeId];
    return Number(db.prepare(sql).get(...args)?.count ?? 0);
  }

  function claimForDelivery(
    id: number,
    now: number,
    maxSendCount?: number,
  ):
    | { status: "missed" }
    | { status: "quota_exceeded"; row: OutboxRow }
    | { status: "claimed"; row: OutboxRow } {
    db.exec("BEGIN IMMEDIATE");
    try {
      const target = db
        .prepare(
          `SELECT ${outboxColumns} FROM notification_outbox
          WHERE id = ? AND state = 'pending' AND next_attempt_at <= ? AND attempt_count < max_attempts`,
        )
        .get(id, now);
      if (!target) {
        db.exec("COMMIT");
        return { status: "missed" };
      }
      const row = decodeOutbox(target);
      if (
        maxSendCount !== undefined &&
        row.payload.mode === "send" &&
        countConsumedSends(row.instanceId) >= maxSendCount
      ) {
        const cancelled = db
          .prepare(
            "UPDATE notification_outbox SET state = 'cancelled', reason_code = 'pilot_send_quota_reached', updated_at = ? WHERE id = ? AND state = 'pending' RETURNING " +
              outboxColumns,
          )
          .get(now, id);
        db.exec("COMMIT");
        return cancelled
          ? { status: "quota_exceeded", row: decodeOutbox(cancelled) }
          : { status: "missed" };
      }
      const claimed = db
        .prepare(
          "UPDATE notification_outbox SET state = 'sending', attempt_count = attempt_count + 1, reason_code = NULL, updated_at = ? WHERE id = ? AND state = 'pending' AND next_attempt_at <= ? AND attempt_count < max_attempts RETURNING " +
            outboxColumns,
        )
        .get(now, id, now);
      db.exec("COMMIT");
      return claimed
        ? { status: "claimed", row: decodeOutbox(claimed) }
        : { status: "missed" };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function isWithinSendQuota(
    instanceId: string,
    maxSendCount: number,
    excludeId?: number,
  ): boolean {
    return countConsumedSends(instanceId, excludeId) < maxSendCount;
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

  function findDeadlineChangeByZentaoAction(
    instanceId: string,
    actionId: number,
    deliveryMode: DeadlineChange["deliveryMode"] = "send",
  ): DeadlineChange | undefined {
    const row = db
      .prepare(
        `SELECT ${deadlineColumns} FROM task_deadline_changes
        WHERE instance_id = ? AND zentao_action_id = ? AND delivery_mode = ?`,
      )
      .get(instanceId, actionId, deliveryMode);
    return row && validate(deadlineRow, row);
  }

  function hasNativeDeadlineCoverage(
    instanceId: string,
    taskId: number,
    mode: DeadlineChange["deliveryMode"],
  ): boolean {
    // Risk round baselines record a date for the account, so only task-specific ledger rows prove coverage.
    return Boolean(
      db
        .prepare(
          `
      SELECT 1 FROM task_deadline_changes
        WHERE instance_id = ? AND task_id = ? AND delivery_mode = ? AND source = 'zentao_native'
      LIMIT 1
    `,
        )
        .get(instanceId, taskId, mode),
    );
  }

  function listUnlinkedBztDeadlineChanges(instanceId: string, taskId: number) {
    return db
      .prepare(
        `SELECT ${deadlineColumns} FROM task_deadline_changes
        WHERE instance_id = ? AND task_id = ? AND source = 'bzt_workbench' AND delivery_mode = 'send'
          AND zentao_action_id IS NULL AND write_state IN ('pending', 'unknown', 'confirmed')`,
      )
      .all(instanceId, taskId)
      .map((row) => validate(deadlineRow, row));
  }

  function recordDeadlineChange(input: DeadlineChangeInput): {
    created: boolean;
    row: DeadlineChange;
  } {
    const record = safe(deadlineInput, input);
    const result = db
      .prepare(
        `INSERT INTO task_deadline_changes(request_id, instance_id, task_id, operator_account, manager_account,
      old_deadline, new_deadline, reason, changed_at, write_state, comment_state, comment_action_id,
      zentao_action_id, source, action_link_state, previous_max_action_id, notify_state, outbox_id, updated_at, delivery_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`,
      )
      .run(
        record.requestId,
        record.instanceId,
        record.taskId,
        record.operatorAccount,
        record.managerAccount,
        record.oldDeadline,
        record.newDeadline,
        record.source === "zentao_native" &&
          record.reason !== nativeDeadlineBlankReason
          ? nativeDeadlinePrivateReason
          : record.reason,
        record.changedAt,
        record.writeState,
        record.commentState ?? "skipped",
        record.commentActionId ?? null,
        record.zentaoActionId ?? null,
        record.source ?? "bzt_workbench",
        record.actionLinkState ?? "unlinked",
        record.previousMaxActionId ?? null,
        record.notifyState,
        record.outboxId ?? null,
        clock(),
        record.deliveryMode ?? "send",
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
    if (data.zentaoActionId == null)
      return applyDeadlineChangePatch(requestId, data);

    db.exec("BEGIN IMMEDIATE");
    try {
      const change = findDeadlineChangeByRequestId(requestId);
      const owner =
        change &&
        findDeadlineChangeByZentaoAction(
          change.instanceId,
          data.zentaoActionId,
          change.deliveryMode,
        );
      if (owner && owner.requestId !== requestId) {
        data.zentaoActionId = null;
        data.actionLinkState = "needs_review";
      }
      const updated = applyDeadlineChangePatch(requestId, data);
      db.exec("COMMIT");
      return updated;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function claimNativeReviewActionForWorkbench(
    requestId: string,
    ownerRequestId: string | undefined,
    actionId: number,
    scope: Parameters<typeof recordDeadlineChangeScope>[1],
  ): DeadlineChange | undefined {
    db.exec("BEGIN IMMEDIATE");
    try {
      const change = findDeadlineChangeByRequestId(requestId);
      if (
        !change ||
        change.source !== "bzt_workbench" ||
        change.deliveryMode !== "send" ||
        (change.writeState !== "pending" && change.writeState !== "unknown") ||
        change.zentaoActionId !== null ||
        change.previousMaxActionId === null ||
        actionId <= change.previousMaxActionId
      ) {
        db.exec("COMMIT");
        return;
      }
      const owner = findDeadlineChangeByZentaoAction(
        change.instanceId,
        actionId,
        "send",
      );
      const matchesChange = (other: DeadlineChange) =>
        other.taskId === change.taskId &&
        other.operatorAccount === change.operatorAccount &&
        other.oldDeadline === change.oldDeadline &&
        other.newDeadline === change.newDeadline;
      if (
        owner?.requestId !== ownerRequestId ||
        (owner &&
          (owner.source !== "zentao_native" ||
            owner.actionLinkState !== "needs_review" ||
            owner.notifyState !== "skipped" ||
            !matchesChange(owner))) ||
        listUnlinkedBztDeadlineChanges(change.instanceId, change.taskId).some(
          (other) =>
            other.requestId !== requestId &&
            matchesChange(other) &&
            (other.previousMaxActionId === null ||
              actionId > other.previousMaxActionId),
        )
      ) {
        db.exec("COMMIT");
        return;
      }

      if (owner) {
        applyDeadlineChangePatch(owner.requestId, {
          zentaoActionId: null,
          actionLinkState: "unlinked",
          notifyState: "cancelled",
        });
        db.prepare(
          `UPDATE task_deadline_change_notifications
          SET state = 'cancelled', reason_code = 'linked_to_workbench', updated_at = ?
          WHERE request_id = ? AND recipient_key = '__review__'`,
        ).run(clock(), owner.requestId);
      }
      const result = applyDeadlineChangePatch(requestId, {
        writeState: "confirmed",
        zentaoActionId: actionId,
        actionLinkState: "linked",
        notifyState: "pending",
      });
      recordDeadlineChangeScope(requestId, scope);
      saveDeadlineChangeNotification({
        requestId,
        instanceId: change.instanceId,
        taskId: change.taskId,
        recipientKey: "__unrouted__",
        managerAccount: null,
        matchedRuleIds: [],
        state: "unrouted",
        reasonCode: "routing_unfinished",
      });
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function resolveDeadlineReview(
    instanceId: string,
    actor: string,
    raw: DeadlineReviewInput,
  ) {
    const input = safe(deadlineReviewInput, raw);
    db.exec("BEGIN IMMEDIATE");
    try {
      const native = findDeadlineChangeByRequestId(input.requestId);
      if (!native || native.instanceId !== instanceId)
        throw new BztError("NOT_FOUND", "未找到当前实例的任务改期记录。");
      if (
        native.source !== "zentao_native" ||
        native.deliveryMode !== "send" ||
        native.writeState !== "confirmed" ||
        native.actionLinkState !== "needs_review" ||
        native.notifyState !== "skipped" ||
        native.zentaoActionId === null
      )
        throw new BztError("RULE_VIOLATION", "当前改期记录不支持结案。");

      let result: DeadlineChange | undefined;
      if (input.resolution === "link_workbench") {
        const workbench = findDeadlineChangeByRequestId(
          input.workbenchRequestId,
        );
        if (
          !workbench ||
          workbench.source !== "bzt_workbench" ||
          workbench.instanceId !== instanceId ||
          workbench.deliveryMode !== "send" ||
          workbench.writeState !== "confirmed" ||
          workbench.zentaoActionId !== null ||
          workbench.actionLinkState === "linked" ||
          workbench.taskId !== native.taskId ||
          workbench.operatorAccount !== native.operatorAccount ||
          workbench.oldDeadline !== native.oldDeadline ||
          workbench.newDeadline !== native.newDeadline ||
          workbench.previousMaxActionId === null ||
          native.zentaoActionId <= workbench.previousMaxActionId
        )
          throw new BztError(
            "RULE_VIOLATION",
            "工作台回执已关联或与原生改期证据不一致。",
          );
        applyDeadlineChangePatch(native.requestId, {
          zentaoActionId: null,
          actionLinkState: "unlinked",
        });
        result = applyDeadlineChangePatch(workbench.requestId, {
          zentaoActionId: native.zentaoActionId,
          actionLinkState: "linked",
        });
      } else {
        result = applyDeadlineChangePatch(native.requestId, {
          actionLinkState: "linked",
          notifyState: "pending",
        });
        saveDeadlineChangeNotification({
          requestId: native.requestId,
          instanceId,
          taskId: native.taskId,
          recipientKey: "__unrouted__",
          managerAccount: null,
          matchedRuleIds: [],
          state: "unrouted",
          reasonCode: "routing_unfinished",
        });
      }
      if (!result)
        throw new BztError("PLAN_STALE", "改期记录已变化，请重新读取。");
      db.prepare(
        "UPDATE task_deadline_change_notifications SET state = 'remediated', reason_code = NULL, updated_at = ?" +
          " WHERE request_id = ? AND recipient_key = '__review__'",
      ).run(clock(), native.requestId);
      db.prepare(
        "INSERT INTO notification_admin_audit (instance_id, actor_account, action, target_key, summary, created_at)" +
          " VALUES (?, ?, 'deadline_review_resolve', ?, ?, ?)",
      ).run(
        instanceId,
        actor,
        native.requestId,
        JSON.stringify({
          resolution: input.resolution,
          zentaoActionId: native.zentaoActionId,
          ...(input.resolution === "link_workbench"
            ? { workbenchRequestId: input.workbenchRequestId }
            : {}),
        }),
        clock(),
      );
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function applyDeadlineChangePatch(
    requestId: string,
    data: DeadlineChangePatch,
  ) {
    const row = db
      .prepare(
        `UPDATE task_deadline_changes SET write_state = COALESCE(?, write_state),
      comment_state = COALESCE(?, comment_state),
      comment_action_id = CASE WHEN ? THEN ? ELSE comment_action_id END,
      zentao_action_id = CASE WHEN ? THEN ? ELSE zentao_action_id END,
      action_link_state = COALESCE(?, action_link_state),
      previous_max_action_id = CASE WHEN ? THEN ? ELSE previous_max_action_id END,
      notify_state = COALESCE(?, notify_state), manager_account = COALESCE(?, manager_account),
      outbox_id = CASE WHEN ? THEN ? ELSE outbox_id END, updated_at = ?
      WHERE request_id = ? RETURNING ` + deadlineColumns,
      )
      .get(
        data.writeState ?? null,
        data.commentState ?? null,
        Number(data.commentActionId !== undefined),
        data.commentActionId ?? null,
        Number(data.zentaoActionId !== undefined),
        data.zentaoActionId ?? null,
        data.actionLinkState ?? null,
        Number(data.previousMaxActionId !== undefined),
        data.previousMaxActionId ?? null,
        data.notifyState ?? null,
        data.managerAccount ?? null,
        Number(data.outboxId !== undefined),
        data.outboxId ?? null,
        clock(),
        requestId,
      );
    return row && validate(deadlineRow, row);
  }

  function claimDeadlineComment(
    requestId: string,
    reason?: "superseded_deadline_change",
  ): boolean {
    const result = db
      .prepare(
        `UPDATE task_deadline_changes
        SET comment_state = ?, comment_reason_code = ?, updated_at = ?
        WHERE request_id = ? AND write_state = 'confirmed' AND comment_state = 'skipped'`,
      )
      .run(reason ? "failed" : "pending", reason ?? null, clock(), requestId);
    return Number(result.changes) > 0;
  }

  function decodeDeadlineNotification(input: unknown): DeadlineNotification {
    const { matchedRuleIdsJson, reasonCode, outboxId, ...row } = validate(
      deadlineNotificationRow,
      input,
    );
    return {
      ...row,
      reasonCode: reasonCode ?? undefined,
      outboxId: outboxId ?? undefined,
      matchedRuleIds: validate(
        deadlineNotificationInput.shape.matchedRuleIds,
        JSON.parse(matchedRuleIdsJson),
      ),
    };
  }

  const deadlineNotificationsSelect = `SELECT ${deadlineNotificationColumns}
    FROM task_deadline_change_notifications n LEFT JOIN notification_outbox o ON o.id = n.outbox_id OR
      (n.outbox_id IS NULL AND o.dedupe_key = (SELECT delivery_mode FROM task_deadline_changes WHERE request_id = n.request_id)
        || ':deadline-change:' || n.request_id || ':' || n.task_id || ':' || n.recipient_key)`;

  function listDeadlineChangeNotifications(
    requestId: string,
  ): DeadlineNotification[] {
    return db
      .prepare(
        deadlineNotificationsSelect +
          " WHERE n.request_id = ? ORDER BY n.recipient_key",
      )
      .all(requestId)
      .map(decodeDeadlineNotification);
  }

  function listDeadlineNotificationsForRemediation(
    instanceId: string,
    limit = 100,
  ): DeadlineRemediation[] {
    return db
      .prepare(
        `SELECT notice.*, change.source, change.delivery_mode AS deliveryMode, change.action_link_state AS actionLinkState
        FROM (${deadlineNotificationsSelect} WHERE n.instance_id = ?) AS notice
        JOIN task_deadline_changes AS change ON change.request_id = notice.requestId
      WHERE state IN ('unrouted', 'mapping_missing', 'unauthorized', 'failed', 'skipped', 'simulated', 'unknown')
        OR (state = 'pending' AND outboxId IS NULL)
        ORDER BY updatedAt DESC, requestId, recipientKey LIMIT ?`,
      )
      .all(instanceId, validate(z.int().min(1).max(1000), limit))
      .map(
        ({ source, deliveryMode, actionLinkState: linkState, ...notice }) => ({
          ...decodeDeadlineNotification(notice),
          source: validate(deadlineSource, source),
          deliveryMode: validate(deadlineDeliveryMode, deliveryMode),
          actionLinkState: validate(actionLinkState, linkState),
        }),
      );
  }

  function saveDeadlineChangeNotification(
    data: DeadlineNotificationInput,
  ): void {
    const row = safe(deadlineNotificationInput, data);
    const now = clock();
    db.prepare(
      `INSERT INTO task_deadline_change_notifications
      (request_id, recipient_key, instance_id, task_id, manager_account, matched_rule_ids_json,
      state, reason_code, outbox_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id, recipient_key) DO UPDATE SET
        matched_rule_ids_json = excluded.matched_rule_ids_json, state = excluded.state,
        reason_code = excluded.reason_code, updated_at = excluded.updated_at,
        outbox_id = coalesce(excluded.outbox_id, task_deadline_change_notifications.outbox_id)
      WHERE task_deadline_change_notifications.state NOT IN ('accepted', 'unknown', 'simulated', 'remediated', 'cancelled')`,
    ).run(
      row.requestId,
      row.recipientKey,
      row.instanceId,
      row.taskId,
      row.managerAccount,
      JSON.stringify(row.matchedRuleIds),
      row.state,
      row.reasonCode ?? null,
      row.outboxId ?? null,
      now,
      now,
    );
  }

  function finishDeadlineNotificationRouting(requestId: string): void {
    db.prepare(
      `DELETE FROM task_deadline_change_notifications
      WHERE request_id = ? AND recipient_key = '__unrouted__' AND reason_code = 'routing_unfinished'`,
    ).run(requestId);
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
          " FROM task_deadline_changes WHERE instance_id = ? AND operator_account = ? AND source = 'bzt_workbench'" +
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

  const laterConfirmedTaskChange = `SELECT 1 FROM task_deadline_changes AS later
    WHERE later.instance_id = c.instance_id AND later.task_id = c.task_id
      AND later.write_state = 'confirmed' AND later.delivery_mode = 'send'
      AND (later.source = 'bzt_workbench' OR later.action_link_state = 'linked')
      AND (later.changed_at > c.changed_at
        OR (later.changed_at = c.changed_at AND later.id > c.id))`;

  // Reconnected operators also settle their own superseded skipped comments.
  function listPendingWorkbenchDeadlineChanges(
    instanceId: string,
    operatorAccounts: readonly string[] = [],
  ): DeadlineChange[] {
    return db
      .prepare(
        `SELECT ${deadlineColumns} FROM task_deadline_changes AS c
        WHERE instance_id = ? AND source = 'bzt_workbench' AND write_state = 'confirmed'
          AND (notify_state = 'pending' OR EXISTS (
            SELECT 1 FROM task_deadline_change_notifications AS routing
            WHERE routing.request_id = c.request_id
              AND routing.recipient_key = '__unrouted__' AND routing.reason_code = 'routing_unfinished'
          ) OR (comment_state = 'skipped' AND (
            operator_account IN (SELECT value FROM json_each(?))
            OR NOT EXISTS (${laterConfirmedTaskChange})
          )))
        ORDER BY changed_at, id`,
      )
      .all(instanceId, JSON.stringify(operatorAccounts))
      .map((row) => validate(deadlineRow, row));
  }

  function recordDeadlineChangeScope(
    requestId: string,
    scope: {
      product?: number | null;
      module?: number | null;
      project?: number | null;
      execution?: number | null;
    },
  ) {
    db.prepare(
      `INSERT INTO task_deadline_change_scopes
      (request_id, product_id, module_id, project_id, execution_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET
        product_id = COALESCE(task_deadline_change_scopes.product_id, excluded.product_id),
        module_id = COALESCE(task_deadline_change_scopes.module_id, excluded.module_id),
        project_id = COALESCE(task_deadline_change_scopes.project_id, excluded.project_id),
        execution_id = COALESCE(task_deadline_change_scopes.execution_id, excluded.execution_id)`,
    ).run(
      requestId,
      scope.product ?? null,
      scope.module ?? null,
      scope.project ?? null,
      scope.execution ?? null,
    );
  }

  function listDeadlineChangeProducts(
    requestIds: readonly string[],
  ): Map<string, number | null> {
    const result = new Map<string, number | null>();
    if (requestIds.length === 0) return result;
    const rowSchema = z.object({
      requestId: metadataKey,
      productId: id.nullable(),
    });
    const unique = [...new Set(requestIds)];
    for (let index = 0; index < unique.length; index += 500) {
      const chunk = unique.slice(index, index + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT request_id AS requestId, product_id AS productId
          FROM task_deadline_change_scopes WHERE request_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const raw of rows) {
        const row = validate(rowSchema, raw);
        result.set(row.requestId, row.productId);
      }
    }
    return result;
  }

  function hasLaterConfirmedDeadlineChange(
    instanceId: string,
    taskId: number,
    operatorAccount: string,
    newDeadline: string,
    afterChangedAt: number,
    excludeRequestId: string,
  ) {
    return (
      db
        .prepare(
          `SELECT 1 FROM task_deadline_changes
      WHERE instance_id = ? AND task_id = ? AND operator_account = ?
        AND new_deadline = ? AND write_state = 'confirmed' AND delivery_mode = 'send' AND request_id <> ?
        AND (source = 'bzt_workbench' OR action_link_state = 'linked')
        AND (changed_at > ? OR (changed_at = ? AND id >
          (SELECT id FROM task_deadline_changes WHERE request_id = ?)))
      LIMIT 1`,
        )
        .get(
          instanceId,
          taskId,
          operatorAccount,
          newDeadline,
          excludeRequestId,
          afterChangedAt,
          afterChangedAt,
          excludeRequestId,
        ) !== undefined
    );
  }

  function hasLaterConfirmedTaskChange(
    instanceId: string,
    taskId: number,
    afterChangedAt: number,
    excludeRequestId: string,
  ) {
    return (
      db
        .prepare(
          `SELECT 1 FROM task_deadline_changes
      WHERE instance_id = ? AND task_id = ? AND write_state = 'confirmed' AND delivery_mode = 'send'
        AND (source = 'bzt_workbench' OR action_link_state = 'linked')
        AND request_id <> ?
        AND (changed_at > ? OR (changed_at = ? AND id >
          (SELECT id FROM task_deadline_changes WHERE request_id = ?)))
      LIMIT 1`,
        )
        .get(
          instanceId,
          taskId,
          excludeRequestId,
          afterChangedAt,
          afterChangedAt,
          excludeRequestId,
        ) !== undefined
    );
  }

  function recordOutboxReview(
    instanceId: string,
    actor: string,
    outboxId: number,
    rawNote: string,
    action: "receipt_confirm" | "unknown_ack",
  ) {
    const note = sanitizeReviewEvidenceNote(rawNote, env);
    const now = clock();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          "SELECT state FROM notification_outbox WHERE instance_id = ? AND id = ?",
        )
        .get(instanceId, outboxId);
      if (!row) throw new BztError("NOT_FOUND", "未找到当前实例的通知记录。");
      const requiredState =
        action === "receipt_confirm" ? "accepted" : "unknown";
      if (row.state !== requiredState)
        throw new BztError("RULE_VIOLATION", "当前通知状态不支持此操作。");
      const alreadyReviewed = db
        .prepare(
          `SELECT 1 FROM notification_admin_audit
        WHERE instance_id = ? AND action = ? AND target_key = ?`,
        )
        .get(instanceId, action, String(outboxId));
      if (!alreadyReviewed) {
        if (action === "receipt_confirm")
          db.prepare(
            "INSERT INTO notification_receipt_confirmations VALUES (?, ?, ?, ?)",
          ).run(outboxId, actor, now, note);
        db.prepare(
          `INSERT INTO notification_admin_audit
          (instance_id, actor_account, action, target_key, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          instanceId,
          actor,
          action,
          String(outboxId),
          JSON.stringify(action === "unknown_ack" ? { note } : {}),
          now,
        );
      }
      db.exec("COMMIT");
      return { saved: true, outboxId };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function listOutbox(
    instanceId: string,
    filters: {
      state?: NotificationState;
      scenario?: z.infer<typeof notificationScenarioSchema>;
      query?: string;
      limit?: number;
      offset?: number;
    } = {},
  ) {
    const { state, scenario, query, limit = 50, offset = 0 } = filters;
    const conditions = ["o.instance_id = ?"];
    const values: (string | number)[] = [instanceId];
    if (state) {
      conditions.push("o.state = ?");
      values.push(state);
    }
    if (scenario) {
      conditions.push("o.scenario = ?");
      values.push(scenario);
    }
    if (query) {
      conditions.push(
        "(instr(lower(o.recipient_account), lower(?)) > 0 OR instr(lower(coalesce(o.wecom_user_id, '')), lower(?)) > 0 OR cast(o.object_id AS text) = ? OR o.event_version = ?)",
      );
      values.push(query, query, query.replace(/^#/, ""), query);
    }
    const where = conditions.join(" AND ");
    const total = Number(
      db
        .prepare(
          "SELECT count(*) AS count FROM notification_outbox o WHERE " + where,
        )
        .get(...values)?.count,
    );
    const acceptedConfirmed = Number(
      db
        .prepare(
          `SELECT count(*) AS count FROM notification_outbox o
      JOIN notification_receipt_confirmations r ON r.outbox_id = o.id WHERE o.instance_id = ? AND o.state = 'accepted'`,
        )
        .get(instanceId)?.count,
    );
    const counts = countsByState(instanceId);
    const items = db
      .prepare(
        `SELECT o.id, o.created_at AS createdAt, o.updated_at AS updatedAt,
      o.sent_at AS sentAt, o.scenario, o.object_type AS objectType, o.object_id AS objectId,
      o.recipient_account AS recipientAccount, o.wecom_user_id AS wecomUserId, o.state,
      o.reason_code AS reasonCode, o.attempt_count AS attemptCount, o.max_attempts AS maxAttempts,
      o.next_attempt_at AS nextAttemptAt, d.request_id AS requestId, n.recipient_key AS recipientKey,
      r.confirmed_by AS receiptConfirmedBy, r.confirmed_at AS receiptConfirmedAt, r.note AS receiptConfirmNote,
      json_extract(a.summary, '$.note') AS unknownAckNote,
      CASE WHEN d.request_id IS NOT NULL THEN '#' || o.object_id || ' · ' ||
        coalesce(nullif(d.old_deadline, ''), '未设置') || ' → ' ||
        coalesce(nullif(d.new_deadline, ''), '未设置') || ' · ' ||
        CASE WHEN ds.request_id IS NULL THEN '归属未记录' ELSE trim(
          coalesce('产品 #' || ds.product_id || ' ', '') || coalesce('模块 #' || ds.module_id || ' ', '') ||
          coalesce('项目 #' || ds.project_id || ' ', '') || coalesce('执行 #' || ds.execution_id, '')) END
        WHEN o.object_type = 'bug' THEN '#' || o.object_id || ' · ' || o.state || ' · 已确认 ' ||
          (SELECT count(DISTINCT ob.recipient_account) FROM notification_receipt_confirmations rb
            JOIN notification_outbox ob ON ob.id = rb.outbox_id
            WHERE ob.instance_id = o.instance_id AND ob.object_type = 'bug' AND ob.object_id = o.object_id) || ' 人'
        ELSE '#' || o.object_id END AS objectSummary
      FROM notification_outbox o
      LEFT JOIN notification_receipt_confirmations r ON r.outbox_id = o.id
      LEFT JOIN notification_admin_audit a ON a.id = (
        SELECT max(id) FROM notification_admin_audit
          WHERE instance_id = o.instance_id AND action = 'unknown_ack' AND target_key = cast(o.id AS text))
      LEFT JOIN task_deadline_changes d ON o.scenario = 'task_deadline_changed'
        AND d.instance_id = o.instance_id AND d.request_id = o.event_version
      LEFT JOIN task_deadline_change_notifications n ON n.request_id = d.request_id AND n.recipient_key = o.recipient_account
      LEFT JOIN task_deadline_change_scopes ds ON ds.request_id = d.request_id
      WHERE ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset)
      .map((row) => ({
        ...row,
        receiptConfirmed: row.receiptConfirmedAt != null,
        unknownAcked: row.unknownAckNote != null,
        canConfirmReceipt:
          row.state === "accepted" && row.receiptConfirmedAt == null,
        canAckUnknown: row.state === "unknown" && row.unknownAckNote == null,
        canRemediate:
          row.state === "failed" &&
          row.requestId != null &&
          row.recipientKey != null,
      }));
    return {
      total,
      counts: {
        ...counts,
        acceptedConfirmed,
        acceptedUnconfirmed: counts.accepted - acceptedConfirmed,
      },
      items,
    };
  }

  function countsByState(
    instanceId?: string,
    recipientAccount?: string,
  ): Record<NotificationState, number> {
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
        "SELECT state, COUNT(*) AS count FROM notification_outbox" +
          (instanceId === undefined ? "" : " WHERE instance_id = ?") +
          (recipientAccount === undefined
            ? ""
            : instanceId === undefined
              ? " WHERE recipient_account = ?"
              : " AND recipient_account = ?") +
          " GROUP BY state",
      )
      .all(
        ...[instanceId, recipientAccount].filter(
          (value) => value !== undefined,
        ),
      )) {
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
    findOutboxByKey,
    reopenFailedDeadlineOutbox,
    listDue,
    claimDue,
    claimForDelivery,
    isWithinSendQuota,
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
    findDeadlineChangeByZentaoAction,
    hasNativeDeadlineCoverage,
    claimNativeReviewActionForWorkbench,
    listUnlinkedBztDeadlineChanges,
    updateDeadlineChange,
    resolveDeadlineReview,
    claimDeadlineComment,
    listDeadlineChangesForOperator,
    listPendingWorkbenchDeadlineChanges,
    listDeadlineChangeNotifications,
    listDeadlineNotificationsForRemediation,
    saveDeadlineChangeNotification,
    finishDeadlineNotificationRouting,
    countsByState,
    listOutbox,
    recordOutboxReview,
    hasLaterConfirmedDeadlineChange,
    hasLaterConfirmedTaskChange,
    recordDeadlineChangeScope,
    listDeadlineChangeProducts,
    close: () => db.close(),
  };
}
