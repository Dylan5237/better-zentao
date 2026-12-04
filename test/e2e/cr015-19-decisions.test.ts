import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import {
  changeRequest,
  deadlineTask,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const people = ["alice", "bob", "manager", "admin", "collector"].map(
  (account, id) => ({
    id: id + 1,
    account,
    realname: "离线成员" + id,
    dept: 2,
    role: "dev",
    deleted: false,
  }),
);
const clockStep = 60_000;
const recipient = (account: string, productIds = [29, 30]) => ({
  account,
  wecomUserId: "wx-" + account,
  allowedProducts: productIds,
  taskNotifyAuthorized: account === "alice",
  bugNotifyAuthorized: true,
  bugMinimalDisclosureApproved: true,
  managerNotifyAuthorized: true,
});
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.unstubAllGlobals();
  }
});

async function setup({ quiet = false, taskMode = true, oldBug = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bzt-cr015-wave2-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const team = join(root, "team.json");
  const dataDir = join(root, "data");
  await writeFile(
    team,
    JSON.stringify({
      roles: { RD: ["alice", "bob", "manager", "admin"] },
      products: {
        "29": { name: "离线报表", state: "runtime" },
        "30": { name: "离线归档", state: "runtime" },
      },
      modules: { "29:4": { name: "列表" } },
    }),
  );
  let now = quiet ? taskNow - 3 * 3600_000 : taskNow;
  const clock = () => now;
  const fake = fakeDeadlineApi();
  const base = "https://zentao-cr015.invalid";
  const wire = z.object({
    touser: z.string(),
    markdown: z.object({ content: z.string() }),
  });
  const calls: { path: string; method: string; account: string }[] = [];
  const unexpected: string[] = [];
  const sent: { to: string; message: string }[] = [];
  let unknownAccount: string | undefined;
  let failingAccount: string | undefined;
  let replaceExecution = false;
  let moveBug = false;
  const bugs = new Map<
    number,
    {
      id: number;
      product: number;
      status: string;
      title: string;
      steps: string;
      feedbackBy: string;
      openedDate: string;
      module: number;
    }
  >();
  const makeBug = (id: number, feedbackBy: string, opened = clock() + 1) => ({
    id,
    product: 29,
    status: "active",
    title: "离线筛选异常",
    steps: "MOCK_NOT_FOR_DELIVERY",
    feedbackBy,
    openedDate: new Date(opened).toISOString(),
    module: 4,
  });
  if (oldBug) bugs.set(90, makeBug(90, "", now - clockStep));
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (value, init) => {
      const url = new URL(String(value));
      const path = url.pathname;
      if (url.origin === "https://qyapi.weixin.qq.com") {
        switch (path) {
          case "/cgi-bin/gettoken":
            return Response.json({
              errcode: 0,
              access_token: "mock-wecom",
              expires_in: 7200,
            });
          case "/cgi-bin/agent/get":
            return Response.json({ errcode: 0, agentid: 17, close: 0 });
          case "/cgi-bin/user/get":
            return Response.json({
              errcode: 0,
              status: 1,
              userid: url.searchParams.get("userid"),
            });
          case "/cgi-bin/message/send": {
            const { touser, markdown } = wire.parse(
              JSON.parse(String(init?.body)),
            );
            sent.push({ to: touser, message: markdown.content });
            if (
              markdown.content.includes("任务改期") &&
              touser === unknownAccount
            )
              return Response.json({ errcode: 0 });
            if (
              markdown.content.includes("任务改期") &&
              touser === failingAccount
            )
              return Response.json({ errcode: 81013 });
            return Response.json({ errcode: 0, msgid: "mock-" + sent.length });
          }
        }
      }
      if (url.origin !== base) {
        unexpected.push("其他网络地址");
        throw new Error("offline transport only");
      }
      const method = init?.method ?? "GET";
      if (path === "/api.php/v1/tokens" && method === "POST") {
        const { account } = z
          .object({ account: z.string() })
          .parse(JSON.parse(String(init?.body)));
        calls.push({ path, method, account });
        return Response.json({ token: "mock-" + account }, { status: 201 });
      }
      const account =
        new Headers(init?.headers).get("Token")?.replace(/^mock-/u, "") ?? "";
      calls.push({ path, method, account });
      if (path === "/index.php")
        return Response.json({ version: "22.6", URAndSR: true });
      if (path === "/api.php/v1/user")
        return Response.json({
          profile: people.find((row) => row.account === account),
        });
      if (path === "/api.php/v2/users")
        return Response.json({ users: people, total: people.length });
      if (path === "/api.php/v1/departments")
        return Response.json([{ id: 2, name: "离线部门", parent: 0 }]);
      if (path === "/api.php/v1/products/29/bugs")
        return Response.json({ bugs: [...bugs.values()], total: bugs.size });
      const bugPath = /^\/api\.php\/v1\/bugs\/(\d+)$/u.exec(path);
      if (bugPath) {
        const bug = bugs.get(Number(bugPath[1]));
        return bug
          ? Response.json({ ...bug, product: moveBug ? 30 : bug.product })
          : new Response(null, { status: 404 });
      }
      if (replaceExecution && path === "/api.php/v1/executions/7/tasks")
        return Response.json({
          tasks: [deadlineTask(32, 8)],
          total: 1,
          page: 1,
          limit: 100,
        });
      if (
        path === "/api.php/v2/executions" ||
        /^\/api\.php\/v1\/(?:tasks|executions)\//u.test(path)
      ) {
        if (account === "collector" && method !== "GET") {
          unexpected.push("采集身份请求写入");
          throw new Error("read only");
        }
        return fake.handler(url, init);
      }
      unexpected.push(path);
      return new Response(null, { status: 404 });
    }),
  );
  const config = serverConfigSchema.parse({
    externalOrigin: "https://workbench.invalid",
    dataDir,
    instances: {
      primary: { name: "离线实例", baseUrl: base, teamConfigPath: team },
    },
    notify: {
      enabled: true,
      adminAccounts: ["admin"],
      wecomApp: { corpId: "offline", agentId: 17 },
      collectorAuth: {
        provider: "env_secret",
        instances: { primary: { products: [29, 30], projects: [107, 108] } },
      },
      taskDeadlineNotify: { mode: "send" },
      bugLifecycleNotify: { mode: "send", products: [29] },
      ...(quiet && { quietHours: ["20:00", "08:30"] }),
    },
    taskDeadlineAdjust: { enabled: true },
    taskNotifyPolicy: {
      enabled: taskMode,
      global: quiet ? { digestRunAt: "07:00" } : {},
    },
  });
  const env = {
    BZT_COLLECTOR_ACCOUNT: "collector",
    BZT_COLLECTOR_PASSWORD: "mock-collector-password",
    BZT_WECOM_APP_SECRET: "mock-wecom-password",
  };
  const start = () =>
    createServerRuntime({
      config,
      env,
      clock,
      logSink: () => {},
      deadlineCapabilityGuard: () => {},
    });
  let runtime = start();
  cleanups.push(() => {
    runtime.close();
    expect(unexpected).toEqual([]);
    expect(JSON.stringify(sent)).not.toMatch(
      /MOCK_NOT_FOR_DELIVERY|mock-collector-password/iu,
    );
  });
  const grants = openRecipientGrantStore({ dataDir, clock, env });
  cleanups.push(() => grants.close());
  grants.confirm(
    "primary",
    "admin",
    ["alice", "bob", "manager"].map((account) => recipient(account)),
  );
  const readStore = () => openNotificationStore({ dataDir, clock });
  function outbox() {
    const db = readStore();
    try {
      return db.countsByState("primary");
    } finally {
      db.close();
    }
  }
  return {
    outbox,
    storedBugPayloads() {
      const db = new DatabaseSync(join(dataDir, "notifications.db"));
      try {
        return db
          .prepare(
            "SELECT payload_json FROM notification_outbox WHERE scenario = 'bug_accepted'",
          )
          .all();
      } finally {
        db.close();
      }
    },
    bugs,
    makeBug,
    sent,
    fake,
    calls,
    setReplaceExecution: () => {
      replaceExecution = true;
    },
    setMoveBug: () => {
      moveBug = true;
    },
    setUnknown: (id: string) => {
      unknownAccount = id;
    },
    setFailed: (id?: string) => {
      failingAccount = id;
    },
    advance: (ms: number) => {
      now += ms;
    },
    tick: () => runtime.scheduleBackgroundNotificationRound(),
    login: async (account: string) =>
      (
        await runtime.login({
          instanceId: "primary",
          account,
          password: "mock-workbench-password",
        })
      ).sessionId,
    admin: (
      session: string,
      action: Parameters<typeof runtime.notificationAdminAction>[1],
      body: unknown,
    ) => runtime.notificationAdminAction(session, action, body),
    adjust: (session: string) =>
      runtime.submitDeadlineAdjust(session, changeRequest),
    restart() {
      runtime.close();
      runtime = start();
    },
    logout: (session: string) => runtime.logout(session),
  };
}

