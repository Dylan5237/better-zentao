import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  taskRiskGapSchema,
  type TaskRiskGap,
} from "../notification-contract.ts";

const riskScenarios = "('task_due_soon','task_due_today','task_overdue')";
const scanningScenarios =
  "('task_due_soon','task_due_today','task_overdue','task_daily_digest','task_assigned')";
const initialCooldown = 15 * 60 * 1000;
const maximumCooldown = 60 * 60 * 1000;
const gapsSchema = z.array(taskRiskGapSchema);
const roundRow = z.object({
  revision: z.int().nonnegative(),
  nextRetryAfterMs: z.int().nullable(),
  gapsJson: z.string(),
});

export function taskRiskBaselineKey(
  instanceId: string,
  account: string,
  mode: "dry-run" | "send",
): string {
  return ["cr015a", instanceId, account, mode].join(":");
}

/** 与通知账本共用数据库，启动恢复仍只由 NotificationHub 所有者执行。 */
export function taskNotificationControl(dataDir: string, clock: () => number) {
  const db = new DatabaseSync(join(dataDir, "notifications.db"), {
    timeout: 5000,
  });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS task_risk_rounds (
      scope_key TEXT PRIMARY KEY,
      work_day TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      partial_count INTEGER NOT NULL DEFAULT 0,
      next_retry_after_ms INTEGER,
      gaps_json TEXT NOT NULL DEFAULT '[]'
    ) STRICT`);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    getRiskRound(key: string, day: string) {
      db.prepare(
        `INSERT INTO task_risk_rounds(scope_key, work_day) VALUES (?, ?)
        ON CONFLICT(scope_key) DO UPDATE SET work_day = excluded.work_day, partial_count = 0,
          next_retry_after_ms = NULL, gaps_json = '[]'
        WHERE task_risk_rounds.work_day <> excluded.work_day`,
      ).run(key, day);
      const row = roundRow.parse(
        db
          .prepare(
            `SELECT revision, next_retry_after_ms AS nextRetryAfterMs,
        gaps_json AS gapsJson FROM task_risk_rounds WHERE scope_key = ?`,
          )
          .get(key),
      );
      return {
        revision: row.revision,
        nextRetryAfterMs: row.nextRetryAfterMs,
        gaps: gapsSchema.parse(JSON.parse(row.gapsJson)),
      };
    },
    recordPartialRiskRound(
      key: string,
      day: string,
      revision: number,
      gaps: readonly TaskRiskGap[],
    ) {
      db.prepare(
        `UPDATE task_risk_rounds SET partial_count = min(partial_count + 1, 3),
        next_retry_after_ms = ? + min(?, ? * (1 << partial_count)), gaps_json = ?
        WHERE scope_key = ? AND work_day = ? AND revision = ?`,
      ).run(
        clock(),
        maximumCooldown,
        initialCooldown,
        JSON.stringify(gapsSchema.parse(gaps)),
        key,
        day,
        revision,
      );
    },
    completeRiskRound(key: string, day: string, revision: number): boolean {
      return (
        db
          .prepare(
            `UPDATE task_risk_rounds SET partial_count = 0,
        next_retry_after_ms = NULL, gaps_json = '[]'
        WHERE scope_key = ? AND work_day = ? AND revision = ?`,
          )
          .run(key, day, revision).changes !== 0
      );
    },
    invalidateRiskBaseline(instanceId: string, account: string) {
      const dryRun = taskRiskBaselineKey(instanceId, account, "dry-run");
      const send = taskRiskBaselineKey(instanceId, account, "send");
      const policyDryRun = ["task-policy", instanceId, account, "dry-run"].join(
        ":",
      );
      const policySend = ["task-policy", instanceId, account, "send"].join(":");
      db.exec("BEGIN IMMEDIATE");
      try {
        // 递增版本后，旧扫描不能补写已经失效的当日基线或退避。
        db.prepare(
          `UPDATE task_risk_rounds SET revision = revision + 1, partial_count = 0,
          next_retry_after_ms = NULL, gaps_json = '[]' WHERE scope_key IN (?, ?, ?, ?)`,
        ).run(dryRun, send, policyDryRun, policySend);
        db.prepare(
          "DELETE FROM notification_baselines WHERE scope_key IN (?, ?)",
        ).run(dryRun, send);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    cancelObsolete(instanceId: string, taskId: number, oldDeadline: string) {
      db.prepare(
        "UPDATE notification_outbox SET state = 'cancelled', reason_code = 'task_deadline_changed', updated_at = ? " +
          "WHERE state = 'pending' AND instance_id = ? AND object_type = 'task' AND object_id = ? AND event_version = ? AND scenario IN " +
          riskScenarios,
      ).run(clock(), instanceId, taskId, oldDeadline);
    },
    cancelIncompatible(
      riskMode: string,
      adjustMode: string,
      unifiedPolicy = false,
      bugMode = "off",
      instanceId?: string,
    ) {
      db.prepare(
        "UPDATE notification_outbox SET state = 'cancelled', reason_code = 'notification_mode_changed', updated_at = ? " +
          "WHERE state = 'pending' AND (? IS NULL OR instance_id = ?) AND ((scenario IN " +
          scanningScenarios +
          " AND (json_extract(payload_json, '$.mode') <> ? OR " +
          " (scenario = 'task_due_soon' AND ?) OR " +
          " (scenario IN ('task_due_today', 'task_overdue') AND (instr(dedupe_key, ':task-policy:') > 0) <> ?) OR " +
          " (scenario IN ('task_daily_digest', 'task_assigned') AND NOT ?))) " +
          "OR (scenario = 'task_deadline_changed' AND json_extract(payload_json, '$.mode') <> " +
          " CASE WHEN instr(dedupe_key, ':zentao-action:') > 0 THEN ? ELSE ? END) " +
          "OR (scenario IN ('bug_accepted', 'bug_released') AND json_extract(payload_json, '$.mode') <> ?))",
      ).run(
        clock(),
        instanceId ?? null,
        instanceId ?? null,
        riskMode,
        Number(unifiedPolicy),
        Number(unifiedPolicy),
        Number(unifiedPolicy),
        riskMode,
        adjustMode,
        bugMode,
      );
    },
    reconcile() {
      db.prepare(
        `UPDATE task_deadline_changes AS change SET notify_state = 'unknown', updated_at = ?
         WHERE change.write_state = 'confirmed' AND change.notify_state <> 'unknown'
           AND NOT (change.source = 'bzt_workbench' AND EXISTS (
             SELECT 1 FROM task_deadline_change_notifications AS routing
             WHERE routing.request_id = change.request_id AND routing.recipient_key = '__unrouted__'
               AND routing.reason_code = 'routing_unfinished'))
           AND EXISTS (SELECT 1 FROM task_deadline_change_notifications AS notice
             JOIN notification_outbox AS item ON item.id = notice.outbox_id
             WHERE notice.request_id = change.request_id AND item.state = 'unknown')`,
      ).run(clock());
      db.prepare(
        "UPDATE task_deadline_changes AS change SET notify_state = item.state, updated_at = ? " +
          "FROM notification_outbox AS item WHERE change.outbox_id = item.id AND change.write_state = 'confirmed'" +
          " AND NOT EXISTS (SELECT 1 FROM task_deadline_change_notifications n WHERE n.request_id = change.request_id)" +
          " AND item.state <> 'sending' AND change.notify_state <> item.state",
      ).run(clock());
    },
    close: () => db.close(),
  };
}

export type TaskRiskControl = Pick<
  ReturnType<typeof taskNotificationControl>,
  "getRiskRound" | "recordPartialRiskRound" | "completeRiskRound"
>;
