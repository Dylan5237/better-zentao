import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import { BztError } from "../errors.ts";
import { notificationStateSchema } from "../notification-contract.ts";
import { wecomOnlyPrincipalKeySchema } from "../principal.ts";
import {
  execSql,
  execute,
  queryAll,
  queryOne,
  toStoreError,
} from "./sqlite-support.ts";

const scopeKeySchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const bugIdSchema = z.int().positive();
const productIdSchema = z.int().positive();
const feedbackSchema = z.string().max(512).nullable();
const statusSchema = z.string().min(1).max(64);
const resolutionSchema = z.string().max(64).nullable();
const buildRefSchema = z.union([
  z.literal("trunk"),
  z.int().positive(),
  z.null(),
]);
const timestampSchema = z.int().nonnegative();
const flagSchema = z.union([z.literal(0), z.literal(1)]);
const fingerprint = z
  .string()
  .regex(/^[a-f0-9]{64}$/u)
  .nullable();
const terminalReason = z
  .enum(["bug_deleted", "bug_closed", "bug_not_found", "bug_detail_unreadable"])
  .nullable();
const stateFields = {
  detailFailCount: z.int().nonnegative(),
  terminalReason,
  listFingerprint: fingerprint,
  releaseFingerprint: fingerprint,
};

const updateSchema = z.strictObject({
  scopeKey: scopeKeySchema,
  bugId: bugIdSchema,
  productId: productIdSchema,
  openedAt: timestampSchema.nullish(),
  feedbackBy: feedbackSchema,
  status: statusSchema,
  resolution: resolutionSchema,
  resolvedBuildId: buildRefSchema,
  acceptedNotified: z.boolean(),
  releasedNotified: z.boolean(),
  releaseId: bugIdSchema.nullable(),
  terminalClosed: z.boolean(),
  detailFailCount: stateFields.detailFailCount.default(0),
  terminalReason: terminalReason.default(null),
  listFingerprint: fingerprint.default(null),
  releaseFingerprint: fingerprint.default(null),
  preLaunchExcluded: z.boolean().default(false),
});

const storedSchema = z
  .strictObject({
    scopeKey: scopeKeySchema,
    bugId: bugIdSchema,
    productId: productIdSchema,
    openedAt: timestampSchema.nullable(),
    feedbackBy: feedbackSchema,
    status: statusSchema,
    resolution: resolutionSchema,
    resolvedBuildId: z.string().nullable(),
    acceptedNotified: flagSchema,
    releasedNotified: flagSchema,
    releaseId: bugIdSchema.nullable(),
    terminalClosed: flagSchema,
    updatedAt: timestampSchema,
    preLaunchExcluded: flagSchema,
    ...stateFields,
  })
  .transform((row) => ({
    ...row,
    resolvedBuildId: decodeBuildRef(row.resolvedBuildId),
    acceptedNotified: row.acceptedNotified === 1,
    releasedNotified: row.releasedNotified === 1,
    terminalClosed: row.terminalClosed === 1,
    preLaunchExcluded: row.preLaunchExcluded === 1,
  }));

export type BugLifecycleTrack = z.output<typeof storedSchema>;
export type BugLifecycleTrackUpdate = z.input<typeof updateSchema>;

function decodeBuildRef(value: string | null): number | "trunk" | null {
  if (value === null || value === "trunk") return value;
  return z.int().positive().safeParse(Number(value)).data ?? null;
}

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "Bug 生命周期存储字段不合法。");
  return result.data;
}

const trackMigrations = {
  opened_at: "INTEGER",
  detail_fail_count:
    "INTEGER NOT NULL DEFAULT 0 CHECK (detail_fail_count >= 0)",
  terminal_reason: "TEXT",
  list_fingerprint: "TEXT",
  release_fingerprint: "TEXT",
  pre_launch_excluded:
    "INTEGER NOT NULL DEFAULT 0 CHECK (pre_launch_excluded IN (0,1))",
};
const trackMigrationColumns = Object.entries(trackMigrations).map(
  ([name, type]) => `${name} ${type}`,
);

