import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const riskScenarios = "('task_due_soon','task_due_today','task_overdue')";

/** 与通知账本共用数据库，启动恢复仍只由 NotificationHub 所有者执行。 */
export function taskNotificationControl(dataDir: string, clock: () => number) {
  const db = new DatabaseSync(join(dataDir, "notifications.db"), {
    timeout: 5000,
  });
  return {
    cancelObsolete(instanceId: string, taskId: number, oldDeadline: string) {
      db.prepare(
        "UPDATE notification_outbox SET state = 'cancelled', reason_code = 'task_deadline_changed', updated_at = ? " +
          "WHERE state = 'pending' AND instance_id = ? AND object_type = 'task' AND object_id = ? AND event_version = ? AND scenario IN " +
          riskScenarios,
      ).run(clock(), instanceId, taskId, oldDeadline);
    },
    cancelIncompatible(riskMode: string, adjustMode: string) {
      db.prepare(
        "UPDATE notification_outbox SET state = 'cancelled', reason_code = 'notification_mode_changed', updated_at = ? " +
          "WHERE state = 'pending' AND ((scenario IN " +
          riskScenarios +
          " AND json_extract(payload_json, '$.mode') <> ?) " +
          "OR (scenario = 'task_deadline_changed' AND json_extract(payload_json, '$.mode') <> ?))",
      ).run(clock(), riskMode, adjustMode);
    },
    reconcile() {
      db.prepare(
        "UPDATE task_deadline_changes AS change SET notify_state = item.state, updated_at = ? " +
          "FROM notification_outbox AS item WHERE change.outbox_id = item.id AND change.write_state = 'confirmed'" +
          " AND item.state <> 'sending' AND change.notify_state <> item.state",
      ).run(clock());
    },
    close: () => db.close(),
  };
}
