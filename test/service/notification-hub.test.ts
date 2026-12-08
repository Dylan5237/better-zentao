import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { WecomApplicationChannel } from "../../src/api/wecom-application.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { taskNotificationControl } from "../../src/core/store/task-notification-control.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import {
  createNotificationHub,
  type NotificationHub,
  type NotificationRequest,
} from "../../src/services/notification-hub.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const allow = async () => ({ valid: true as const });
const request: NotificationRequest = {
  dedupeKey: "primary:task:31:alice:date",
  scenario: "task_due_today",
  instanceId: "primary",
  recipientAccount: "alice",
  objectType: "task",
  objectId: 31,
  eventVersion: "2026-12-04",
  mode: "send",
  message: { type: "text", content: "任务 #31 今日到期" },
};
const dirs: string[] = [];
let hub: NotificationHub | undefined;
const blockedFetch = vi.fn<typeof fetch>(async () => {
  throw new Error("离线测试禁止出站。");
});

it("WP-M1-A upgrades existing deadline receipts and enforces instance-local action identity after reopening", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-action-migration-"));
  dirs.push(dataDir);
  const options = { dataDir, clock: () => 1700000000000 };
  const legacy = {
    requestId: "legacy-deadline",
    instanceId: "primary",
    taskId: 31,
    operatorAccount: "alice",
    managerAccount: "__unrouted__",
    oldDeadline: "",
    newDeadline: "2026-12-04",
    reason: "离线改期",
    changedAt: options.clock(),
    writeState: "unknown" as const,
    notifyState: "skipped" as const,
  };
  const initial = openNotificationStore(options);
  try {
    initial.recordDeadlineChange(legacy);
  } finally {
    initial.close();
  }
  const db = new DatabaseSync(join(dataDir, "notifications.db"));
  try {
    db.exec(`DROP INDEX deadline_change_zentao_action;
      ALTER TABLE task_deadline_changes DROP COLUMN source;
      ALTER TABLE task_deadline_changes DROP COLUMN action_link_state;
      ALTER TABLE task_deadline_changes DROP COLUMN previous_max_action_id;
      ALTER TABLE task_deadline_changes DROP COLUMN delivery_mode;
      CREATE UNIQUE INDEX deadline_change_zentao_action
        ON task_deadline_changes(instance_id, zentao_action_id) WHERE zentao_action_id IS NOT NULL;`);
  } finally {
    db.close();
  }
  const native = {
    ...legacy,
    requestId: "zentao-action:primary:451",
    source: "zentao_native" as const,
    actionLinkState: "linked" as const,
    zentaoActionId: 451,
    writeState: "confirmed" as const,
    oldDeadline: legacy.newDeadline,
    newDeadline: "",
  };
  const migrated = openNotificationStore(options);
  try {
    expect(
      migrated.listUnlinkedBztDeadlineChanges("primary", 31),
    ).toMatchObject([
      {
        requestId: legacy.requestId,
        source: "bzt_workbench",
        actionLinkState: "unlinked",
        previousMaxActionId: null,
        deliveryMode: "send",
      },
    ]);
    migrated.recordDeadlineChange(native);
    expect(() =>
      migrated.recordDeadlineChange({
        ...native,
        requestId: "duplicate-action",
      }),
    ).toThrow(/unique constraint/iu);
    migrated.recordDeadlineChange({
      ...native,
      instanceId: "backup",
      requestId: "zentao-action:backup:451",
    });
    migrated.recordDeadlineChange({
      ...native,
      deliveryMode: "dry-run",
      requestId: "zentao-action:dry-run:primary:451",
    });
  } finally {
    migrated.close();
  }
  const reopened = openNotificationStore(options);
  try {
    expect(
      reopened.findDeadlineChangeByZentaoAction("primary", 451),
    ).toMatchObject({
      ...native,
      reason: "详情请在禅道查看",
      deliveryMode: "send",
    });
    expect(
      reopened.findDeadlineChangeByZentaoAction("primary", 451, "dry-run"),
    ).toMatchObject({ requestId: "zentao-action:dry-run:primary:451" });
    expect(
      reopened.findDeadlineChangeByZentaoAction("backup", 451)?.instanceId,
    ).toBe("backup");
  } finally {
    reopened.close();
  }
});
beforeEach(() => {
  blockedFetch.mockClear();
  vi.stubGlobal("fetch", blockedFetch);
});
afterEach(() => {
  hub?.close();
  hub = undefined;
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  expect(blockedFetch).not.toHaveBeenCalled();
});

