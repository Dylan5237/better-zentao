import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { serverConfigSchema } from "../../src/core/server-config.ts";
// @ts-expect-error Native browser module.
import { renderNotificationPreview } from "../../web/notification-preview.js";
import { browser, login, useServerFixture } from "../helpers/server-fixture.ts";
import { deadlineDocument } from "../helpers/task-deadline-dom.ts";
import {
  activeNotification,
  changeRequest,
  fakeDeadlineApi,
  taskDay,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const fixture = useServerFixture();
const path = "/api/notifications/preview";

it("通知预览要求登录和通知总开关，且仅接受 GET", async () => {
  const client = browser(await fixture.start());
  expect((await client.send(path)).status).toBe(401);
  expect((await login(client)).body).not.toHaveProperty("notificationPreview");
  expect((await client.send(path)).body).toMatchObject({
    code: "PERMISSION_DENIED",
  });
  expect((await client.send(path, {})).status).toBe(405);
});

it("通知预览只用本人会话，脱敏展示任务、手工线索和发布文案，账本与改期门禁不变", async () => {
  fixture.advance(taskNow - Date.UTC(2026, 10, 26, 1));
  const server = await fixture.start({
    managerScopes: [
      {
        id: "mgr",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "product", productId: 29 },
      },
    ],
    notify: serverConfigSchema.shape.notify.parse({
      ...activeNotification,
      adminAccounts: ["alice"],
      bugLifecycleNotify: {
        mode: "dry-run",
        products: [42],
        scannerAccounts: ["bob"],
      },
    }),
  });
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RD: ["alice"] },
      products: {
        "29": { name: "离线产品", state: "runtime" },
        "42": { name: "<离线反馈组>", state: "runtime" },
      },
      modules: {
        "29:4": { name: "模块", devLead: "manager" },
        "42:7": { name: "离线模块" },
      },
    }),
  );
  const client = browser(server);
  const upstream = fixture.upstream();
  const standard = upstream.fetcher;
  const fake = fakeDeadlineApi();
  fake.omitDetailProduct();
  const task = fake.tasks.get(31);
  if (!task) throw new Error("missing task fixture");
  task.name = "患者姓名：SYNTHETIC_PATIENT";
  const calls: string[] = [];
  vi.stubGlobal("fetch", ((url, init) => {
    const parsed = new URL(String(url));
    const upstreamPath = parsed.pathname;
    if (parsed.origin !== upstream.instances.instanceA.baseUrl)
      throw new Error("Unexpected outbound preview call");
    if (
      upstreamPath.startsWith("/api.php/v1/tasks/") ||
      upstreamPath.startsWith("/api.php/v1/executions/") ||
      upstreamPath === "/api.php/v2/executions" ||
      upstreamPath === "/api.php/v2/my/work" ||
      upstreamPath === "/api.php/v2/users" ||
      upstreamPath.startsWith("/api.php/v1/products/42/")
    ) {
      expect(init?.method ?? "GET").toBe("GET");
      const requester = upstream.requests.find(
        ({ path }) => path === "/api.php/v1/user",
      )?.token;
      expect(requester).toBeTruthy();
      expect(new Headers(init?.headers).get("Token")).toBe(requester);
      calls.push(upstreamPath);
    }
    switch (upstreamPath) {
      case "/api.php/v2/my/work":
        // 禅道“我的任务 · 指派给我”：只返回本人的未完成任务。
        return Promise.resolve(
          Response.json({
            tasks: [...fake.tasks.values()].filter(
              ({ assignedTo }) => assignedTo === "alice",
            ),
            pager: { recTotal: 2 },
            todoCount: {},
          }),
        );
      case "/api.php/v2/users":
        return Promise.resolve(
          Response.json({
            users: [
              {
                id: 1,
                account: "alice",
                realname: "离线成员",
                dept: 0,
                role: "dev",
                deleted: false,
              },
            ],
            total: 1,
          }),
        );
      case "/api.php/v1/products/42/bugs":
        return Promise.resolve(
          Response.json({
            bugs: [
              {
                id: 101,
                product: 42,
                module: 7,
                status: "active",
                title:
                  "【离线成员】SYNTHETIC_TITLE 患者姓名：SYNTHETIC_PATIENT",
                steps: "SYNTHETIC_STEPS",
              },
              {
                id: 102,
                product: 42,
                status: "closed",
                title: "【反馈人：SYNTHETIC_PATIENT】 未登记文本",
                feedbackBy: "alice",
              },
            ],
            total: 2,
          }),
        );
      case "/api.php/v1/products/42/releases":
        return Promise.resolve(Response.json({ releases: [], total: 0 }));
    }
    return upstreamPath.startsWith("/api.php/v1/tasks/") ||
      upstreamPath.startsWith("/api.php/v1/executions/") ||
      upstreamPath === "/api.php/v2/executions"
      ? fake.handler(url, init)
      : standard(url, init);
  }) satisfies typeof fetch);
  expect((await login(client)).body).toMatchObject({
    notificationPreview: true,
  });
  expect(
    (await client.send(path, undefined, { "X-Bzt-Csrf": "invalid" })).status,
  ).toBe(403);
  const result = await client.send(path, undefined, {
    "X-Bzt-Csrf": undefined,
  });
  expect(result.status).toBe(200);
  expect(result.body).toHaveProperty(
    "bugLifecycle.productsPreview.0.productName",
    "离线反馈组",
  );
  expect(result.body).toMatchObject({
    sessionBoundaryNote: expect.stringContaining("依赖有效工作台会话"),
    taskDeadline: {
      mode: "dry-run",
      adjustEnabled: false,
      writeAvailable: false,
      mappingStatus: "approved",
      completeness: "complete",
      summary: { total: 2, dueToday: 2 },
      items: [
        {
          id: 31,
          name: "详情请在工作台查看",
          product: 29,
          module: 4,
          productName: "离线产品",
          moduleName: "模块",
          deadline: taskDay,
          timeState: "due_today",
          managerAccount: "manager",
          previewMessage: expect.objectContaining({
            type: "markdown",
            content: expect.stringContaining("【今日到期】任务提醒"),
          }),
        },
        { id: 32, product: 30, productName: null, moduleName: null },
      ],
    },
    bugLifecycle: {
      mode: "dry-run",
      scannerAllowed: false,
      completeness: "complete",
      productsPreview: [
        {
          productId: 42,
          totalBugs: 2,
          activeBugs: 1,
          closedBugs: 1,
          titleHintCount: 1,
          structuredResolvedCount: 1,
          sampleAcceptedMessage: expect.stringContaining(
            "**【Bug 已受理】离线反馈组**\n> 问题：#101（标题含敏感信息，请到工作台查看）\n> 模块：离线模块",
          ),
          sampleReleasedMessage: expect.stringContaining(
            "请协助验收；如仍有问题请按原渠道反馈。",
          ),
          manualConfirmHints: [
            {
              bugId: 101,
              hintCandidate: "离线成员",
              hasStructuredFeedback: false,
            },
            { bugId: 102, feedbackAccount: "alice" },
          ],
        },
      ],
    },
    recentOutbox: { accepted: 0, pending: 0, simulated: 0 },
  });
  expect(JSON.stringify(result.body)).not.toMatch(
    /SYNTHETIC_|wx-alice|原始标题/u,
  );
  expect(calls).toContain("/api.php/v1/products/42/bugs");
  const beforeSecondPreview = calls.length;
  expect(
    (await client.send(path, undefined, { "X-Bzt-Csrf": undefined })).status,
  ).toBe(200);
  expect(
    calls
      .slice(beforeSecondPreview)
      .filter(
        (upstreamPath) =>
          upstreamPath.startsWith("/api.php/v1/executions/") ||
          upstreamPath === "/api.php/v2/executions" ||
          upstreamPath === "/api.php/v2/my/work",
      ),
  ).toEqual([]);
  // 复用清单时只逐条回读本人任务（转派或完成后不再保留）。
  expect(
    calls
      .slice(beforeSecondPreview)
      .filter((upstreamPath) => upstreamPath.startsWith("/api.php/v1/tasks/")),
  ).toEqual(["/api.php/v1/tasks/31", "/api.php/v1/tasks/32"]);
  fixture.advance(31_000);
  const beforeThirdPreview = calls.length;
  expect(
    (await client.send(path, undefined, { "X-Bzt-Csrf": undefined })).status,
  ).toBe(200);
  expect(
    calls
      .slice(beforeThirdPreview)
      .some(
        (upstreamPath) =>
          upstreamPath.startsWith("/api.php/v1/tasks/") ||
          upstreamPath.startsWith("/api.php/v1/executions/") ||
          upstreamPath === "/api.php/v2/executions",
      ),
  ).toBe(true);
  expect((await client.send("/api/tasks/deadline-candidates")).status).toBe(
    403,
  );
  expect(
    (await client.send("/api/tasks/deadline-adjust", changeRequest)).status,
  ).toBe(403);
  expect(fake.puts).toEqual([]);
  await expect(
    readFile(join(fixture.root(), "data", "bug-lifecycle.db")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const db = new DatabaseSync(
    join(fixture.root(), "data", "notifications.db"),
    { readOnly: true },
  );
  try {
    for (const table of [
      "notification_baselines",
      "notification_outbox",
      "task_deadline_changes",
      "task_risk_rounds",
    ])
      expect(
        db.prepare(`SELECT count(*) AS count FROM ${table}`).get(),
      ).toMatchObject({ count: 0 });
  } finally {
    db.close();
  }
  expect((await client.send("/notification-preview.js")).status).toBe(200);

  const root = deadlineDocument();
  await renderNotificationPreview(root, {
    preview: async () => result.body,
    current: () => true,
    notificationAdmin: true,
  });
  const taskDetails = root.find("li").find("details");
  expect(taskDetails.text).toContain("【今日到期】任务提醒");
  expect(taskDetails.text).toContain("任务：#31");
  expect(taskDetails.text).toContain("详情请在工作台查看");
  expect(taskDetails.text).not.toContain("SYNTHETIC_PATIENT");
  expect(root.text).toContain("产品 离线产品 · 模块 模块");
  expect(root.text).toContain("产品 #30");
  expect(root.text).not.toMatch(/产品 产品 #|模块 模块 #/u);
  expect(root.text).toContain("【Bug 已受理】离线反馈组");
  expect(root.text).toContain("问题：#101（标题含敏感信息，请到工作台查看）");
  expect(root.text).toContain("模块：离线模块");
  expect(root.text).not.toMatch(/\*\*|<\/?font\b/u);
});

it("CR-020 试点外的通知预览说明范围，不能显示空的到期统计", async () => {
  const root = deadlineDocument();
  await renderNotificationPreview(root, {
    current: () => true,
    preview: async () => ({
      sessionBoundaryNote: "离线样例",
      taskDeadline: {
        statusNote: "当前账号不在本轮通知试点内。",
        summary: {},
        items: [],
      },
      bugLifecycle: { mode: "off", statusNote: "未启用" },
    }),
  });
  expect(root.text).toContain("当前账号不在本轮通知试点内。");
  expect(root.text).not.toMatch(/今日到期|当前没有可预览的本人任务/u);
});

it("CR-020 任务先于策略显示，演练不冒充投递，改期入口逐条授权", async () => {
  const root = deadlineDocument();
  const ids: number[] = [];
  await renderNotificationPreview(root, {
    current: () => true,
    openDeadline: (id: number) => ids.push(id),
    preview: async () => ({
      sessionBoundaryNote: "演练",
      effectivePolicy: { enabled: true, grantStatus: "missing" },
      taskDeadline: {
        mode: "dry-run",
        adjustEnabled: true,
        writeAvailable: true,
        summary: { overdue: 1 },
        items: [
          { id: 10, name: "按期任务", timeState: "normal", canAdjust: false },
          {
            id: 38,
            name: "已延误的任务",
            timeState: "overdue",
            canAdjust: true,
          },
        ],
      },
      bugLifecycle: { mode: "off", statusNote: "未启用" },
    }),
  });
  expect(root.text).toMatch(
    /模拟.*不会发送.*已延误的任务.*按期任务.*我的任务通知策略/su,
  );
  expect(root.text.match(/调整截止日期/gu)).toHaveLength(1);
  root.find("li").find("button").dispatchEvent(new Event("click"));
  expect(ids).toEqual([38]);
});

it("通知预览使用 textContent 保留未知标签文字并换行显示白卡片", async () => {
  const root = deadlineDocument();
  await renderNotificationPreview(root, {
    current: () => true,
    preview: async () => ({
      sessionBoundaryNote: "离线样例",
      recentOutbox: {},
      taskDeadline: {
        mode: "dry-run",
        mappingStatus: "approved",
        summary: {},
        items: [
          {
            id: 31,
            name: "离线任务",
            timeState: "due_today",
            previewMessage: {
              type: "textcard",
              title: "任务提醒",
              description:
                '<div class="normal">第一行</div><div class="highlight">第二行</div><img src=x>',
            },
          },
        ],
      },
      bugLifecycle: { mode: "off", productsPreview: [] },
    }),
  });
  const bubble = root.find("li").find("details").children[1];
  expect(bubble?.find("strong").text.trim()).toBe("任务提醒");
  const lines = bubble?.children
    .filter((node) => node.tag === "p")
    .map((node) => node.text.trim());
  expect(lines).toEqual(["第一行", "第二行", "<img src=x>"]);
});