const schemaSql = `
CREATE TABLE IF NOT EXISTS bug_lifecycle_tracks (
  scope_key TEXT NOT NULL,
  bug_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  feedback_by TEXT,
  status TEXT NOT NULL,
  resolution TEXT,
  resolved_build_id TEXT,
  accepted_notified INTEGER NOT NULL CHECK (accepted_notified IN (0,1)),
  released_notified INTEGER NOT NULL CHECK (released_notified IN (0,1)),
  release_id INTEGER,
  terminal_closed INTEGER NOT NULL CHECK (terminal_closed IN (0,1)),
  updated_at INTEGER NOT NULL,
  ${trackMigrationColumns.join(",\n  ")},
  PRIMARY KEY (scope_key, bug_id)
) STRICT;
CREATE TABLE IF NOT EXISTS bug_lifecycle_baselines (
  scope_key TEXT PRIMARY KEY,
  established_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS bug_launch_boundaries (
  scope_key TEXT PRIMARY KEY,
  enabled_at INTEGER NOT NULL CHECK (enabled_at >= 0),
  baseline_completed_at INTEGER CHECK (baseline_completed_at >= enabled_at),
  max_historical_bug_id INTEGER CHECK (max_historical_bug_id >= 0),
  CHECK ((baseline_completed_at IS NULL) = (max_historical_bug_id IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS bug_reporter_notifications (
  scope_key TEXT NOT NULL,
  bug_id INTEGER NOT NULL CHECK (bug_id > 0),
  recipient_account TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('accepted', 'released')),
  state TEXT NOT NULL CHECK (state IN ('pending','sending','accepted','failed','unknown','cancelled','simulated')),
  outbox_id INTEGER,
  release_id INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, bug_id, recipient_account, event_type)
) STRICT;
CREATE INDEX IF NOT EXISTS bug_reporter_outbox
  ON bug_reporter_notifications (outbox_id) WHERE outbox_id IS NOT NULL;
`;

const trackColumns = `scope_key AS scopeKey, bug_id AS bugId, product_id AS productId,
  feedback_by AS feedbackBy, status, resolution, resolved_build_id AS resolvedBuildId,
  accepted_notified AS acceptedNotified, released_notified AS releasedNotified,
  release_id AS releaseId, terminal_closed AS terminalClosed, updated_at AS updatedAt,
  detail_fail_count AS detailFailCount, terminal_reason AS terminalReason,
  list_fingerprint AS listFingerprint, release_fingerprint AS releaseFingerprint,
  pre_launch_excluded AS preLaunchExcluded, opened_at AS openedAt`;
const launchBoundary = z.strictObject({
  enabledAt: timestampSchema,
  baselineCompletedAt: timestampSchema.nullable(),
  maxHistoricalBugId: z.int().nonnegative().nullable(),
});
const recipientAccountSchema = z.union([
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
  wecomOnlyPrincipalKeySchema,
]);
const reporterSchema = z.strictObject({
  scopeKey: scopeKeySchema,
  bugId: bugIdSchema,
  recipientAccount: recipientAccountSchema,
  eventType: z.enum(["accepted", "released"]),
  state: notificationStateSchema,
  outboxId: bugIdSchema.nullable(),
  releaseId: bugIdSchema.nullable(),
});
const reporterRow = reporterSchema.extend({ updatedAt: timestampSchema });
export type BugLaunchBoundary = z.output<typeof launchBoundary>;