function setup(
  quiet = false,
  logLevel?: string,
  sendQuotaLimit?: (instanceId: string) => number | undefined,
) {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-notify-"));
  dirs.push(dataDir);
  let now = Date.parse("2026-12-03T15:01:22Z");
  let status: "approved" | "revoked" = "approved";
  const send = vi.fn<WecomApplicationChannel["send"]>(async () => ({
    status: "accepted",
    retryable: false,
  }));
  const audit: string[] = [];
  const open = () => {
    hub?.close();
    hub = createNotificationHub({
      dataDir,
      clock: () => now,
      timezone: "Asia/Shanghai",
      quietHours: quiet ? ["22:00", "08:00"] : undefined,
      sendQuotaLimit,
      identityResolver: createWecomIdentityResolver([
        {
          instanceId: "primary",
          zentaoAccount: "alice",
          wecomUserId: "wx-alice",
          status,
        },
        {
          instanceId: "primary",
          zentaoAccount: "bob",
          wecomUserId: "wx-bob",
          status: "approved",
        },
      ]),
      channel: { send },
      logSink: (line) => audit.push(line),
      env: {
        BZT_WECOM_WEBHOOK: "https://example.invalid/?key=fixture-robot-key",
        BZT_WECOM_APP_SECRET: "fixture-app-secret",
        BZT_LOG_LEVEL: logLevel,
      },
    });
    return hub;
  };
  return {
    dataDir,
    audit,
    send,
    open,
    hub: open(),
    advance: (ms: number) => {
      now += ms;
    },
    revoke: () => {
      status = "revoked";
    },
  };
}

it("WP-M1-A preserves queued native notices when workbench adjustment is disabled", async () => {
  const fx = setup(true);
  const bzt = "deadline-change:offline-request-31:31:alice";
  const native = "deadline-change:zentao-action:primary:800:31:alice";
  for (const dedupeKey of [bzt, native]) {
    expect(
      await fx.hub.enqueueAndDeliver(
        {
          ...request,
          scenario: "task_deadline_changed",
          dedupeKey,
        },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "pending" });
  }
  const control = taskNotificationControl(fx.dataDir, () => 1700000000000);
  try {
    control.cancelIncompatible("send", "off", false, "off", "primary");
    expect(fx.hub.findDelivery("send", bzt)?.state).toBe("cancelled");
    expect(fx.hub.findDelivery("send", native)?.state).toBe("pending");
    control.cancelIncompatible("dry-run", "off", false, "off", "primary");
    expect(fx.hub.findDelivery("send", native)?.state).toBe("cancelled");
  } finally {
    control.close();
  }
});

