import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createWecomApplicationChannel } from "../../src/api/wecom-application.ts";
import { expect, it, vi } from "vitest";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
import { openNotificationAdminConfigStore } from "../../src/core/store/notification-admin-config-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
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

it("旧通知库保留授权、审计和改期数据，独立试点与改期授权可重复打开", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-m0-migration-"));
  const options = { dataDir, clock: () => 100 };
  const grant = {
    account: "alice",
    wecomUserId: "wx-alice",
    taskNotifyAuthorized: false,
    bugNotifyAuthorized: false,
    bugMinimalDisclosureApproved: false,
    managerNotifyAuthorized: false,
    allowedProducts: [42],
  };
  const legacyNotification = {
    scenario: "bug_accepted" as const,
    instanceId: "primary",
    recipientAccount: "alice",
    objectType: "bug" as const,
    objectId: 91,
    eventVersion: "accepted:minimal",
    dedupeKey: "primary:bug:send:91:alice:accepted:minimal",
    wecomUserId: "wx-alice",
    maxAttempts: 3,
    nextAttemptAt: 100,
    payload: {
      message: { type: "text" as const, content: "Bug #91" },
      mode: "send" as const,
      quietHoursPolicy: "defer" as const,
    },
  };
  try {
    const original = openRecipientGrantStore(options);
    try {
      original.confirm("primary", "admin", [grant]);
    } finally {
      original.close();
    }
    const ledger = openNotificationStore(options);
    try {
      const { row } = ledger.enqueue(legacyNotification);
      const bugs = openBugLifecycleStore(options);
      try {
        bugs.saveReporterNotification({
          scopeKey: "primary:product:42",
          bugId: 91,
          recipientAccount: "alice",
          eventType: "accepted",
          state: "pending",
          outboxId: row.id,
          releaseId: null,
        });
      } finally {
        bugs.close();
      }
      ledger.recordDeadlineChange({
        requestId: "existing",
        instanceId: "primary",
        taskId: 33,
        operatorAccount: "alice",
        managerAccount: "bob",
        oldDeadline: "2026-12-03",
        newDeadline: "2026-12-05",
        reason: "离线改期",
        changedAt: 100,
        writeState: "confirmed",
        notifyState: "skipped",
      });
    } finally {
      ledger.close();
    }
    {
      using legacy = new DatabaseSync(join(dataDir, "notifications.db"));
      legacy.exec(`
        ALTER TABLE notification_recipient_grants DROP COLUMN task_deadline_adjust_authorized;
        ALTER TABLE notification_recipient_grants DROP COLUMN principal_type;
        ALTER TABLE notification_recipient_grants DROP COLUMN display_name;
        ALTER TABLE notification_recipient_grants DROP COLUMN feedback_aliases_json;
        ALTER TABLE task_deadline_changes DROP COLUMN comment_state;
        ALTER TABLE task_deadline_changes DROP COLUMN comment_action_id;
        DROP INDEX deadline_change_zentao_action;
        ALTER TABLE task_deadline_changes DROP COLUMN source;
        ALTER TABLE task_deadline_changes DROP COLUMN action_link_state;
        ALTER TABLE task_deadline_changes DROP COLUMN previous_max_action_id;
        ALTER TABLE task_deadline_changes DROP COLUMN zentao_action_id;
        ALTER TABLE notification_admin_audit RENAME TO notification_admin_audit_new;
        CREATE TABLE notification_admin_audit (
          id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, actor_account TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('confirm','unknown_ack')),
          target_key TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL
        ) STRICT;
        INSERT INTO notification_admin_audit SELECT * FROM notification_admin_audit_new;
        DROP TABLE notification_admin_audit_new;
      `);
    }
    const store = openRecipientGrantStore(options);
    const settings = openNotificationAdminConfigStore(options);
    const migrated = openNotificationStore(options);
    try {
      const service = createRecipientAuthorization({
        store,
        cancelPending: () => {},
      });
      const adjust = {
        instanceId: "primary",
        recipientAccount: "alice",
        scenario: "task_deadline_adjust" as const,
        productId: 42,
      };
      expect(store.get("primary", "alice")).toMatchObject({
        taskDeadlineAdjustAuthorized: false,
        principalType: "zentao",
        displayName: null,
        feedbackAliases: [],
      });
      const { created, row } = migrated.enqueue(legacyNotification);
      expect(created).toBe(false);
      const bugs = openBugLifecycleStore(options);
      try {
        expect(
          bugs.listReporterNotifications("primary:product:42"),
        ).toMatchObject([
          {
            bugId: 91,
            recipientAccount: "alice",
            outboxId: row.id,
            state: "pending",
          },
        ]);
      } finally {
        bugs.close();
      }
      expect(service.authorizeTaskDeadlineAdjust(adjust)).toBe(false);
      store.confirm("primary", "admin", [
        { ...grant, taskDeadlineAdjustAuthorized: true },
      ]);
      expect(service.authorizeTaskDeadlineAdjust(adjust)).toBe(true);
      expect(
        service.authorizeTaskDeadlineAdjust({ ...adjust, productId: 43 }),
      ).toBe(false);
      expect(
        service.authorizeDelivery({
          ...adjust,
          scenario: "task_due_today",
          directoryEntry: alice,
        }),
      ).toMatchObject({
        valid: false,
        reasonCode: "recipient_scenario_denied",
      });
      store.revoke("primary", "admin", "alice");
      expect(service.authorizeTaskDeadlineAdjust(adjust)).toBe(false);
      expect(settings.getPilotScope("primary")).toEqual({
        enabled: false,
        accounts: [],
        products: [],
        includeParentTasks: false,
      });
      const scope = {
        enabled: true,
        accounts: ["alice"],
        products: [42],
        includeParentTasks: true,
      };
      settings.savePilotScope("primary", "admin", scope);
      expect(settings.getPilotScope("primary")).toEqual(scope);
      expect(store.audit("primary").map(({ action }) => action)).toEqual([
        "confirm",
        "confirm",
        "revoke",
        "pilot_save",
      ]);
      expect(migrated.findDeadlineChangeByRequestId("existing")).toMatchObject({
        writeState: "confirmed",
        commentState: "skipped",
        commentActionId: null,
        zentaoActionId: null,
        source: "bzt_workbench",
        actionLinkState: "unlinked",
        previousMaxActionId: null,
      });
    } finally {
      store.close();
      settings.close();
      migrated.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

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
    expect(
      service.confirmRecipientGrants(
        "primary",
        "admin",
        [confirmation, { ...confirmation, account: "bob" }],
        directory,
        candidates,
      ),
    ).toMatchObject({
      saved: false,
      summary: { total: 2, succeeded: 0, failed: 2, skipped: 0 },
    });
    expect(store.list("primary")).toEqual([]);
    service.confirmRecipientGrants(
      "primary",
      "admin",
      [confirmation],
      directory,
      candidates,
    );
    const homonyms = [
      { account: "alice", realname: "同名员工", deleted: false },
      { account: "bob", realname: "同名员工", deleted: false },
    ];
    const choices = [
      { userId: "wx-alice", realname: "同名员工" },
      { userId: "wx-bob", realname: "同名员工" },
    ];
    expect(
      service.confirmRecipientGrants(
        "primary",
        "admin",
        [
          {
            ...confirmation,
            resolutionMode: "explicit_homonym",
            allowedProducts: "*",
          },
        ],
        homonyms,
        choices,
      ),
    ).toMatchObject({ summary: { succeeded: 1 } });
    expect(
      service.confirmRecipientGrants(
        "primary",
        "admin",
        [
          {
            ...confirmation,
            account: "bob",
            resolutionMode: "explicit_homonym",
          },
        ],
        homonyms,
        choices,
      ),
    ).toMatchObject({ summary: { failed: 1 } });
    expect(
      service.confirmRecipientGrants(
        "primary",
        "admin",
        [{ ...confirmation, resolutionMode: "explicit_homonym" }],
        homonyms,
        choices,
      ),
    ).toMatchObject({ summary: { succeeded: 1 } });
    expect(store.get("primary", "alice")).toMatchObject({
      managerNotifyAuthorized: false,
      allowedProducts: [42],
    });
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
      "confirm",
      "confirm",
      "revoke",
    ]);
  } finally {
    hub.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

const grantFlags = {
  taskNotifyAuthorized: true,
  bugNotifyAuthorized: true,
  bugMinimalDisclosureApproved: true,
  managerNotifyAuthorized: false,
  allowedProducts: [42],
};

it("M1-B confines WeCom-only grants to authorized Bug notifications", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-wecom-only-"));
  const store = openRecipientGrantStore({ dataDir, clock: () => 100 });
  const cancelPending = vi.fn();
  const service = createRecipientAuthorization({ store, cancelPending });
  const account = "wecom:wx-alice";
  const grant = {
    ...grantFlags,
    wecomUserId: "wx-alice",
    displayName: alice.realname,
    feedbackAliases: [" 外部甲 "],
    taskNotifyAuthorized: false,
  };
  const delivery = {
    instanceId: "primary",
    recipientAccount: account,
    productId: 42,
  };
  try {
    for (const roster of [
      [],
      [{ ...candidates[0]!, enabled: false }],
      [candidates[0]!, { ...candidates[0]!, userId: "WX-ALICE" }],
    ]) {
      expect(
        service.confirmWecomOnlyGrants(
          "primary",
          "admin",
          [grant],
          directory,
          roster,
        ),
      ).toMatchObject({ saved: false });
    }
    expect(
      service.confirmWecomOnlyGrants(
        "primary",
        "admin",
        [grant],
        directory,
        candidates,
      ),
    ).toMatchObject({ saved: true });
    expect(store.get("primary", account)).toMatchObject({
      principalType: "wecom_only",
      feedbackAliases: ["外部甲"],
      taskDeadlineAdjustAuthorized: false,
    });
    expect(
      service.authorizeDelivery({ ...delivery, scenario: "bug_accepted" }),
    ).toEqual({ valid: true, wecomUserId: "wx-alice" });
    expect(
      service.authorizeDelivery({ ...delivery, scenario: "bug_released" }),
    ).toEqual({ valid: true, wecomUserId: "wx-alice" });
    expect(
      service.authorizeDelivery({
        ...delivery,
        scenario: "bug_accepted",
        productId: 43,
      }),
    ).toMatchObject({ reasonCode: "recipient_product_denied" });
    for (const scenario of [
      "task_due_today",
      "task_daily_digest",
      "task_deadline_changed",
    ] as const)
      expect(service.authorizeDelivery({ ...delivery, scenario })).toEqual({
        valid: false,
        reasonCode: "recipient_scenario_denied",
      });
    expect(
      service.authorizeTaskDeadlineAdjust({
        ...delivery,
        scenario: "task_deadline_adjust",
      }),
    ).toBe(false);
    expect(() =>
      store.confirm("primary", "admin", [
        { ...grantFlags, account, wecomUserId: "wx-alice" },
      ]),
    ).toThrow();
    expect(() =>
      store.confirm("primary", "admin", [
        { ...grantFlags, account: "alice", wecomUserId: "WX-ALICE" },
      ]),
    ).toThrow();
    expect(() =>
      store.confirmWecomOnly("primary", "admin", [
        { ...grant, managerNotifyAuthorized: true },
      ]),
    ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() =>
      store.confirmWecomOnly("primary", "admin", [
        { ...grant, account: "wecom:other-member" },
      ]),
    ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(() =>
      store.confirmWecomOnly("primary", "admin", [
        { ...grant, feedbackAliases: ["患者姓名: 某某"] },
      ]),
    ).toThrow();
    await service.revokeRecipientGrant("primary", "admin", account);
    expect(cancelPending).toHaveBeenCalledWith(
      "primary",
      account,
      "mapping_revoked",
    );
    expect(
      service.authorizeDelivery({ ...delivery, scenario: "bug_accepted" }),
    ).toMatchObject({ reasonCode: "recipient_not_approved" });
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("keeps the first SQLite receipt when a later row fails store validation", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-grant-partial-"));
  const store = openRecipientGrantStore({ dataDir, clock: () => 100 });
  try {
    const invalid = { ...bob, account: "invalid account" };
    const service = createRecipientAuthorization({
      store,
      cancelPending: vi.fn(),
    });
    const outcome = service.confirmRecipientGrants(
      "primary",
      "admin",
      [
        { ...grantFlags, account: "alice", wecomUserId: "wx-alice" },
        { ...grantFlags, account: invalid.account, wecomUserId: "wx-bob" },
      ],
      [alice, invalid],
      [candidates[0]!, { ...candidates[1]!, account: invalid.account }],
    );
    expect(outcome).toEqual({
      saved: true,
      summary: { total: 2, succeeded: 1, failed: 1, skipped: 0 },
      results: [
        { account: "alice", wecomUserId: "wx-alice", status: "succeeded" },
        {
          account: invalid.account,
          wecomUserId: "wx-bob",
          status: "failed",
          reasonCode: "invalid_grant_payload",
        },
      ],
    });
    expect(store.list("primary")).toMatchObject([
      { account: "alice", mappingStatus: "approved" },
    ]);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("cancels a sending outbox row when its grant is revoked during WeCom user preflight", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-grant-preflight-"));
  const clock = () => 100;
  const store = openRecipientGrantStore({ dataDir, clock });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const dispatch = vi.fn();
  const channel = createWecomApplicationChannel({
    clock,
    env: { BZT_WECOM_APP_SECRET: "fixture-secret-value" },
    config: { corpId: "corp-test", agentId: 1000001 },
    transport: async ({ url }) => {
      const path = new URL(url).pathname;
      const reply = (body: object) => ({
        status: 200,
        body: JSON.stringify(body),
      });
      if (path.endsWith("/gettoken"))
        return reply({
          errcode: 0,
          access_token: "fixture-access",
          expires_in: 7200,
        });
      if (path.endsWith("/agent/get"))
        return reply({ errcode: 0, agentid: 1000001, close: 0 });
      if (path.endsWith("/user/get")) {
        entered.resolve();
        await resume.promise;
        return reply({ errcode: 0, userid: "wx-alice", status: 1 });
      }
      dispatch(path);
      return reply({ errcode: 0, msgid: "unexpected" });
    },
  });
  const hub = createNotificationHub({
    dataDir,
    clock,
    channel,
    logSink: () => {},
    identityResolver: {
      ...createWecomIdentityResolver([]),
      resolve(instanceId, account) {
        const row = store.get(instanceId, account);
        if (row?.mappingStatus !== "approved" || !row.wecomUserId)
          return {
            status: row?.mappingStatus === "revoked" ? "revoked" : "missing",
          };
        return {
          status: "approved",
          mapping: {
            instanceId,
            zentaoAccount: account,
            wecomUserId: row.wecomUserId,
            status: "approved",
          },
        };
      },
    },
  });
  try {
    const service = createRecipientAuthorization({
      store,
      cancelPending: hub.cancelPendingForRecipient,
    });
    store.confirm("primary", "admin", [
      { ...grantFlags, account: "alice", wecomUserId: "wx-alice" },
    ]);
    const sending = hub.enqueueAndDeliver(
      {
        instanceId: "primary",
        recipientAccount: "alice",
        scenario: "task_due_today",
        objectType: "task",
        objectId: 42,
        eventVersion: "2026-12-07",
        dedupeKey: "test-grant-revoked-preflight",
        mode: "send",
        message: { type: "text", content: "任务 #42 今日到期" },
      },
      { revalidate: async () => ({ valid: true }) },
    );
    await Promise.race([
      entered.promise,
      sending.then(() => {
        throw new Error("preflight did not pause");
      }),
    ]);
    try {
      expect(hub.listOutbox("primary", {}).items).toMatchObject([
        { state: "sending" },
      ]);
      await service.revokeRecipientGrant("primary", "admin", "alice");
    } finally {
      resume.resolve();
    }
    expect(await sending).toMatchObject({
      state: "cancelled",
      reasonCode: "mapping_revoked",
    });
    expect(hub.listOutbox("primary", {}).items).toMatchObject([
      { state: "cancelled", reasonCode: "mapping_revoked" },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    hub.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it("cancels a sending outbox row when permissions are narrowed during WeCom preflight", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-grant-downgrade-"));
  const clock = () => 100;
  const store = openRecipientGrantStore({ dataDir, clock });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const dispatch = vi.fn();
  const channel = createWecomApplicationChannel({
    clock,
    env: { BZT_WECOM_APP_SECRET: "fixture-secret-value" },
    config: { corpId: "corp-test", agentId: 1000001 },
    transport: async ({ url }) => {
      const path = new URL(url).pathname;
      const reply = (body: object) => ({
        status: 200,
        body: JSON.stringify(body),
      });
      if (path.endsWith("/gettoken"))
        return reply({
          errcode: 0,
          access_token: "fixture-access",
          expires_in: 7200,
        });
      if (path.endsWith("/agent/get"))
        return reply({ errcode: 0, agentid: 1000001, close: 0 });
      if (path.endsWith("/user/get")) {
        entered.resolve();
        await resume.promise;
        return reply({ errcode: 0, userid: "wx-alice", status: 1 });
      }
      dispatch(path);
      return reply({ errcode: 0, msgid: "unexpected" });
    },
  });
  const hub = createNotificationHub({
    dataDir,
    clock,
    channel,
    logSink: () => {},
    grantFingerprint: ({ instanceId, recipientAccount }) => {
      const row = store.get(instanceId, recipientAccount);
      return row
        ? JSON.stringify([
            row.mappingStatus,
            row.wecomUserId ?? null,
            row.taskNotifyAuthorized,
            row.bugNotifyAuthorized,
            row.bugMinimalDisclosureApproved,
            row.managerNotifyAuthorized,
            row.allowedProducts,
            row.updatedAt,
          ])
        : undefined;
    },
    identityResolver: {
      ...createWecomIdentityResolver([]),
      resolve(instanceId, account) {
        const row = store.get(instanceId, account);
        if (row?.mappingStatus !== "approved" || !row.wecomUserId)
          return {
            status: row?.mappingStatus === "revoked" ? "revoked" : "missing",
          };
        return {
          status: "approved",
          mapping: {
            instanceId,
            zentaoAccount: account,
            wecomUserId: row.wecomUserId,
            status: "approved",
          },
        };
      },
    },
  });
  try {
    const service = createRecipientAuthorization({
      store,
      cancelPending: hub.cancelPendingForRecipient,
    });
    store.confirm("primary", "admin", [
      {
        ...grantFlags,
        account: "alice",
        wecomUserId: "wx-alice",
        allowedProducts: [29],
      },
    ]);
    const sending = hub.enqueueAndDeliver(
      {
        instanceId: "primary",
        recipientAccount: "alice",
        scenario: "task_due_today",
        objectType: "task",
        objectId: 42,
        eventVersion: "2026-12-07",
        dedupeKey: "test-grant-downgrade-preflight",
        mode: "send",
        message: { type: "text", content: "任务 #42 今日到期" },
      },
      {
        revalidate: async () => {
          const decision = service.authorizeDelivery({
            instanceId: "primary",
            recipientAccount: "alice",
            directoryEntry: alice,
            productId: 29,
            scenario: "task_due_today",
          });
          return decision.valid
            ? { valid: true }
            : { valid: false, reasonCode: decision.reasonCode };
        },
      },
    );
    await Promise.race([
      entered.promise,
      sending.then(() => {
        throw new Error("preflight did not pause");
      }),
    ]);
    try {
      store.confirm("primary", "admin", [
        {
          ...grantFlags,
          account: "alice",
          wecomUserId: "wx-alice",
          allowedProducts: [30],
        },
      ]);
    } finally {
      resume.resolve();
    }
    expect(await sending).toMatchObject({
      state: "cancelled",
      reasonCode: "recipient_product_denied",
    });
    expect(hub.listOutbox("primary", {}).items).toMatchObject([
      { state: "cancelled", reasonCode: "recipient_product_denied" },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    hub.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