it("零员工会话执行跨产品汇总、新任务指派和多人 Bug 受理，旧 Bug 永久静默", async () => {
  const f = await setup({ oldBug: true });
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("个人任务时效汇总")),
  ).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringMatching(/#31[\s\S]*#32/u),
    }),
  ]);
  expect(f.sent.some(({ message }) => message.includes("新任务"))).toBe(false);
  f.bugs.set(90, {
    ...f.makeBug(90, "alice,bob"),
    openedDate: "2026-12-01 08:00:00",
  });
  f.fake.tasks.set(
    33,
    Object.assign(deadlineTask(33, 8), { assignedDate: "2026-12-03 10:01:00" }),
  );
  f.bugs.set(101, f.makeBug(101, "alice,missing,bo&amp;b,bob,alice"));
  f.bugs.set(102, f.makeBug(102, "alice," + "字".repeat(96)));
  await f.tick();
  expect(f.sent.filter(({ message }) => message.includes("新任务"))).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringContaining("#33"),
    }),
  ]);
  expect(
    f.sent.filter(
      ({ message }) => message.includes("今日到期") && message.includes("#31"),
    ),
  ).toHaveLength(1);
  const bugMessages = f.sent.filter(({ message }) =>
    message.includes("Bug 已受理"),
  );
  expect(bugMessages.map(({ to }) => to)).toEqual(["wx-alice", "wx-bob"]);
  for (const { message } of bugMessages)
    expect(message).toMatch(
      /离线报表[\s\S]*#101 离线筛选异常[\s\S]*您反馈的问题已确认为 BUG，已受理。/u,
    );
  const outboxPayloads = f.storedBugPayloads();
  expect(outboxPayloads).toHaveLength(2);
  expect(JSON.stringify(outboxPayloads)).not.toMatch(
    /离线筛选异常|MOCK_NOT_FOR_DELIVERY|bo&amp;b/u,
  );
  f.restart();
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("Bug 已受理")),
  ).toEqual(bugMessages);
  expect(
    f.calls.every(
      ({ account, method }) =>
        account === "collector" && ["GET", "POST"].includes(method),
    ),
  ).toBe(true);
});