export function openBugLifecycleStore(config: {
  readonly dataDir: string;
  readonly clock: Clock;
}) {
  const { clock } = config;
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(config.dataDir, "bug-lifecycle.db"), {
    timeout: 5000,
  });
  try {
    execSql(db, schemaSql, "建立 Bug 生命周期表");
    const missingColumns = () => {
      const columns = queryAll(
        db,
        "PRAGMA table_info(bug_lifecycle_tracks)",
        [],
        z.object({ name: z.string() }),
        "读取 Bug 生命周期列",
      );
      return trackMigrationColumns.filter(
        (definition) =>
          !columns.some(({ name }) => definition.startsWith(name + " ")),
      );
    };
    if (missingColumns().length > 0)
      transaction(() => {
        for (const definition of missingColumns())
          db.exec(`ALTER TABLE bug_lifecycle_tracks ADD COLUMN ${definition}`);
      });
  } catch (error) {
    db.close();
    throw error;
  }

  function get(scopeKey: string, bugId: number) {
    return queryOne(
      db,
      "SELECT " +
        trackColumns +
        " FROM bug_lifecycle_tracks WHERE scope_key = ? AND bug_id = ?",
      [validate(scopeKeySchema, scopeKey), validate(bugIdSchema, bugId)],
      storedSchema,
      "读取 Bug 生命周期",
    );
  }

  function list(scopeKey: string): BugLifecycleTrack[] {
    return queryAll(
      db,
      "SELECT " +
        trackColumns +
        " FROM bug_lifecycle_tracks WHERE scope_key = ? ORDER BY bug_id",
      [validate(scopeKeySchema, scopeKey)],
      storedSchema,
      "读取 Bug 生命周期",
    );
  }

  function transaction(write: () => void): void {
    execSql(db, "BEGIN IMMEDIATE", "开始 Bug 生命周期事务");
    try {
      write();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw toStoreError("写入 Bug 生命周期", error);
    }
  }

  function upsertTracks(
    inputs: readonly BugLifecycleTrackUpdate[],
    baselineScope?: string,
    establishLaunch = false,
  ): void {
    if (inputs.length === 0 && baselineScope === undefined) return;
    const tracks = inputs.map((input) => validate(updateSchema, input));
    const now = clock();
    transaction(() => {
      const save = db.prepare(
        `INSERT INTO bug_lifecycle_tracks (scope_key, bug_id, product_id, feedback_by, status,
        resolution, resolved_build_id, accepted_notified, released_notified, release_id,
        terminal_closed, updated_at, detail_fail_count, terminal_reason, list_fingerprint, release_fingerprint, pre_launch_excluded, opened_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key, bug_id) DO UPDATE SET
        product_id = excluded.product_id, feedback_by = excluded.feedback_by,
        status = excluded.status, resolution = excluded.resolution,
        resolved_build_id = excluded.resolved_build_id,
        accepted_notified = excluded.accepted_notified,
        released_notified = excluded.released_notified,
        release_id = excluded.release_id, terminal_closed = excluded.terminal_closed,
        updated_at = excluded.updated_at, detail_fail_count = excluded.detail_fail_count,
        terminal_reason = excluded.terminal_reason, list_fingerprint = excluded.list_fingerprint,
        release_fingerprint = excluded.release_fingerprint,
        opened_at = COALESCE(excluded.opened_at, bug_lifecycle_tracks.opened_at),
        pre_launch_excluded = MAX(bug_lifecycle_tracks.pre_launch_excluded, excluded.pre_launch_excluded)`,
      );
      for (const track of tracks)
        save.run(
          track.scopeKey,
          track.bugId,
          track.productId,
          track.feedbackBy,
          track.status,
          track.resolution,
          track.resolvedBuildId === null ? null : String(track.resolvedBuildId),
          track.acceptedNotified ? 1 : 0,
          track.releasedNotified ? 1 : 0,
          track.releaseId,
          track.terminalClosed ? 1 : 0,
          now,
          track.detailFailCount,
          track.terminalReason,
          track.listFingerprint,
          track.releaseFingerprint,
          track.preLaunchExcluded ? 1 : 0,
          track.openedAt ?? null,
        );
      if (baselineScope !== undefined) {
        markBaseline(baselineScope);
        if (establishLaunch) {
          // 旧版未记录正式启用边界，任何已跟踪记录都保守归入历史。
          db.prepare(
            `UPDATE bug_lifecycle_tracks SET
            pre_launch_excluded = 1, feedback_by = NULL, accepted_notified = 1, released_notified = 1
            WHERE scope_key = ?`,
          ).run(baselineScope);
          const completed = db
            .prepare(
              `UPDATE bug_launch_boundaries SET
            baseline_completed_at = ?, max_historical_bug_id =
              (SELECT COALESCE(MAX(bug_id), 0) FROM bug_lifecycle_tracks WHERE scope_key = ?)
            WHERE scope_key = ? AND baseline_completed_at IS NULL`,
            )
            .run(now, baselineScope, baselineScope);
          if (!completed.changes)
            throw new BztError(
              "INVALID_INPUT",
              "Bug 正式基线缺少启用边界或已经完成。",
            );
        }
      }
    });
  }

  function upsert(input: BugLifecycleTrackUpdate): BugLifecycleTrack {
    upsertTracks([input]);
    const saved = get(input.scopeKey, input.bugId);
    if (!saved) throw new BztError("NOT_FOUND", "无法读取 Bug 生命周期记录。");
    return saved;
  }

  function hasBaseline(scopeKey: string): boolean {
    return (
      queryOne(
        db,
        "SELECT established_at AS establishedAt FROM bug_lifecycle_baselines WHERE scope_key = ?",
        [validate(scopeKeySchema, scopeKey)],
        z.strictObject({ establishedAt: timestampSchema }),
        "读取 Bug 生命周期基线",
      ) !== undefined
    );
  }

  function markBaseline(scopeKey: string): void {
    execute(
      db,
      `INSERT INTO bug_lifecycle_baselines (scope_key, established_at) VALUES (?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET established_at = excluded.established_at`,
      [validate(scopeKeySchema, scopeKey), clock()],
      "写入 Bug 生命周期基线",
    );
  }

  function getLaunchBoundary(scopeKey: string): BugLaunchBoundary | undefined {
    return queryOne(
      db,
      `SELECT enabled_at AS enabledAt, baseline_completed_at AS baselineCompletedAt,
      max_historical_bug_id AS maxHistoricalBugId FROM bug_launch_boundaries WHERE scope_key = ?`,
      [validate(scopeKeySchema, scopeKey)],
      launchBoundary,
      "读取 Bug 启用边界",
    );
  }

  function beginLaunch(scopeKey: string): BugLaunchBoundary {
    const existing = getLaunchBoundary(scopeKey);
    if (existing) return existing;
    execute(
      db,
      `INSERT INTO bug_launch_boundaries (scope_key, enabled_at) VALUES (?, ?)
      ON CONFLICT(scope_key) DO NOTHING`,
      [scopeKey, clock()],
      "写入 Bug 启用边界",
    );
    const boundary = getLaunchBoundary(scopeKey);
    if (!boundary) throw new BztError("NOT_FOUND", "未找到 Bug 启用边界。");
    return boundary;
  }

  function listReporterNotifications(scopeKey: string) {
    return queryAll(
      db,
      `SELECT scope_key AS scopeKey, bug_id AS bugId,
      recipient_account AS recipientAccount, event_type AS eventType, state,
      outbox_id AS outboxId, release_id AS releaseId, updated_at AS updatedAt
      FROM bug_reporter_notifications WHERE scope_key = ?`,
      [validate(scopeKeySchema, scopeKey)],
      reporterRow,
      "读取 Bug 逐人通知",
    );
  }

  function saveReporterNotification(
    input: z.input<typeof reporterSchema>,
  ): void {
    const row = validate(reporterSchema, input);
    execute(
      db,
      `INSERT INTO bug_reporter_notifications
      (scope_key, bug_id, recipient_account, event_type, state, outbox_id, release_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key, bug_id, recipient_account, event_type) DO UPDATE SET
      state=excluded.state, outbox_id=excluded.outbox_id, release_id=excluded.release_id, updated_at=excluded.updated_at
      WHERE (excluded.outbox_id >= bug_reporter_notifications.outbox_id OR bug_reporter_notifications.outbox_id IS NULL)
      AND (excluded.state <> bug_reporter_notifications.state OR excluded.outbox_id IS NOT bug_reporter_notifications.outbox_id)
      AND (bug_reporter_notifications.state <> 'cancelled' OR excluded.state NOT IN ('pending', 'sending')
        OR excluded.outbox_id IS NOT bug_reporter_notifications.outbox_id)`,
      [
        row.scopeKey,
        row.bugId,
        row.recipientAccount,
        row.eventType,
        row.state,
        row.outboxId,
        row.releaseId,
        clock(),
      ],
      "写入 Bug 逐人通知",
    );
  }

  function cancelPendingReporterNotifications(
    scopeKey: string,
    bugId: number,
  ): void {
    execute(
      db,
      `UPDATE bug_reporter_notifications SET state = 'cancelled', updated_at = ?
      WHERE scope_key IN (?, ?) AND bug_id = ? AND state IN ('pending', 'sending')`,
      [
        clock(),
        validate(scopeKeySchema, scopeKey),
        scopeKey + ":dry-run",
        validate(bugIdSchema, bugId),
      ],
      "取消 Bug 逐人待发通知",
    );
  }

  function cancelPendingReporterNotificationsForRecipient(
    instanceId: string,
    recipientAccount: string,
  ): void {
    const prefix =
      validate(
        scopeKeySchema.refine((value) => !value.includes(":product:")),
        instanceId,
      ) + ":product:";
    const account = validate(recipientAccountSchema, recipientAccount);
    execute(
      db,
      `UPDATE bug_reporter_notifications SET state = 'cancelled', updated_at = ?
      WHERE substr(scope_key, 1, ?) = ?
        AND recipient_account = ?
        AND state = 'pending'`,
      [clock(), prefix.length, prefix, account],
      "撤销接收者时取消 Bug 逐人待发通知",
    );
  }

  function updateReporterState(
    outboxId: number,
    state: z.input<typeof notificationStateSchema>,
  ): void {
    const next = validate(notificationStateSchema, state);
    execute(
      db,
      `UPDATE bug_reporter_notifications SET state = ?, updated_at = ?
      WHERE outbox_id = ? AND state <> ?
        AND (state <> 'cancelled' OR ? NOT IN ('pending', 'sending'))`,
      [next, clock(), validate(bugIdSchema, outboxId), next, next],
      "同步 Bug 通知回执",
    );
  }

  return {
    get,
    list,
    upsert,
    upsertTracks,
    hasBaseline,
    markBaseline,
    getLaunchBoundary,
    beginLaunch,
    listReporterNotifications,
    saveReporterNotification,
    updateReporterState,
    cancelPendingReporterNotifications,
    cancelPendingReporterNotificationsForRecipient,
    listLaunchBoundaries(instanceId: string) {
      const prefix = instanceId + ":product:";
      return queryAll(
        db,
        `SELECT b.scope_key AS scopeKey, enabled_at AS enabledAt,
        baseline_completed_at AS baselineCompletedAt, max_historical_bug_id AS maxHistoricalBugId,
        (SELECT COUNT(*) FROM bug_lifecycle_tracks t WHERE t.scope_key = b.scope_key
          AND t.pre_launch_excluded = 1) AS historicalCount
        FROM bug_launch_boundaries b WHERE substr(b.scope_key,1,?) = ? ORDER BY b.scope_key`,
        [prefix.length, prefix],
        launchBoundary.extend({
          scopeKey: scopeKeySchema,
          historicalCount: z.int().nonnegative(),
        }),
        "读取 Bug 上线边界概览",
      );
    },
    close: (): void => db.close(),
  };
}

export type BugLifecycleStore = ReturnType<typeof openBugLifecycleStore>;
