import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import {
  batchMatchRecipients,
  createRecipientAuthorization,
} from "../../src/services/recipient-authorization.ts";

const alice = { account: "alice", realname: "离线甲", deleted: false };
const bob = { account: "bob", realname: "离线乙", deleted: false };
const directory = [alice, bob];
const candidates = [
  { userId: "wx-alice", account: "alice", realname: "离线甲" },
  { userId: "wx-bob", account: "bob", realname: "离线乙" },
];

it("批量匹配对同名、企微 ID 大小写冲突、停用和缺失分别给出结果", () => {
  const result = batchMatchRecipients(
    [
      ...directory,
      { account: "c", realname: "同名", deleted: false },
      { account: "d", realname: "同名", deleted: false },
      { account: "e", realname: "缺失", deleted: false },
      { account: "f", realname: "停用", deleted: false, enabled: false },
    ],
    [
      ...candidates,
      { userId: "WX-BOB", realname: "另一个成员" },
      { userId: "wx-other", realname: "同名" },
    ],
    [],
  );
  expect(result).toMatchObject([
    { account: "alice", matchState: "matched", wecomUserId: "wx-alice" },
    { account: "bob", matchState: "ambiguous", reason: "duplicate_wecom_user" },
    { account: "c", matchState: "ambiguous" },
    { account: "d", matchState: "ambiguous" },
    { account: "e", matchState: "missing" },
    { account: "f", matchState: "disabled" },
  ]);
});

it("确认按场景和产品授权，撤销持久化并只取消该员工未发送的项目", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-recipient-grants-"));
  const store = openRecipientGrantStore({ dataDir, clock: () => 100 });
  const send = vi.fn();
  const hub = createNotificationHub({
    dataDir,
    clock: () => 100,
    logSink: () => {},
    identityResolver: createWecomIdentityResolver(
      candidates.map(({ userId, account }) => ({
        instanceId: "primary",
        zentaoAccount: account,
        wecomUserId: userId,
        status: "approved",
      })),
    ),
    channel: { send },
  });
  try {
    const cancelPending = vi.fn(hub.cancelPendingForRecipient);
    const service = createRecipientAuthorization({ store, cancelPending });
    const delivery = {
      instanceId: "primary",
      recipientAccount: "alice",
      scenario: "bug_accepted" as const,
      productId: 42,
      directoryEntry: alice,
    };
    const confirmation = {
      account: "alice",
      wecomUserId: "wx-alice",
      taskNotifyAuthorized: true,
      bugNotifyAuthorized: true,
      bugMinimalDisclosureApproved: true,
      managerNotifyAuthorized: false,
      allowedProducts: [42],
    };
    expect(service.authorizeDelivery(delivery)).toMatchObject({ valid: false });
    expect(() =>
      service.confirmRecipientGrants(
        "primary",
        "admin",
        [confirmation, { ...confirmation, account: "bob" }],
        directory,
        candidates,
      ),
    ).toThrow();
    expect(store.list("primary")).toEqual([]);
    service.confirmRecipientGrants(
      "primary",
      "admin",
      [confirmation],
      directory,
      candidates,
    );
    expect(service.authorizeDelivery(delivery)).toEqual({
      valid: true,
      wecomUserId: "wx-alice",
    });
    expect(
      service.authorizeDelivery({ ...delivery, productId: 43 }),
    ).toMatchObject({ valid: false });
    expect(
      service.authorizeDelivery({
        ...delivery,
        directoryEntry: { ...alice, deleted: true },
      }),
    ).toMatchObject({ valid: false });
    expect(
      service.authorizeDelivery({
        ...delivery,
        scenario: "task_deadline_changed",
      }),
    ).toMatchObject({ valid: false });
    for (const recipientAccount of ["alice", "bob"]) {
      await hub.enqueueAndDeliver({
        scenario: "bug_accepted",
        instanceId: "primary",
        recipientAccount,
        objectType: "bug",
        objectId: 1,
        eventVersion: "accepted",
        mode: "send",
        dedupeKey: "fixture:" + recipientAccount,
        message: { type: "markdown", content: "Bug #1 已受理" },
      });
    }
    expect(hub.summary().pending).toBe(2);
    await service.revokeRecipientGrant("primary", "admin", "alice");
    expect(cancelPending).toHaveBeenCalledWith(
      "primary",
      "alice",
      "mapping_revoked",
    );
    expect(service.authorizeDelivery(delivery)).toMatchObject({ valid: false });
    expect(hub.summary()).toMatchObject({ pending: 1, cancelled: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(store.get("primary", "alice")).toMatchObject({
      mappingStatus: "revoked",
      revokedAt: 100,
    });
    expect(store.audit("primary").map(({ action }) => action)).toEqual([
      "confirm",
      "revoke",
    ]);
  } finally {
    hub.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
