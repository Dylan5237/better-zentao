import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import { BztError } from "../errors.ts";
import { execSql, execute, queryAll, queryOne } from "./sqlite-support.ts";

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

const updateSchema = z.strictObject({
  scopeKey: scopeKeySchema,
  bugId: bugIdSchema,
  productId: productIdSchema,
  feedbackBy: feedbackSchema,
  status: statusSchema,
  resolution: resolutionSchema,
  resolvedBuildId: buildRefSchema,
  acceptedNotified: z.boolean(),
  releasedNotified: z.boolean(),
  releaseId: bugIdSchema.nullable(),
  terminalClosed: z.boolean(),
});

const storedSchema = z
  .strictObject({
    scopeKey: scopeKeySchema,
    bugId: bugIdSchema,
    productId: productIdSchema,
    feedbackBy: feedbackSchema,
    status: statusSchema,
    resolution: resolutionSchema,
    resolvedBuildId: z.string().nullable(),
    acceptedNotified: flagSchema,
    releasedNotified: flagSchema,
    releaseId: bugIdSchema.nullable(),
    terminalClosed: flagSchema,
    updatedAt: timestampSchema,
  })
  .transform((row) => ({
    scopeKey: row.scopeKey,
    bugId: row.bugId,
    productId: row.productId,
    feedbackBy: row.feedbackBy,
    status: row.status,
    resolution: row.resolution,
    resolvedBuildId: decodeBuildRef(row.resolvedBuildId),
    acceptedNotified: row.acceptedNotified === 1,
    releasedNotified: row.releasedNotified === 1,
    releaseId: row.releaseId,
    terminalClosed: row.terminalClosed === 1,
    updatedAt: row.updatedAt,
  }));

export type BugLifecycleTrack = z.output<typeof storedSchema>;
export type BugLifecycleTrackUpdate = z.output<typeof updateSchema>;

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
  PRIMARY KEY (scope_key, bug_id)
) STRICT;
CREATE TABLE IF NOT EXISTS bug_lifecycle_baselines (
  scope_key TEXT PRIMARY KEY,
  established_at INTEGER NOT NULL
) STRICT;
`;

const trackColumns = `scope_key AS scopeKey, bug_id AS bugId, product_id AS productId,
  feedback_by AS feedbackBy, status, resolution, resolved_build_id AS resolvedBuildId,
  accepted_notified AS acceptedNotified, released_notified AS releasedNotified,
  release_id AS releaseId, terminal_closed AS terminalClosed, updated_at AS updatedAt`;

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

  function upsert(input: BugLifecycleTrackUpdate): BugLifecycleTrack {
    const track = validate(updateSchema, input);
    execute(
      db,
      `INSERT INTO bug_lifecycle_tracks (scope_key, bug_id, product_id, feedback_by, status,
        resolution, resolved_build_id, accepted_notified, released_notified, release_id,
        terminal_closed, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key, bug_id) DO UPDATE SET
        product_id = excluded.product_id, feedback_by = excluded.feedback_by,
        status = excluded.status, resolution = excluded.resolution,
        resolved_build_id = excluded.resolved_build_id,
        accepted_notified = excluded.accepted_notified,
        released_notified = excluded.released_notified,
        release_id = excluded.release_id, terminal_closed = excluded.terminal_closed,
        updated_at = excluded.updated_at`,
      [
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
        clock(),
      ],
      "写入 Bug 生命周期",
    );
    const saved = get(track.scopeKey, track.bugId);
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

  return {
    get,
    list,
    upsert,
    hasBaseline,
    markBaseline,
    close: (): void => db.close(),
  };
}

export type BugLifecycleStore = ReturnType<typeof openBugLifecycleStore>;
