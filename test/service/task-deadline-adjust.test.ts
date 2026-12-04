import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ZentaoReadClient } from "../../src/api/client.ts";
import type { WecomApplicationWithVisibility } from "../../src/api/wecom-application.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import {
  buildTaskDeadlineChangedMessage,
  createTaskDeadlineAdjustService,
} from "../../src/services/task-deadline-adjust.ts";
import { createTargetWriteCoordinator } from "../../src/services/write-coordinator.ts";
import {
  activeNotification,
  changeRequest,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

let resources: DisposableStack;
beforeEach(() => {
  resources = new DisposableStack();
});
afterEach(() => {
  try {
    resources.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});

function fixture(
  overrides: Partial<
    Parameters<typeof createTaskDeadlineAdjustService>[0]
  > = {},
) {
  const fake = fakeDeadlineApi();
  vi.stubGlobal("fetch", fake.handler);
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-adjust-"));
  resources.defer(() => rmSync(dataDir, { recursive: true, force: true }));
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
  resources.defer(() => hub.close());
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
    authorizedManagers: [
      { instanceId: "instanceA", managerAccount: "manager", products: [29] },
    ],
    ...overrides,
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

it.each([
  { mode: "dry-run" as const, reasonCode: "manager_notify_not_live" },
  { mode: "off" as const, reasonCode: "notification_disabled" },
])(
  "绕过配置解析仍禁止在 $mode 模式改期，历史确认不派发模拟通知",
  async ({ mode, reasonCode }) => {
    const fx = fixture({ mode });
    await expect(
      fx.service.change(fx.scope, changeRequest),
    ).rejects.toMatchObject({
      code: "RULE_VIOLATION",
      details: { reasonCode },
    });
    expect(fx.puts).toEqual([]);
    const task = fx.tasks.get(31);
    if (!task) throw new Error("缺少离线夹具");
    task.deadline = changeRequest.newDeadline;
    fx.hub.recordDeadlineChange({
      instanceId: fx.scope.instanceId,
      taskId: changeRequest.taskId,
      requestId: changeRequest.requestId,
      operatorAccount: fx.scope.account,
      managerAccount: "manager",
      oldDeadline: changeRequest.expectedOldDeadline,
      newDeadline: changeRequest.newDeadline,
      reason: changeRequest.reason,
      changedAt: taskNow,
      writeState: "unknown",
      notifyState: "pending",
    });
    await expect(fx.service.candidates(fx.scope)).resolves.toMatchObject({
      writeAvailable: false,
      recent: [{ writeState: "confirmed", notifyState: "skipped" }],
    });
    expect(fx.hub.summary().simulated).toBe(0);
    expect(fx.send).not.toHaveBeenCalled();
  },
);

function productDefaults(team: ReturnType<typeof fakeDeadlineApi>["team"]) {
  return teamConfigSchema.parse({
    ...team,
    products: {
      ...team.products,
      "42": { name: "另一个离线产品", state: "runtime" },
    },
    modules: {},
    moduleDefaults: {
      "29": { devLead: "manager" },
      "42": { devLead: "manager" },
    },
  });
}

it.each([29, 42])(
  "详情省略产品时按产品 #%i 核验离线主管授权",
  async (product) => {
    const fx = fixture();
    fx.omitDetailProduct();
    const task = fx.tasks.get(31);
    if (!task) throw new Error("缺少离线任务");
    task.product = product;
    const scope = { ...fx.scope, team: productDefaults(fx.scope.team) };
    if (product === 42) {
      await expect(
        fx.service.change(scope, changeRequest),
      ).rejects.toMatchObject({
        code: "RULE_VIOLATION",
        details: { reasonCode: "manager_authorization_unverified" },
      });
      expect(fx.puts).toEqual([]);
      expect(fx.send).not.toHaveBeenCalled();
      return;
    }
    await expect(
      fx.service.change(scope, changeRequest),
    ).resolves.toMatchObject({
      writeState: "confirmed",
      notifyState: "accepted",
    });
    expect(fx.puts).toHaveLength(1);
    expect(fx.send).toHaveBeenCalledExactlyOnceWith(
      "wx-manager",
      {
        type: "markdown",
        content: expect.stringContaining("> 归属：离线产品 / 模块 #4"),
      },
      expect.any(AbortSignal),
    );
  },
);

it.each([undefined, "/api.php/v1/tasks/31", "/api.php/v1/executions/7/tasks"])(
  "使用主管会话独立核对缺失产品，拒绝路径 %s",
  async (deniedPath) => {
    const fx = fixture({
      managerScope: () => ({ client: managerClient, isAuthorized: () => true }),
    });
    const managerToken = "offline-manager-fixture";
    fx.omitDetailProduct();
    const managerReads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((url, init) => {
        const path = new URL(String(url)).pathname;
        if (new Headers(init?.headers).get("Token") === managerToken) {
          managerReads.push(path);
          if (path === deniedPath)
            return Promise.resolve(new Response(null, { status: 403 }));
        }
        return fx.handler(url, init);
      }),
    );
    const managerClient: ZentaoReadClient = fx.client("manager", managerToken);
    const scope = { ...fx.scope, team: productDefaults(fx.scope.team) };
    if (deniedPath) {
      await expect(
        fx.service.change(scope, changeRequest),
      ).rejects.toMatchObject({
        code: "RULE_VIOLATION",
        details: { reasonCode: "manager_acl_denied" },
      });
      expect(managerReads).toContain(deniedPath);
      expect(fx.puts).toHaveLength(0);
      expect(fx.send).not.toHaveBeenCalled();
    } else {
      await expect(
        fx.service.change(scope, changeRequest),
      ).resolves.toMatchObject({
        writeState: "confirmed",
        notifyState: "accepted",
      });
      expect(managerReads).toContain("/api.php/v1/tasks/31");
      expect(managerReads).toContain("/api.php/v1/executions/7/tasks");
      expect(fx.puts).toHaveLength(1);
    }
  },
);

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

it("改期回读已确认时操作人退出，主管通知仍入队等待有效会话", async () => {
  const fx = fixture();
  const lifetime = new AbortController();
  const scope = {
    ...fx.scope,
    signal: lifetime.signal,
    isAuthorized: () => !lifetime.signal.aborted,
  };
  fx.invalidate.mockImplementation(() => lifetime.abort());
  await expect(fx.service.change(scope, changeRequest)).resolves.toMatchObject({
    writeState: "confirmed",
    notifyState: "pending",
    outboxId: expect.any(Number),
  });
  expect(fx.hub.summary().pending).toBe(1);
  expect(fx.send).not.toHaveBeenCalled();
  expect(fx.puts).toHaveLength(1);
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
  fx.omitDetailProduct();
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
  expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
    type: "markdown",
    content: expect.stringContaining("> 归属：离线产品 / 模块"),
  });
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

it("改期通知使用中文归属和固定时间，并清洗标题及历史原因中的标记", () => {
  const scope = {
    team: fakeDeadlineApi().team,
    account: "alice",
    timezone: "Asia/Shanghai",
  };
  const task = {
    id: 31,
    name: "整理<font>报表\n>查看</font>",
    product: 29,
    module: 4,
  };
  const receipt = {
    oldDeadline: "",
    newDeadline: changeRequest.newDeadline,
    reason: "联调\n> 延期<div>安排</div>",
    changedAt: Date.parse("2026-12-03T16:05:59Z"),
  };
  expect(buildTaskDeadlineChangedMessage(task, receipt, scope)).toEqual({
    type: "markdown",
    content: [
      "**【任务改期】截止日期已调整**",
      "> 任务：#31 整理 font 报表 查看 /font",
      "> 归属：离线产品 / 模块",
      '> 截止日：未设置 → <font color="warning">2026-12-08</font>',
      "> 原因：联调 延期 div 安排 /div",
      '<font color="comment">操作人：alice · 2026-12-04 00:05</font>',
    ].join("\n"),
  });
});

it.each([
  { product: 29, module: undefined, label: "产品 #29" },
  { product: undefined, module: 4, label: "模块 #4" },
  { product: undefined, module: undefined, label: "未指定" },
])("改期通知归属降级为 $label", ({ product, module, label }) => {
  const team = teamConfigSchema.parse({
    products: { "29": { name: "姓名资料", state: "runtime" } },
  });
  const message = buildTaskDeadlineChangedMessage(
    { id: 31, name: "测试工作", product, module },
    {
      oldDeadline: changeRequest.expectedOldDeadline,
      newDeadline: changeRequest.newDeadline,
      reason: "姓名资料",
      changedAt: taskNow,
    },
    { team, account: "alice", timezone: "Asia/Shanghai" },
  );
  expect(message.content).toContain(`> 归属：${label}\n`);
  expect(message.content).toContain("> 原因：详情请在工作台查看\n");
  expect(message.content).not.toContain("姓名资料");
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
  expect(message?.type).toBe("markdown");
  if (message?.type !== "markdown") throw new Error("缺少测试消息");
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(2048);
  expect(message.content).toContain("😀");
  expect(message.content).toContain("操作人：alice · 2026-12-03 10:00");
  expect(message.content).not.toContain("\uFFFD");
  expect(Buffer.from(message.content).toString()).toBe(message.content);
});
