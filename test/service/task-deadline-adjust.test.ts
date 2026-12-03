import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WecomApplicationWithVisibility } from "../../src/api/wecom-application.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import { createTaskDeadlineAdjustService } from "../../src/services/task-deadline-adjust.ts";
import { createTargetWriteCoordinator } from "../../src/services/write-coordinator.ts";
import {
  activeNotification,
  changeRequest,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

function fixture() {
  const fake = fakeDeadlineApi();
  vi.stubGlobal("fetch", fake.handler);
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-adjust-"));
  const identities = createWecomIdentityResolver(
    activeNotification.identities ?? [],
  );
  const send = vi.fn<WecomApplicationWithVisibility["send"]>(async () => ({
    status: "accepted",
    retryable: false,
  }));
  const checkRecipientVisible = vi.fn<
    WecomApplicationWithVisibility["checkRecipientVisible"]
  >(async () => ({ visible: true }));
  const hub = createNotificationHub({
    dataDir,
    clock: () => taskNow,
    identityResolver: identities,
    channel: { send },
    logSink: () => {},
  });
  cleanups.push(() => {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const invalidate = vi.fn();
  const scope = {
    client: fake.client(),
    clock: () => taskNow,
    team: fake.team,
    instanceId: "instanceA",
    instanceHash: "offline",
    account: "alice",
    timezone: "Asia/Shanghai",
    isAuthorized: () => true,
    invalidate,
  };
  const cancelObsolete = vi.fn();
  const service = createTaskDeadlineAdjustService({
    hub,
    identities,
    mode: "send",
    channel: { checkRecipientVisible },
    coordinator: createTargetWriteCoordinator(),
    cancelObsolete,
    capabilityGuard: () => {},
  });
  return {
    ...fake,
    service,
    hub,
    scope,
    send,
    checkRecipientVisible,
    cancelObsolete,
    invalidate,
  };
}

it("同一请求并发只写及通知一次，保留原始改期原因", async () => {
  const fx = fixture();
  const results = await Promise.all([
    fx.service.change(fx.scope, changeRequest),
    fx.service.change(fx.scope, changeRequest),
  ]);
  for (const result of results)
    expect(result).toMatchObject({
      writeState: "confirmed",
      notifyState: "accepted",
      reason: changeRequest.reason,
      managerAccount: "manager",
    });
  expect(fx.puts).toEqual(['{"deadline":"2026-12-08"}']);
  expect(fx.checkRecipientVisible).toHaveBeenCalledExactlyOnceWith(
    "wx-manager",
    expect.any(AbortSignal),
  );
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.cancelObsolete).toHaveBeenCalledExactlyOnceWith(
    "instanceA",
    31,
    "2026-12-03",
  );
  expect(fx.invalidate).toHaveBeenCalledTimes(1);
});

it("不可见主管阻止写入，写确认后的通知失败保留独立状态", async () => {
  const fx = fixture();
  fx.checkRecipientVisible.mockResolvedValueOnce({
    visible: false,
    reasonCode: "not_visible",
    retryable: false,
  });
  await expect(
    fx.service.change(fx.scope, changeRequest),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  expect(fx.puts).toEqual([]);
  fx.send.mockResolvedValueOnce({
    status: "failed",
    reasonCode: "rate_limited",
    retryable: true,
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "pending",
  });
  expect(fx.tasks.get(31)?.deadline).toBe(changeRequest.newDeadline);
  expect(fx.hub.summary().pending).toBe(1);
});

it("未确认回执反查成功再通知，不重复 PUT", async () => {
  const fx = fixture();
  fx.setPut(503, false);
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "unknown",
    notifyState: "skipped",
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "unknown",
  });
  expect(fx.send).not.toHaveBeenCalled();
  const task = fx.tasks.get(31);
  if (task) task.deadline = changeRequest.newDeadline;
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).toHaveBeenCalledTimes(1);
});

it("明确拒绝永久记录失败且停止通知", async () => {
  const fx = fixture();
  fx.setPut(400, false);
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "failed",
    notifyState: "skipped",
  });
  expect(await fx.service.change(fx.scope, changeRequest)).toMatchObject({
    writeState: "failed",
  });
  expect(fx.puts).toHaveLength(1);
  expect(fx.send).not.toHaveBeenCalled();
});

it("拒绝将患者资料落入改期账本", async () => {
  const fx = fixture();
  await expect(
    fx.service.change(fx.scope, { ...changeRequest, reason: "患者 合成姓名" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(fx.puts).toEqual([]);
  expect(
    fx.hub.findDeadlineChangeByRequestId(changeRequest.requestId),
  ).toBeUndefined();
});

it("保留 500 个 emoji 原因，通知按 UTF-8 截断并正常投递", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31);
  if (task) task.name = "🐱".repeat(120);
  const reason = "😀".repeat(500);
  expect(
    await fx.service.change(fx.scope, { ...changeRequest, reason }),
  ).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
    reason,
  });
  const message = fx.send.mock.calls[0]?.[1];
  expect(message?.type).toBe("text");
  if (message?.type !== "text") throw new Error("缺少测试消息");
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(2048);
  expect(message.content).toContain("😀");
  expect(message.content).toContain("变更时间");
  expect(message.content).not.toContain("\uFFFD");
  expect(Buffer.from(message.content).toString()).toBe(message.content);
});