it("静默后只发仍有效的通知，转派与授权撤销即时取消", async () => {
  const f = await setup({ quiet: true });
  await f.tick();
  f.bugs.set(101, f.makeBug(101, "alice,bob"));
  await f.tick();
  expect(f.sent).toEqual([]);
  expect(f.outbox().pending).toBeGreaterThanOrEqual(3);
  const admin = await f.login("admin");
  await f.admin(admin, "recipients/revoke", { account: "bob" });
  f.logout(admin);
  expect(f.outbox().cancelled).toBeGreaterThanOrEqual(1);
  const task = f.fake.tasks.get(31);
  if (!task) throw new Error("missing fixture");
  task.assignedTo = "bob";
  f.advance(3 * 3600_000);
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("Bug 已受理")),
  ).toEqual([expect.objectContaining({ to: "wx-alice" })]);
  expect(f.sent.some(({ message }) => message.includes("#31"))).toBe(false);
});

it("主管未配置也完成改期，补配合并去重，明确失败可补救而未知回执不重发", async () => {
  const f = await setup({ taskMode: false });
  await f.tick();
  const employee = await f.login("alice");
  const result = await f.adjust(employee);
  expect(result).toMatchObject({
    writeState: "confirmed",
    notifications: [expect.objectContaining({ state: "unrouted" })],
  });
  f.logout(employee);
  expect(f.fake.puts).toHaveLength(1);
  const admin = await f.login("admin");
  const rules = [
    {
      id: "product-manager",
      managerAccount: "manager",
      scope: { type: "product", productId: 29 },
    },
    {
      id: "employee-manager",
      managerAccount: "manager",
      scope: { type: "employees", accounts: ["alice"] },
    },
    {
      id: "product-bob",
      managerAccount: "bob",
      scope: { type: "product", productId: 29 },
    },
  ].map((row) => ({ ...row, instanceId: "primary", enabled: true }));
  await f.admin(admin, "manager-scopes", { rules });
  f.setUnknown("wx-bob");
  f.setFailed("wx-manager");
  const payload = { requestId: changeRequest.requestId };
  const remediated = await f.admin(admin, "deadline-remediate", payload);
  expect(remediated).toMatchObject({
    notifications: expect.arrayContaining([
      expect.objectContaining({ managerAccount: "bob", state: "unknown" }),
      expect.objectContaining({
        managerAccount: "manager",
        state: "failed",
        matchedRuleIds: ["employee-manager", "product-manager"],
      }),
    ]),
  });
  f.setFailed();
  await f.admin(admin, "deadline-remediate", payload);
  await f.admin(admin, "deadline-remediate", payload);
  expect(f.sent.filter(({ to }) => to === "wx-bob")).toHaveLength(1);
  expect(f.sent.filter(({ to }) => to === "wx-manager")).toHaveLength(2);
  expect(f.fake.puts).toHaveLength(1);
});

it("错误执行列表与越权 Bug 详情 fail-closed 并给出结构化缺口", async () => {
  const f = await setup();
  await f.tick();
  f.setReplaceExecution();
  f.setMoveBug();
  f.bugs.set(101, f.makeBug(101, "alice"));
  const result = await f.tick();
  expect(result[0]?.gaps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reasonCode: "bug_product_mismatch" }),
    ]),
  );
  expect(f.sent.some(({ message }) => message.includes("#101"))).toBe(false);
  const admin = await f.login("admin");
  expect(await f.admin(admin, "state", undefined)).toMatchObject({
    gaps: expect.arrayContaining([
      expect.objectContaining({ reasonCode: "execution_mismatch" }),
    ]),
  });
});
