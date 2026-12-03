import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const snapshotSchema = z.object({
  taskIds: z
    .string()
    .transform((value): unknown => JSON.parse(value))
    .pipe(z.array(z.int().positive())),
});
const deliverySchema = z.object({ id: z.int(), taskId: z.int().positive() });

export type PilotDeliveryResult =
  "accepted" | "failed" | "unknown" | "simulated";

export class TaskPilotStore {
  private readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly scope: string,
  ) {
    this.db = new DatabaseSync(path, { timeout: 500 });
    try {
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS task_pilot_baselines (" +
          "scope TEXT PRIMARY KEY, task_ids TEXT NOT NULL) STRICT;" +
          "CREATE TABLE IF NOT EXISTS task_pilot_outbox (" +
          "id INTEGER PRIMARY KEY, scope TEXT NOT NULL, task_id INTEGER NOT NULL," +
          "state TEXT NOT NULL CHECK (state IN ('queued','sending','accepted','failed','unknown','simulated','cancelled'))," +
          "updated_at INTEGER NOT NULL) STRICT;" +
          "CREATE INDEX IF NOT EXISTS task_pilot_outbox_scope_state " +
          "ON task_pilot_outbox (scope, state, id);",
      );
      // The server holds an exclusive data directory lock on startup.
      this.db
        .prepare(
          "UPDATE task_pilot_outbox SET state = 'unknown' WHERE scope = ? AND state = 'sending'",
        )
        .run(scope);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  baseline(): number[] | undefined {
    const row = this.db
      .prepare(
        "SELECT task_ids AS taskIds FROM task_pilot_baselines WHERE scope = ?",
      )
      .get(this.scope);
    return row === undefined ? undefined : snapshotSchema.parse(row).taskIds;
  }

  pending() {
    return z
      .array(deliverySchema)
      .parse(
        this.db
          .prepare(
            "SELECT id, task_id AS taskId FROM task_pilot_outbox " +
              "WHERE scope = ? AND state = 'queued' ORDER BY id",
          )
          .all(this.scope),
      );
  }

  reconcile(
    ownedIds: ReadonlySet<number>,
    newAssignments: ReadonlySet<number>,
    cancelled: readonly { id: number }[],
    now: number,
    canCommit: () => boolean,
  ): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO task_pilot_baselines (scope, task_ids) VALUES (?, ?) " +
            "ON CONFLICT (scope) DO UPDATE SET task_ids = excluded.task_ids",
        )
        .run(this.scope, JSON.stringify([...ownedIds]));
      const cancel = this.db.prepare(
        "UPDATE task_pilot_outbox SET state = 'cancelled', updated_at = ? " +
          "WHERE scope = ? AND id = ? AND state = 'queued'",
      );
      for (const { id } of cancelled) cancel.run(now, this.scope, id);
      const enqueue = this.db.prepare(
        "INSERT INTO task_pilot_outbox (scope, task_id, state, updated_at) VALUES (?, ?, 'queued', ?)",
      );
      for (const taskId of newAssignments) enqueue.run(this.scope, taskId, now);
      const commit = canCommit();
      this.db.exec(commit ? "COMMIT" : "ROLLBACK");
      return commit;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claim(id: number, now: number): boolean {
    return (
      this.db
        .prepare(
          "UPDATE task_pilot_outbox SET state = 'sending', updated_at = ? " +
            "WHERE scope = ? AND id = ? AND state = 'queued'",
        )
        .run(now, this.scope, id).changes === 1
    );
  }

  settleClaim(
    id: number,
    state: PilotDeliveryResult | "queued",
    now: number,
  ): void {
    this.db
      .prepare(
        "UPDATE task_pilot_outbox SET state = ?, updated_at = ? " +
          "WHERE scope = ? AND id = ? AND state = 'sending'",
      )
      .run(state, now, this.scope, id);
  }

  close(): void {
    this.db.close();
  }
}