describe("通知中台离线验收", () => {
  it("直接传入超长或含凭据正文时，仅审计安全的拒绝信息", async () => {
    const fx = setup(false, "error");
    for (const content of ["😀".repeat(513), "fixture-app-secret"]) {
      expect(
        await fx.hub.enqueueAndDeliver({
          ...request,
          message: { type: "text", content },
        }),
      ).toMatchObject({ state: "failed", reasonCode: "invalid_request" });
    }
    expect(fx.audit.map((line) => JSON.parse(line))).toEqual(
      ["invalid_fields", "unsafe_content"].map((reasonCode) => ({
        event: "notification_rejected",
        status: "invalid_request",
        reasonCode,
        scenario: "task_due_today",
        objectId: 31,
      })),
    );
    expect(fx.send).not.toHaveBeenCalled();
  });
  it("不同收件人分别发送，重启后去重，审计仅含白名单字段", async () => {
    const fx = setup();
    await Promise.all([
      fx.hub.enqueueAndDeliver(request, { revalidate: allow }),
      fx.hub.enqueueAndDeliver(request, { revalidate: allow }),
    ]);
    await fx.hub.enqueueAndDeliver(
      { ...request, dedupeKey: "bob:31", recipientAccount: "bob" },
      { revalidate: allow },
    );
    expect(
      await fx.open().enqueueAndDeliver(request, { revalidate: allow }),
    ).toMatchObject({ state: "accepted" });
    expect(fx.send.mock.calls.map(([id]) => id)).toEqual([
      "wx-alice",
      "wx-bob",
    ]);
    expect(
      fx.audit.map((line) => Object.keys(JSON.parse(line)).sort()),
    ).toEqual(
      Array.from({ length: 2 }, () => [
        "event",
        "instanceId",
        "objectId",
        "objectType",
        "scenario",
        "state",
      ]),
    );
    assertNoSensitiveData(fx.audit, [
      "wx-alice",
      "wx-bob",
      "任务 #31 今日到期",
      "fixture-app-secret",
    ]);
  });

  it("静默期间落库，重启后到本地八点复核 ACL 再取消", async () => {
    const fx = setup(true);
    const until = Date.parse("2026-12-04T00:00:00Z");
    const denied = vi.fn(async () => ({
      valid: false as const,
      reasonCode: "acl_denied",
    }));
    expect(
      await fx.hub.enqueueAndDeliver(request, { revalidate: denied }),
    ).toMatchObject({
      state: "pending",
      reasonCode: "quiet_hours",
      nextAttemptAt: until,
    });
    const restarted = fx.open();
    expect(await restarted.flushPending({ revalidate: denied })).toEqual([]);
    fx.advance(until - Date.parse("2026-12-03T15:01:22Z"));
    expect(await restarted.flushPending({ revalidate: denied })).toEqual([
      expect.objectContaining({ state: "cancelled", reasonCode: "acl_denied" }),
    ]);
    expect(denied).toHaveBeenCalledTimes(1);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("崩溃中的 sending 恢复为 unknown，之后不重试", async () => {
    const fx = setup(true);
    await fx.hub.enqueueAndDeliver(request, { revalidate: allow });
    const db = new DatabaseSync(join(fx.dataDir, "notifications.db"));
    db.exec(
      "UPDATE notification_outbox SET state = 'sending', reason_code = NULL, attempt_count = 1",
    );
    db.close();
    const restarted = fx.open();
    expect(
      await restarted.enqueueAndDeliver(request, { revalidate: allow }),
    ).toMatchObject({ state: "unknown", reasonCode: "interrupted_sending" });
    fx.advance(86_400_000);
    expect(await restarted.flushPending({ revalidate: allow })).toEqual([]);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("仅明确可重试拒绝安排退避，重试到上限后失败", async () => {
    const fx = setup();
    fx.send.mockResolvedValue({
      status: "failed",
      reasonCode: "rate_limited",
      retryable: true,
    });
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, maxAttempts: 2 },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(await fx.hub.flushPending({ revalidate: allow })).toEqual([]);
    fx.advance(60_000);
    expect(await fx.hub.flushPending({ revalidate: allow })).toEqual([
      expect.objectContaining({ state: "failed", attemptCount: 2 }),
    ]);
    fx.send.mockResolvedValueOnce({
      status: "failed",
      reasonCode: "not_visible",
      retryable: false,
    });
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, dedupeKey: "other" },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "failed", reasonCode: "not_visible" });
    fx.send.mockResolvedValueOnce({
      status: "unknown",
      reasonCode: "transport_error",
      retryable: false,
    });
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, dedupeKey: "last" },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "unknown" });
    fx.advance(86_400_000);
    expect(await fx.hub.flushPending({ revalidate: allow })).toEqual([]);
    expect(fx.send).toHaveBeenCalledTimes(4);
  });

  it("撤销时取消待发项，模拟和正式发送独立去重", async () => {
    const fx = setup(true);
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, mode: "dry-run", quietHoursPolicy: "immediate" },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "simulated" });
    expect(fx.send).not.toHaveBeenCalled();
    expect(
      await fx.hub.enqueueAndDeliver(request, { revalidate: allow }),
    ).toMatchObject({ state: "pending" });
    fx.revoke();
    const restarted = fx.open();
    fx.advance(86_400_000);
    expect(await restarted.flushPending({ revalidate: allow })).toEqual([
      expect.objectContaining({
        state: "cancelled",
        reasonCode: "mapping_revoked",
      }),
    ]);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("拒绝凭据，缺少业务复核时不发送，支持按对象取消", async () => {
    const fx = setup();
    expect(
      await fx.hub.enqueueAndDeliver(
        {
          ...request,
          message: { type: "text", content: "fixture-app-secret" },
        },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "failed", reasonCode: "invalid_request" });
    expect(await fx.hub.enqueueAndDeliver(request)).toMatchObject({
      state: "pending",
      reasonCode: "revalidation_required",
    });
    expect(
      fx.hub.cancelPendingForObject("primary", "task", 31, "object_changed"),
    ).toBe(1);
    expect(fx.hub.summary()).toMatchObject({ cancelled: 1, pending: 0 });
    expect(fx.send).not.toHaveBeenCalled();
    expect(
      readFileSync(join(fx.dataDir, "notifications.db")).includes(
        "fixture-app-secret",
      ),
    ).toBe(false);
  });

  it("拒绝带标记的患者资料和上游原文", async () => {
    const fx = setup();
    for (const content of [
      '{"id":31,"desc":"upstream body"}',
      "患者姓名：合成测试人",
    ]) {
      expect(
        await fx.hub.enqueueAndDeliver(
          { ...request, message: { type: "text", content } },
          { revalidate: allow },
        ),
      ).toMatchObject({ state: "failed", reasonCode: "invalid_request" });
    }
    expect(() =>
      fx.hub.saveBaseline("unsafe", { patient_id: "offline-patient" }),
    ).toThrow();
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("冲刷按业务场景筛选，模拟重新复核且不走发送通道", async () => {
    const fx = setup(true);
    await fx.hub.enqueueAndDeliver(request);
    await fx.hub.enqueueAndDeliver({
      ...request,
      dedupeKey: "bug:31",
      scenario: "bug_accepted",
      objectType: "bug",
      mode: "dry-run",
    });
    fx.advance(
      Date.parse("2026-12-04T00:00:00Z") - Date.parse("2026-12-03T15:01:22Z"),
    );
    const revalidate = vi.fn(allow);
    expect(
      await fx.hub.flushPending({ scenarios: ["bug_accepted"], revalidate }),
    ).toEqual([expect.objectContaining({ state: "simulated" })]);
    expect(revalidate).toHaveBeenCalledExactlyOnceWith(
      {
        scenario: "bug_accepted",
        instanceId: "primary",
        recipientAccount: "alice",
        objectType: "bug",
        objectId: 31,
        eventVersion: "2026-12-04",
      },
      expect.any(AbortSignal),
    );
    expect(fx.hub.summary()).toMatchObject({ pending: 1, simulated: 1 });
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("按键保存基线、按实例和操作者查询延期回执", () => {
    const fx = setup();
    const record = {
      requestId: "req-1",
      instanceId: "primary",
      taskId: 31,
      operatorAccount: "alice",
      managerAccount: "bob",
      oldDeadline: "2026-12-03",
      newDeadline: "2026-12-04",
      reason: "等待环境",
      changedAt: 1,
      writeState: "pending",
      notifyState: "pending",
    } as const;
    fx.hub.saveBaseline("scope-primary", { ids: [31] });
    expect(
      fx.hub.getBaseline(
        "scope-primary",
        z.object({ ids: z.array(z.number()) }),
      ),
    ).toEqual({ ids: [31] });
    expect(fx.hub.recordDeadlineChange(record).created).toBe(true);
    expect(fx.hub.recordDeadlineChange(record).created).toBe(false);
    expect(
      fx.hub.updateDeadlineChange("req-1", {
        writeState: "confirmed",
        notifyState: "skipped",
      }),
    ).toMatchObject({ writeState: "confirmed", notifyState: "skipped" });
    const restarted = fx.open();
    expect(restarted.findDeadlineChangeByRequestId("req-1")).toMatchObject({
      taskId: 31,
    });
    expect(restarted.listDeadlineChangesForOperator("backup", "alice")).toEqual(
      [],
    );
    expect(
      restarted.listDeadlineChangesForOperator("primary", "alice"),
    ).toHaveLength(1);
  });

  it("试点累计真发上限原子限制并发、unknown 与 dry-run 豁免", async () => {
    let cap = 2;
    const fx = setup(false, undefined, () => cap);
    const makeReq = (key: string, mode: "send" | "dry-run" = "send") => ({
      ...request,
      dedupeKey: key,
      mode,
    });

    // dry-run 不计入也不受真发上限拦截
    expect(
      await fx.hub.enqueueAndDeliver(makeReq("sim-1", "dry-run"), {
        revalidate: allow,
      }),
    ).toMatchObject({ state: "simulated" });
    expect(fx.send).not.toHaveBeenCalled();

    // 1 条 unknown + 并发 3 条 send，总共最多放行 2 次真实通道调用
    fx.send
      .mockResolvedValueOnce({
        status: "unknown",
        reasonCode: "transport_error",
        retryable: false,
      })
      .mockResolvedValue({ status: "accepted", retryable: false });

    const r1 = await fx.hub.enqueueAndDeliver(makeReq("s-unknown"), {
      revalidate: allow,
    });
    expect(r1.state).toBe("unknown");

    const burst = await Promise.all([
      fx.hub.enqueueAndDeliver(makeReq("s-2"), { revalidate: allow }),
      fx.hub.enqueueAndDeliver(makeReq("s-3"), { revalidate: allow }),
      fx.hub.enqueueAndDeliver(makeReq("s-4"), { revalidate: allow }),
    ]);
    expect(burst.filter((r) => r.state === "accepted")).toHaveLength(1);
    expect(
      burst.filter(
        (r) =>
          r.state === "cancelled" &&
          r.reasonCode === "pilot_send_quota_reached",
      ),
    ).toHaveLength(2);
    expect(fx.send).toHaveBeenCalledTimes(2);

    // 上限设为 0 时，首条即被原子拦截
    cap = 0;
    const zeroFx = setup(false, undefined, () => cap);
    expect(
      await zeroFx.hub.enqueueAndDeliver(
        { ...request, dedupeKey: "zero-1" },
        { revalidate: allow },
      ),
    ).toMatchObject({
      state: "cancelled",
      reasonCode: "pilot_send_quota_reached",
    });
    expect(zeroFx.send).not.toHaveBeenCalled();
  });

  it("后台退避重试和静默延后唤醒在累计上限已满时一律取消且不外发", async () => {
    const fx = setup(true, undefined, () => 1);
    // 1. 静默期间进入 defer 队列
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, dedupeKey: "quiet-deferred" },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "pending", reasonCode: "quiet_hours" });

    // 2. 另一条允许立即外发的通知在退避前先占满配额 1
    fx.send
      .mockResolvedValueOnce({
        status: "failed",
        reasonCode: "rate_limited",
        retryable: true,
      })
      .mockResolvedValueOnce({ status: "accepted", retryable: false });
    expect(
      await fx.hub.enqueueAndDeliver(
        { ...request, dedupeKey: "retry-loser", quietHoursPolicy: "immediate" },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "pending", attemptCount: 1 });
    expect(
      await fx.hub.enqueueAndDeliver(
        {
          ...request,
          dedupeKey: "quota-filler",
          quietHoursPolicy: "immediate",
        },
        { revalidate: allow },
      ),
    ).toMatchObject({ state: "accepted" });
    expect(fx.send).toHaveBeenCalledTimes(2);

    // 3. 推进时钟过退避与静默结束时刻，两条 pending 均在 flushPending 中被配额原子取消
    fx.advance(10 * 60 * 60_000);
    const flushed = await fx.hub.flushPending({ revalidate: allow });
    expect(flushed).toHaveLength(2);
    for (const item of flushed) {
      expect(item).toMatchObject({
        state: "cancelled",
        reasonCode: "pilot_send_quota_reached",
      });
    }
    expect(fx.send).toHaveBeenCalledTimes(2);
  });
});
