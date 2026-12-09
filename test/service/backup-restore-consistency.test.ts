import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
import { openNotificationAdminConfigStore } from "../../src/core/store/notification-admin-config-store.ts";
import { taskNotifyPolicySchema } from "../../src/core/dto/task-notification.ts";
import {
  openNotificationStore,
  type OutboxInput,
} from "../../src/core/store/notification-store.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { createBugLifecycleNotifier } from "../../src/services/bug-lifecycle-notify.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import { mockReadClient } from "../contract/read-fixture.ts";

const now = Date.UTC(2026, 11, 4, 2);
const clock = () => now;
const instanceId = "primary";
const scopeKey = "primary:product:29";
const historicalBug = {
  scopeKey,
  bugId: 42,
  productId: 29,
  feedbackBy: null,
  status: "active",
  resolution: null,
  resolvedBuildId: null,
  acceptedNotified: false,
  releasedNotified: false,
  releaseId: null,
  terminalClosed: false,
};

it("rejects a WeCom-only manager in startup seed data", () => {
  const root = mkdtempSync(join(tmpdir(), "bzt-manager-seed-"));
  const settings = openNotificationAdminConfigStore({ dataDir: root, clock });
  try {
    expect(() =>
      settings.seed(
        instanceId,
        [
          {
            id: "bad-rule",
            instanceId,
            managerAccount: "wecom:external",
            scope: { type: "product", productId: 29 },
            enabled: true,
          },
        ],
        taskNotifyPolicySchema.parse({}),
      ),
    ).toThrow();
    expect(settings.listManagerScopes(instanceId)).toEqual([]);
  } finally {
    settings.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reopens rollback databases with the transferred deadline action, revoked grant and historical Bug boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "bzt-m1-rollback-"));
  const live = join(root, "live");
  const restored = join(root, "restored");
  const rollback = readFileSync(
    new URL(
      "../../ops/skills/better-zentao-release/scripts/remote/rollback.sh",
      import.meta.url,
    ),
    "utf8",
  ).replace(/\r\n/gu, "\n");
  const merge = (file: string) => {
    const marker = '"${DATA_DIR}/' + file + '"';
    const command = rollback.indexOf(
      marker + (file === "bug-lifecycle.db" ? " \\" : " <<"),
    );
    const script = rollback
      .slice(command)
      .split("<<'PY'\n")[1]
      ?.split("\nPY")[0];
    expect(script).toBeDefined();
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-",
        join(restored, file),
        join(live, file),
        ...(file === "bug-lifecycle.db"
          ? [join(live, "notifications.db"), join(restored, "notifications.db")]
          : []),
      ],
      {
        input: script,
        encoding: "utf8",
      },
    );
  };
  try {
    mkdirSync(live);
    mkdirSync(restored);
    const changes = openNotificationStore({ dataDir: live, clock });
    const grants = openRecipientGrantStore({ dataDir: live, clock });
    const bugs = openBugLifecycleStore({ dataDir: live, clock });
    const settings = openNotificationAdminConfigStore({ dataDir: live, clock });
    const managerRule = {
      id: "pilot-manager",
      instanceId,
      managerAccount: "manager",
      enabled: true,
      scope: { type: "product", productId: 29 },
    } as const;
    const savedPilot = {
      enabled: true,
      accounts: ["alice", "bob"],
      products: [29, 30],
      includeParentTasks: true,
      maxSendCount: 4,
    };
    try {
      const input = {
        instanceId,
        taskId: 31,
        operatorAccount: "alice",
        managerAccount: "manager",
        oldDeadline: "2026-12-03",
        newDeadline: "2026-12-08",
        reason: "离线改期",
        changedAt: now,
        writeState: "confirmed",
        notifyState: "skipped",
      } as const;
      changes.recordDeadlineChange({
        ...input,
        requestId: "zentao-action:primary:99",
        source: "zentao_native",
        zentaoActionId: 99,
        actionLinkState: "needs_review",
      });
      changes.recordDeadlineChange({
        ...input,
        requestId: "workbench-99",
        previousMaxActionId: 98,
      });
      grants.confirm(instanceId, "admin", [recipient("alice")]);
      settings.saveManagerScopes(instanceId, "admin", [managerRule]);
      settings.savePilotScope(instanceId, "admin", savedPilot);
      bugs.beginLaunch(scopeKey);
      for (const file of ["notifications.db", "bug-lifecycle.db"]) {
        using db = new DatabaseSync(join(live, file));
        await backup(db, join(restored, file));
      }
      const snapshotBugs = openBugLifecycleStore({ dataDir: restored, clock });
      try {
        snapshotBugs.upsertTracks([{ ...historicalBug, bugId: 125 }]);
      } finally {
        snapshotBugs.close();
      }
      changes.resolveDeadlineReview(instanceId, "admin", {
        requestId: "zentao-action:primary:99",
        resolution: "link_workbench",
        workbenchRequestId: "workbench-99",
      });
      grants.revoke(instanceId, "admin", "alice");
      grants.confirm("new-instance", "admin", [recipient("bob")]);
      settings.revokeManagerScope(instanceId, "admin", managerRule.id);
      settings.savePilotScope(instanceId, "admin", {
        ...savedPilot,
        accounts: ["bob"],
        products: [29, 31],
        includeParentTasks: false,
        maxSendCount: 2,
      });
      // Only the snapshot has #125; the live launch establishes a higher boundary.
      bugs.upsertTracks([{ ...historicalBug, bugId: 140 }], scopeKey, true);
      const liveOutbox = changes.enqueue(notification(43)).row;
      const staged = openNotificationStore({ dataDir: restored, clock });
      try {
        expect(staged.enqueue(notification(44)).row.id).toBe(liveOutbox.id);
      } finally {
        staged.close();
      }
      bugs.saveReporterNotification({
        scopeKey,
        bugId: 43,
        recipientAccount: "alice",
        eventType: "accepted",
        state: "sending",
        outboxId: liveOutbox.id,
        releaseId: null,
      });
    } finally {
      changes.close();
      grants.close();
      bugs.close();
      settings.close();
    }
    merge("notifications.db");
    merge("bug-lifecycle.db");
    const changesAfter = openNotificationStore({ dataDir: restored, clock });
    const grantsAfter = openRecipientGrantStore({ dataDir: restored, clock });
    const bugsAfter = openBugLifecycleStore({ dataDir: restored, clock });
    const settingsAfter = openNotificationAdminConfigStore({
      dataDir: restored,
      clock,
    });
    try {
      expect(
        changesAfter.findDeadlineChangeByZentaoAction(instanceId, 99),
      ).toMatchObject({ requestId: "workbench-99" });
      expect(grantsAfter.get(instanceId, "alice")).toMatchObject({
        mappingStatus: "revoked",
      });
      expect(grantsAfter.hasGrants("new-instance")).toBe(true);
      expect(grantsAfter.get("new-instance", "bob")).toMatchObject({
        mappingStatus: "revoked",
        allowedProducts: [],
        taskNotifyAuthorized: false,
      });
      expect(settingsAfter.listManagerScopes(instanceId)).toMatchObject([
        { id: managerRule.id, enabled: false, revokedAt: expect.any(String) },
      ]);
      expect(settingsAfter.getPilotScope(instanceId)).toEqual({
        enabled: true,
        accounts: ["bob"],
        products: [29],
        includeParentTasks: false,
        maxSendCount: 2,
      });
      expect(grantsAfter.audit(instanceId).map(({ action }) => action)).toEqual(
        expect.arrayContaining(["deadline_review_resolve", "revoke"]),
      );
      expect(bugsAfter.getLaunchBoundary(scopeKey)?.baselineCompletedAt).toBe(
        now,
      );
      expect(bugsAfter.getLaunchBoundary(scopeKey)?.maxHistoricalBugId).toBe(
        140,
      );
      expect(bugsAfter.get(scopeKey, 140)?.preLaunchExcluded).toBe(true);
      expect(bugsAfter.get(scopeKey, 125)).toMatchObject({
        preLaunchExcluded: true,
        acceptedNotified: true,
        releasedNotified: true,
        feedbackBy: null,
      });
      const reconciledOutbox = changesAfter.findOutboxByKey(
        notification(43).dedupeKey,
      );
      expect(reconciledOutbox?.id).toBeGreaterThan(1);
      expect(bugsAfter.listReporterNotifications(scopeKey)).toMatchObject([
        {
          bugId: 43,
          recipientAccount: "alice",
          state: "unknown",
          outboxId: reconciledOutbox?.id,
        },
      ]);
    } finally {
      changesAfter.close();
      grantsAfter.close();
      bugsAfter.close();
      settingsAfter.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function recipient(account: string) {
  return {
    account,
    wecomUserId: `wx-${account}`,
    taskNotifyAuthorized: true,
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
    managerNotifyAuthorized: false,
    allowedProducts: [29],
  };
}

function notification(objectId: number): OutboxInput {
  return {
    dedupeKey: `send:bug-accepted:${objectId}:alice`,
    instanceId,
    scenario: "bug_accepted",
    recipientAccount: "alice",
    wecomUserId: "wx-alice",
    objectType: "bug",
    objectId,
    eventVersion: "accepted",
    maxAttempts: 3,
    nextAttemptAt: now,
    payload: {
      message: { type: "markdown", content: `Bug #${objectId}` },
      mode: "send",
      quietHoursPolicy: "immediate",
    },
  };
}

it("CR-015 重放在线 SQLite 备份时保留通知去重、未知回执、接收授权和历史 Bug 基线", async () => {
  const root = mkdtempSync(join(tmpdir(), "bzt-backup-restore-"));
  const live = join(root, "live");
  const snapshots = join(root, "snapshots");
  const restored = join(root, "restored");
  const notificationsDb = "notifications.db";
  const bugsDb = "bug-lifecycle.db";
  const accepted = notification(51);
  const unknown = notification(52);
  const interrupted = notification(53);
  const later = notification(54);
  const requestId = "backup-deadline-change";
  const env = {};
  try {
    for (const dir of [live, snapshots, restored]) mkdirSync(dir);
    {
      using notificationDb = new DatabaseSync(join(live, notificationsDb));
      using bugDb = new DatabaseSync(join(live, bugsDb));
      notificationDb.exec(
        "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0",
      );
      bugDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      const outbox = openNotificationStore({ dataDir: live, clock, env });
      const grants = openRecipientGrantStore({ dataDir: live, clock, env });
      const bugs = openBugLifecycleStore({ dataDir: live, clock });
      try {
        grants.confirm(instanceId, "admin", [
          recipient("alice"),
          recipient("bob"),
        ]);
        grants.revoke(instanceId, "admin", "bob");
        const acceptedId = outbox.enqueue(accepted).row.id;
        const unknownId = outbox.enqueue(unknown).row.id;
        const interruptedId = outbox.enqueue(interrupted).row.id;
        expect(
          outbox
            .claimDue(now, 10)
            .map(({ id }) => id)
            .sort((a, b) => a - b),
        ).toEqual([acceptedId, unknownId, interruptedId]);
        outbox.settleClaim(acceptedId, now, "accepted");
        outbox.settleClaim(unknownId, now, "unknown", "transport_timeout");
        outbox.recordDeadlineChange({
          requestId,
          instanceId,
          taskId: 31,
          operatorAccount: "alice",
          managerAccount: "manager",
          oldDeadline: "2026-12-04",
          newDeadline: "2026-12-07",
          reason: "联调时间调整",
          changedAt: now,
          writeState: "confirmed",
          notifyState: "unknown",
        });
        bugs.beginLaunch(scopeKey);
        bugs.upsertTracks([historicalBug], scopeKey, true);
        for (const db of [notificationsDb, bugsDb])
          expect(statSync(join(live, `${db}-wal`)).size).toBeGreaterThan(0);

        await backup(notificationDb, join(snapshots, notificationsDb));
        await backup(bugDb, join(snapshots, bugsDb));

        expect(outbox.enqueue(later).created).toBe(true);
        grants.confirm(instanceId, "admin", [
          recipient("bob"),
          recipient("carol"),
        ]);
        grants.revoke(instanceId, "admin", "carol");
        bugs.upsert({ ...historicalBug, bugId: 54 });
      } finally {
        bugs.close();
        grants.close();
        outbox.close();
      }
    }

    for (const db of [notificationsDb, bugsDb])
      copyFileSync(join(snapshots, db), join(restored, db));
    const outbox = openNotificationStore({ dataDir: restored, clock, env });
    const grants = openRecipientGrantStore({ dataDir: restored, clock, env });
    const bugs = openBugLifecycleStore({ dataDir: restored, clock });
    try {
      expect(outbox.enqueue(accepted)).toMatchObject({
        created: false,
        row: { state: "accepted", sentAt: now },
      });
      expect(outbox.enqueue(unknown)).toMatchObject({
        created: false,
        row: { state: "unknown", reasonCode: "transport_timeout" },
      });
      expect(outbox.enqueue(interrupted)).toMatchObject({
        created: false,
        row: { state: "unknown", reasonCode: "interrupted_sending" },
      });
      expect(outbox.claimDue(now, 10)).toEqual([]);
      expect(outbox.findOutboxByKey(later.dedupeKey)).toBeUndefined();
      expect(outbox.findDeadlineChangeByRequestId(requestId)).toMatchObject({
        writeState: "confirmed",
        notifyState: "unknown",
        newDeadline: "2026-12-07",
      });
      expect(grants.get(instanceId, "alice")?.mappingStatus).toBe("approved");
      expect(grants.get(instanceId, "bob")).toMatchObject({
        mappingStatus: "revoked",
        revokedAt: now,
        bugNotifyAuthorized: false,
      });
      expect(grants.get(instanceId, "carol")).toBeUndefined();
      expect(bugs.get(scopeKey, 54)).toBeUndefined();
      expect(bugs.getLaunchBoundary(scopeKey)).toEqual({
        enabledAt: now,
        baselineCompletedAt: now,
        maxHistoricalBugId: 42,
      });
      expect(bugs.get(scopeKey, 42)).toMatchObject({
        preLaunchExcluded: true,
        acceptedNotified: true,
        releasedNotified: true,
      });
    } finally {
      bugs.close();
      grants.close();
      outbox.close();
    }

    const send = vi.fn(
      async () => ({ status: "accepted", retryable: false }) as const,
    );
    const hub = createNotificationHub({
      dataDir: restored,
      clock,
      timezone: "Asia/Shanghai",
      env,
      identityResolver: createWecomIdentityResolver([
        {
          instanceId,
          zentaoAccount: "alice",
          wecomUserId: "wx-alice",
          status: "approved",
        },
      ]),
      channel: { send },
    });
    const { client } = mockReadClient((url) => {
      if (url.pathname.endsWith("/products/29/bugs"))
        return Response.json({
          bugs: [
            {
              id: 42,
              product: 29,
              title: "历史 Bug",
              status: "resolved",
              feedbackBy: "alice",
            },
          ],
          total: 1,
        });
      throw new Error(`历史 Bug 不应触发下游读取：${url.pathname}`);
    });
    const notifier = createBugLifecycleNotifier({
      instanceId,
      client,
      hub,
      dataDir: restored,
      config: { mode: "send", products: [29] },
      clock,
      env,
    });
    try {
      expect(await notifier.scan({})).toMatchObject({
        completeness: "complete",
        baselineEstablished: false,
        acceptedNotified: 0,
        releasedNotified: 0,
      });
      expect(send).not.toHaveBeenCalled();
    } finally {
      notifier.close();
      hub.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("P1-4 跨快照已受理的出箱沿用 accepted，未决发送队列回滚后转 unknown 并禁止重复外发", async () => {
  const root = mkdtempSync(join(tmpdir(), "bzt-rollback-reconcile-"));
  const live = join(root, "live");
  const snapshot = join(root, "snapshot");
  const restored = join(root, "restored");
  const crossAccepted = notification(61);
  const unresolvedSend = notification(62);
  const env = {};
  try {
    for (const dir of [live, snapshot, restored]) mkdirSync(dir);
    {
      using liveDb = new DatabaseSync(join(live, "notifications.db"));
      const outbox = openNotificationStore({ dataDir: live, clock, env });
      try {
        const id1 = outbox.enqueue(crossAccepted).row.id;
        outbox.enqueue(unresolvedSend);
        await backup(liveDb, join(snapshot, "notifications.db"));
        // 原库在快照之后完成第 61 条投递；第 62 条在回滚前未进入已终结状态。
        expect(outbox.claimDue(now, 10, { id: id1 })).toHaveLength(1);
        outbox.settleClaim(id1, now + 1000, "accepted");
      } finally {
        outbox.close();
      }
    }

    copyFileSync(
      join(snapshot, "notifications.db"),
      join(restored, "notifications.db"),
    );
    // 复刻 rollback.sh 在重启服务前的确定性出箱对账语义。
    {
      using preDb = new DatabaseSync(join(live, "notifications.db"), {
        readOnly: true,
      });
      using targetDb = new DatabaseSync(join(restored, "notifications.db"));
      const settled = new Map(
        (
          preDb
            .prepare(
              "SELECT dedupe_key, state, reason_code, attempt_count, sent_at, updated_at " +
                "FROM notification_outbox WHERE state IN ('accepted','cancelled','failed','unknown','simulated')",
            )
            .all() as Array<{
            dedupe_key: string;
            state: string;
            reason_code: string | null;
            attempt_count: number;
            sent_at: number | null;
            updated_at: number;
          }>
        ).map((row) => [row.dedupe_key, row]),
      );
      const pendingRows = targetDb
        .prepare(
          "SELECT id, dedupe_key, state, payload_json FROM notification_outbox WHERE state IN ('pending','sending')",
        )
        .all() as Array<{
        id: number;
        dedupe_key: string;
        state: string;
        payload_json: string;
      }>;
      for (const row of pendingRows) {
        const prev = settled.get(row.dedupe_key);
        if (prev) {
          targetDb
            .prepare(
              "UPDATE notification_outbox SET state = ?, reason_code = ?, " +
                "attempt_count = MAX(attempt_count, ?), sent_at = COALESCE(?, sent_at), " +
                "updated_at = MAX(updated_at, ?) WHERE id = ?",
            )
            .run(
              prev.state,
              prev.reason_code,
              prev.attempt_count,
              prev.sent_at,
              prev.updated_at,
              row.id,
            );
        } else if (JSON.parse(row.payload_json).mode === "send") {
          targetDb
            .prepare(
              "UPDATE notification_outbox SET state = 'unknown', " +
                "reason_code = COALESCE(reason_code, 'rollback_pending_review'), updated_at = ? WHERE id = ?",
            )
            .run(now + 2000, row.id);
        }
      }
    }

    const send = vi.fn(
      async () => ({ status: "accepted", retryable: false }) as const,
    );
    const hub = createNotificationHub({
      dataDir: restored,
      clock: () => now + 5000,
      timezone: "Asia/Shanghai",
      env,
      identityResolver: createWecomIdentityResolver([
        {
          instanceId,
          zentaoAccount: "alice",
          wecomUserId: "wx-alice",
          status: "approved",
        },
      ]),
      channel: { send },
    });
    const outbox = openNotificationStore({ dataDir: restored, clock, env });
    try {
      await hub.flushPending({
        revalidate: async () => ({ valid: true }),
      });
      expect(send).not.toHaveBeenCalled();
      expect(outbox.enqueue(crossAccepted)).toMatchObject({
        created: false,
        row: { state: "accepted", sentAt: now + 1000 },
      });
      expect(outbox.enqueue(unresolvedSend)).toMatchObject({
        created: false,
        row: { state: "unknown", reasonCode: "rollback_pending_review" },
      });
      // 真实回滚脚本测试位于 ops/skills/better-zentao-release/tests/test_bzt_release.py；
      // 此处验证通知存储在回滚后不会重开 accepted/unknown 出箱记录或已确认/未知备注槽位。
      const settledRow = outbox.findOutboxByKey(crossAccepted.dedupeKey);
      expect(settledRow).toBeDefined();
      outbox.reopenFailedDeadlineOutbox(settledRow!.id, "wx-alice");
      expect(outbox.findOutboxByKey(crossAccepted.dedupeKey)?.state).toBe(
        "accepted",
      );
      outbox.recordDeadlineChange({
        requestId: "req-rollback-confirmed-comment",
        instanceId,
        taskId: 31,
        operatorAccount: "alice",
        managerAccount: "manager",
        oldDeadline: "2026-12-03",
        newDeadline: "2026-12-08",
        reason: "环境联调",
        changedAt: now,
        writeState: "confirmed",
        commentState: "confirmed",
        commentActionId: 777,
        notifyState: "accepted",
      });
      expect(
        outbox.claimDeadlineComment("req-rollback-confirmed-comment"),
      ).toBe(false);
    } finally {
      outbox.close();
      hub.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
