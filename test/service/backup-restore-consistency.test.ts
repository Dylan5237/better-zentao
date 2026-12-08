import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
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
