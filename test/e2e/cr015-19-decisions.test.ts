import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { taskNotifyPolicySchema } from "../../src/core/dto/task-notification.ts";
import { openNotificationAdminConfigStore } from "../../src/core/store/notification-admin-config-store.ts";
import type { NotificationPilotScope } from "../../src/core/store/notification-admin-config-store.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import {
  changeRequest,
  deadlineAction,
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

async function setup({
  quiet = false,
  taskMode = true,
  oldBug = false,
  managed = true,
  failDepartments = false,
  failUsers = false,
  denyAdminDirectory = false,
  startupPolicy = {},
  staticOnly = false,
  readOnly = false,
  adjustEnabled = true,
  verifiedWorkbenchUrl,
  bugProducts = [29],
}: {
  quiet?: boolean;
  taskMode?: boolean;
  oldBug?: boolean;
  managed?: boolean;
  failDepartments?: boolean;
  failUsers?: boolean;
  denyAdminDirectory?: boolean;
  startupPolicy?: z.input<typeof taskNotifyPolicySchema>;
  staticOnly?: boolean;
  readOnly?: boolean;
  adjustEnabled?: boolean;
  verifiedWorkbenchUrl?: string;
  bugProducts?: number[];
} = {}) {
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
  const wire = z.discriminatedUnion("msgtype", [
    z.object({
      touser: z.string(),
      msgtype: z.literal("markdown"),
      markdown: z.object({ content: z.string() }),
    }),
    z.object({
      touser: z.string(),
      msgtype: z.literal("textcard"),
      textcard: z.object({
        title: z.string(),
        description: z.string(),
        url: z.string(),
      }),
    }),
  ]);
  const calls: { path: string; method: string; account: string }[] = [];
  const unexpected: string[] = [];
  const logs: string[] = [];
  const sent: { to: string; message: string; url?: string }[] = [];
  let unknownAccount: string | undefined;
  let failingAccount: string | undefined;
  let replaceExecution = false;
  let moveBug = false;
  let missingDetail: number | undefined;
  let directoryPeople = people;
  let beforeWecomUserCheck:
    ((userId: string) => number | undefined) | undefined;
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
          case "/cgi-bin/user/get": {
            const userId = url.searchParams.get("userid") ?? "";
            return Response.json({
              errcode: 0,
              status: beforeWecomUserCheck?.(userId) ?? 1,
              userid: userId,
            });
          }
          case "/cgi-bin/message/send": {
            const payload = wire.parse(JSON.parse(String(init?.body)));
            const { touser } = payload;
            const message =
              payload.msgtype === "textcard"
                ? payload.textcard.title + "\n" + payload.textcard.description
                : payload.markdown.content;
            sent.push({
              to: touser,
              message,
              ...(payload.msgtype === "textcard" && {
                url: payload.textcard.url,
              }),
            });
            if (message.includes("任务改期") && touser === unknownAccount)
              return Response.json({ errcode: 0 });
            if (message.includes("任务改期") && touser === failingAccount)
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
        return failUsers || (denyAdminDirectory && account === "admin")
          ? Response.json({}, { status: 403 })
          : Response.json({
              users: directoryPeople,
              total: directoryPeople.length,
            });
      if (path === "/api.php/v1/departments")
        return failDepartments
          ? Response.json({}, { status: 403 })
          : Response.json([
              { id: 2, name: "离线部门", parent: 0 },
              { id: 3, name: "离线二部", parent: 0 },
            ]);
      if (path === "/api.php/v1/products")
        return Response.json({
          products: [
            { id: 29, name: "离线报表", status: "normal", deleted: false },
          ],
          total: 1,
        });
      if (path === "/api.php/v1/products/29")
        return Response.json({
          id: 29,
          moduleOptionMenu: [
            { id: 4, name: "列表" },
            { id: 9, name: "分析" },
          ],
        });
      if (path === "/api.php/v1/projects")
        return Response.json({
          projects: [{ id: 107, name: "报表项目", status: "doing" }],
          total: 1,
        });
      if (/^\/api\.php\/v1\/products\/\d+\/releases$/u.test(path))
        return Response.json({ releases: [], total: 0 });
      const bugList = /^\/api\.php\/v1\/products\/(\d+)\/bugs$/u.exec(path);
      if (bugList) {
        expect(url.searchParams.get("status")).toBe("all");
        const productBugs = [...bugs.values()].filter(
          ({ product }) => product === Number(bugList[1]),
        );
        return Response.json({
          bugs: productBugs,
          total: productBugs.length,
        });
      }
      const bugPath = /^\/api\.php\/v1\/bugs\/(\d+)$/u.exec(path);
      if (bugPath) {
        const id = Number(bugPath[1]);
        const bug = id === missingDetail ? undefined : bugs.get(id);
        return bug
          ? Response.json({ ...bug, product: moveBug ? 30 : bug.product })
          : new Response(null, { status: 404 });
      }
      if (path === "/api.php/v2/my/work") {
        // 禅道“我的任务/需求 · 指派给我”：按请求账号返回未关闭、未取消的任务。
        // 执行被替换的场景仍走逐执行扫描，这里返回无权限以触发回退。
        if (replaceExecution) return new Response(null, { status: 403 });
        if (url.searchParams.get("mode") === "story")
          return Response.json({
            stories: [],
            pager: { recTotal: 0 },
            todoCount: {},
          });
        const mine = [...fake.tasks.values()].filter(
          ({ assignedTo, status }) =>
            assignedTo === account &&
            status !== "closed" &&
            status !== "cancel",
        );
        return Response.json({
          tasks: mine,
          pager: { recTotal: mine.length },
          todoCount: {},
        });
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
        path === "/api.php/v2/task/view" ||
        path === "/api.php/v2/action/comment" ||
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
    readOnly,
    dataDir,
    instances: {
      primary: { name: "离线实例", baseUrl: base, teamConfigPath: team },
      disabled: {
        name: "未启用实例",
        baseUrl: base + "/disabled",
        teamConfigPath: team,
        enabled: false,
      },
    },
    notify: {
      enabled: true,
      adminAccounts: ["admin"],
      ...(!managed && {
        identities: [
          {
            instanceId: "primary",
            zentaoAccount: "alice",
            wecomUserId: "wx-alice",
            status: "approved",
          },
        ],
      }),
      wecomApp: { corpId: "offline", agentId: 17, verifiedWorkbenchUrl },
      ...(managed
        ? {
            collectorAuth: {
              provider: "env_secret",
              instances: {
                primary: { products: [29, 30], projects: [107, 108] },
              },
            },
          }
        : {}),
      taskDeadlineNotify: { mode: "send" },
      bugLifecycleNotify: { mode: "send", products: bugProducts },
      ...(quiet && { quietHours: ["20:00", "08:30"] }),
    },
    taskDeadlineAdjust: { enabled: adjustEnabled },
    taskNotifyPolicy: {
      enabled: taskMode,
      global: {},
      ...startupPolicy,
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
      logSink: (line) => {
        logs.push(line);
      },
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
    (staticOnly ? ["bob", "manager"] : ["alice", "bob", "manager"]).map(
      (account) => ({
        ...recipient(account),
        taskDeadlineAdjustAuthorized: account === "alice",
      }),
    ),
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
    logs,
    preview: (session: string) => runtime.getNotificationPreview(session),
    configurePilot(scope: NotificationPilotScope) {
      const settings = openNotificationAdminConfigStore({
        dataDir,
        clock,
        env,
      });
      try {
        settings.savePilotScope("primary", "admin", scope);
      } finally {
        settings.close();
      }
    },
    configurePolicy(input: z.input<typeof taskNotifyPolicySchema>) {
      const settings = openNotificationAdminConfigStore({
        dataDir,
        clock,
        env,
      });
      try {
        settings.saveTaskPolicy(
          "primary",
          "admin",
          taskNotifyPolicySchema.parse(input),
        );
      } finally {
        settings.close();
      }
    },
    setGrant(
      account: string,
      patch: Partial<ReturnType<typeof recipient>> & {
        taskDeadlineAdjustAuthorized?: boolean;
      },
    ) {
      grants.confirm("primary", "admin", [{ ...recipient(account), ...patch }]);
    },
    registerExternal(
      userId: string,
      displayName: string,
      feedbackAliases: string[],
    ) {
      grants.confirmWecomOnly("primary", "admin", [
        {
          wecomUserId: userId,
          displayName,
          feedbackAliases,
          bugNotifyAuthorized: true,
          bugMinimalDisclosureApproved: true,
          allowedProducts: [29],
        },
      ]);
    },
    onWecomUserCheck(callback: typeof beforeWecomUserCheck) {
      beforeWecomUserCheck = callback;
    },
    updateDirectory(rows: typeof people) {
      directoryPeople = rows;
    },
    failDepartmentReads() {
      failDepartments = true;
    },
    grantTask(account: string) {
      grants.confirm("primary", "admin", [
        { ...recipient(account), taskNotifyAuthorized: true },
      ]);
    },
    replaceStoredPolicy(input: z.input<typeof taskNotifyPolicySchema>) {
      const db = new DatabaseSync(join(dataDir, "notifications.db"));
      try {
        db.prepare(
          "UPDATE notification_task_policies SET payload = ? WHERE instance_id = ?",
        ).run(JSON.stringify(input), "primary");
      } finally {
        db.close();
      }
    },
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
    setMissingDetail: (id: number) => {
      missingDetail = id;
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
    getGrant: (account: string) => grants.get("primary", account),
    logout: (session: string) => runtime.logout(session),
  };
}

it.each([
  { readOnly: false, adjustEnabled: true, direct: true },
  { readOnly: true, adjustEnabled: true, direct: false },
  { readOnly: false, adjustEnabled: false, direct: false },
])(
  "CR-020 个人卡片与预览同入口，只对可改期任务直达（%j）",
  async ({ readOnly, adjustEnabled, direct }) => {
    const base = "https://workbench.invalid/team/";
    const previewUrl = base + "?view=notifications-preview";
    const f = await setup({
      readOnly,
      adjustEnabled,
      verifiedWorkbenchUrl: base,
    });
    await f.tick();
    expect(
      f.sent.find(({ message }) => message.includes("个人任务时效汇总")),
    ).toMatchObject({ to: "wx-alice", url: previewUrl });
    f.fake.tasks.set(
      33,
      Object.assign(deadlineTask(33), { assignedDate: "2026-12-03 10:01:00" }),
    );
    await f.tick();
    const target = direct ? base + "?view=task-deadline&taskId=33" : previewUrl;
    const risks = f.sent.filter(
      ({ message }) => message.includes("今日到期") && message.includes("#33"),
    );
    expect(risks).toEqual([
      expect.objectContaining({ to: "wx-alice", url: target }),
    ]);
    expect(risks[0]?.message.includes("调整计划")).toBe(direct);
    expect(f.sent.find(({ message }) => message.includes("新任务"))?.url).toBe(
      previewUrl,
    );
    const session = await f.login("alice");
    const preview = await f.preview(session);
    expect(
      preview.taskDeadline.items.find(({ id }) => id === 33)?.canAdjust,
    ).toBe(direct);
    expect(
      preview.taskDeadline.items.find(({ id }) => id === 33)?.previewMessage,
    ).toMatchObject({ url: target });
    f.setGrant("alice", {
      taskNotifyAuthorized: true,
      taskDeadlineAdjustAuthorized: false,
      allowedProducts: [29],
    });
    const revoked = await f.preview(session);
    expect(revoked.taskDeadline.items.some((task) => task.canAdjust)).toBe(
      false,
    );
    expect(
      revoked.taskDeadline.items.find(({ id }) => id === 33)?.previewMessage,
    ).toMatchObject({ url: previewUrl });
    const count = f.sent.length;
    f.restart();
    await f.tick();
    expect(f.sent).toHaveLength(count);
  },
);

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
  expect(f.outbox().pending).toBeGreaterThanOrEqual(2);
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

it("试点产品限制任务发现，静默结束时按最新试点账号复核 Bug 投递", async () => {
  const f = await setup({ quiet: true });
  const pilot = {
    enabled: true,
    accounts: ["alice", "bob"],
    products: [29],
    includeParentTasks: false,
  };
  f.configurePilot(pilot);
  await f.tick();
  f.bugs.set(101, f.makeBug(101, "alice,bob"));
  await f.tick();
  expect(f.outbox().pending).toBeGreaterThanOrEqual(2);
  f.configurePilot({ ...pilot, accounts: ["alice"] });
  f.advance(3 * 3600_000);
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("Bug 已受理")),
  ).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringContaining("#101"),
    }),
  ]);
  expect(
    f.sent.filter(({ message }) => message.includes("个人任务时效汇总")),
  ).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringContaining("#31"),
    }),
  ]);
  expect(f.sent.some(({ message }) => message.includes("#32"))).toBe(false);
  expect(f.outbox().cancelled).toBeGreaterThanOrEqual(1);
});

it("设计组试点只向试点账号与产品投递，重复轮次、重启和撤权不产生额外消息", async () => {
  const f = await setup();
  f.configurePolicy({
    enabled: true,
    global: {
      digestRunAt: "09:00",
      keyEvents: {
        firstOverdue: false,
        dueToday: false,
        taskAssigned: false,
      },
      ongoingOverdueMode: "digest_only",
      emptyDigestBehavior: "skip",
    },
  });
  const pilot = {
    enabled: true,
    accounts: ["alice"],
    products: [29],
    includeParentTasks: false,
  };
  f.configurePilot(pilot);
  f.setGrant("alice", { taskNotifyAuthorized: true, allowedProducts: [29] });
  f.setGrant("bob", { taskNotifyAuthorized: true, allowedProducts: [29] });
  // 试点账号在非试点产品、名单外账号在试点产品上的任务都不得进入消息。
  f.fake.tasks.set(34, { ...deadlineTask(34), assignedTo: "bob" });
  f.fake.tasks.set(35, {
    ...deadlineTask(35, 8),
    assignedTo: "alice",
  });
  await f.tick();
  expect(f.sent).toEqual([
    {
      to: "wx-alice",
      message: expect.stringContaining("个人任务时效汇总"),
    },
  ]);
  expect(f.sent[0]?.message).toContain("#31");
  expect(f.sent[0]?.message).not.toContain("#34");
  expect(f.sent[0]?.message).not.toContain("#35");
  expect(f.sent.some(({ to }) => to === "wx-bob")).toBe(false);

  f.bugs.set(101, f.makeBug(101, "alice,bob"));
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("Bug 已受理")),
  ).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringContaining("#101"),
    }),
  ]);
  expect(f.sent.some(({ to }) => to === "wx-bob")).toBe(false);

  const before = f.sent.length;
  await f.tick();
  expect(f.sent).toHaveLength(before);
  f.restart();
  await f.tick();
  expect(f.sent).toHaveLength(before);
  f.bugs.set(102, f.makeBug(102, "alice"));
  await f.tick();
  expect(f.sent).toHaveLength(before + 1);
  expect(f.sent.at(-1)).toMatchObject({
    to: "wx-alice",
    message: expect.stringContaining("#102"),
  });

  const admin = await f.login("admin");
  await f.admin(admin, "recipients/revoke", { account: "alice" });
  f.bugs.set(103, f.makeBug(103, "alice"));
  await f.tick();
  expect(f.sent).toHaveLength(before + 1);
  expect(f.sent.some(({ message }) => message.includes("#103"))).toBe(false);
});

it("设计组试点预览只读取并展示试点范围内的产品 Bug", async () => {
  const f = await setup({ taskMode: false, bugProducts: [29, 30] });
  f.configurePilot({
    enabled: true,
    accounts: ["alice"],
    products: [29],
    includeParentTasks: false,
  });
  f.setGrant("alice", {
    taskNotifyAuthorized: true,
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
    allowedProducts: [29, 30],
  });
  f.bugs.set(101, f.makeBug(101, "alice"));
  f.bugs.set(201, { ...f.makeBug(201, "alice"), product: 30 });
  const preview = await f.preview(await f.login("alice"));
  if (!("items" in preview.bugLifecycle))
    throw new Error("missing personal bug preview");
  expect(preview.bugLifecycle.items.map(({ bugId }) => bugId)).toEqual([101]);
  expect(
    f.calls.some(({ path }) => path === "/api.php/v1/products/30/bugs"),
  ).toBe(false);

  const adminPreview = await f.preview(await f.login("admin"));
  if (!("productsPreview" in adminPreview.bugLifecycle))
    throw new Error("missing admin bug preview");
  expect(
    adminPreview.bugLifecycle.productsPreview.map(({ productId }) => productId),
  ).toEqual([29]);
  expect(
    f.calls.some(({ path }) => path === "/api.php/v1/products/30/bugs"),
  ).toBe(false);
});

it("CR-020 移出试点的员工不再看到任务或 Bug 卡片，重新入选后仍按场景授权", async () => {
  const f = await setup();
  const pilot = {
    enabled: true,
    accounts: ["alice"],
    products: [29],
    includeParentTasks: false,
  };
  f.configurePilot(pilot);
  f.bugs.set(101, f.makeBug(101, "alice"));
  const session = await f.login("alice");
  expect((await f.preview(session)).taskDeadline.items.length).toBeGreaterThan(
    0,
  );
  f.configurePilot({ ...pilot, accounts: ["bob"] });
  const start = f.calls.length;
  const excluded = await f.preview(session);
  expect(excluded.taskDeadline.items).toEqual([]);
  expect(excluded.taskDeadline.digest).toBeUndefined();
  expect(excluded.taskDeadline.statusNote).toContain("不在本轮通知试点");
  expect(excluded.bugLifecycle).toMatchObject({
    items: [],
    statusNote: expect.stringContaining("不在本轮通知试点"),
  });
  expect(
    f.calls
      .slice(start)
      .filter(({ path }) => /\/(tasks|bugs)(\/|$)/u.test(path)),
  ).toEqual([]);
  f.configurePilot(pilot);
  f.setGrant("alice", {
    taskNotifyAuthorized: false,
    bugNotifyAuthorized: false,
  });
  const revoked = await f.preview(session);
  expect(revoked.taskDeadline.items).toEqual([]);
  expect(revoked.taskDeadline.statusNote).toContain("授权");
  expect(revoked.bugLifecycle).toMatchObject({
    items: [],
    statusNote: expect.stringContaining("授权"),
  });
  f.setGrant("alice", { taskNotifyAuthorized: true, allowedProducts: [29] });
  const restored = await f.preview(session);
  expect(restored.taskDeadline.items.map(({ id }) => id)).toEqual([31]);
  expect(restored.bugLifecycle).toMatchObject({
    items: [expect.objectContaining({ bugId: 101 })],
  });
});

it("设计组试点个人任务预览与派发同按接收授权的产品范围", async () => {
  const f = await setup();
  f.configurePilot({
    enabled: true,
    accounts: ["alice"],
    products: [29, 30],
    includeParentTasks: false,
  });
  f.setGrant("alice", { taskNotifyAuthorized: true, allowedProducts: [29] });
  f.fake.tasks.set(35, { ...deadlineTask(35, 8), assignedTo: "alice" });
  const preview = await f.preview(await f.login("alice"));
  expect(preview.taskDeadline.items.map(({ id }) => id)).toEqual([31]);
  await f.tick();
  expect(f.sent).toEqual([
    {
      to: "wx-alice",
      message: expect.stringContaining("个人任务时效汇总"),
    },
  ]);
  expect(f.sent[0]?.message).toContain("#31");
  expect(f.sent[0]?.message).not.toContain("#32");
  expect(f.sent[0]?.message).not.toContain("#35");
});

it("M1-B applies pilot membership, visibility and quota to WeCom-only delivery without resetting history", async () => {
  const f = await setup({ oldBug: true });
  const pilot = {
    enabled: true,
    accounts: [],
    products: [29],
    includeParentTasks: false,
    maxSendCount: 1,
  };
  f.configurePilot(pilot);
  await f.tick();
  f.registerExternal("wx-external", "外部反馈者", ["外部代号"]);
  f.bugs.set(90, { ...f.bugs.get(90)!, feedbackBy: "外部代号" });
  f.bugs.set(101, {
    ...f.makeBug(101, "外部代号"),
    title: "【外部代号】离线筛选异常",
  });
  await f.tick();
  expect(f.sent).toEqual([]);
  f.configurePilot({ ...pilot, accounts: ["wecom:wx-external"] });
  await f.tick();
  expect(f.sent).toEqual([
    {
      to: "wx-external",
      message: expect.stringContaining("#101 离线筛选异常"),
    },
  ]);
  expect(f.sent[0]?.message).not.toContain("外部代号");
  f.restart();
  f.bugs.set(102, f.makeBug(102, "外部代号"));
  await f.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.logs.join("\n")).toContain("pilot_send_quota_reached");
  f.configurePilot({
    ...pilot,
    accounts: ["wecom:wx-external"],
    maxSendCount: 3,
  });
  f.onWecomUserCheck((userId) => (userId === "wx-external" ? 4 : undefined));
  f.bugs.set(103, f.makeBug(103, "外部代号"));
  await f.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.logs.join("\n")).toContain("invalid_user");
  await expect(f.login("wecom:wx-external")).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
});

it("M1-B cancels only the affected reporter when a competing alias appears during WeCom preflight", async () => {
  const f = await setup({ taskMode: false });
  f.registerExternal("wx-external", "外部反馈者", ["外部代号"]);
  await f.tick();
  f.onWecomUserCheck((userId) => {
    if (userId === "wx-external")
      f.registerExternal("wx-rival", "另外成员", ["外部代号"]);
    return undefined;
  });
  f.bugs.set(101, f.makeBug(101, "外部代号,alice"));
  await f.tick();
  expect(f.sent.map(({ to }) => to)).toEqual(["wx-alice"]);
  expect(f.logs.join("\n")).toContain("bug_reporter_changed");
  const admin = await f.login("admin");
  expect(await f.admin(admin, "bugs", undefined)).toMatchObject({
    releaseDisabled: true,
    bugs: [
      expect.objectContaining({
        bugId: 101,
        feedbackByTokens: expect.arrayContaining([
          expect.objectContaining({
            rawToken: "外部代号",
            status: "ambiguous",
            candidates: ["wecom:wx-external", "wecom:wx-rival"],
          }),
          expect.objectContaining({
            resolvedAccount: "alice",
            deliveryState: "accepted",
          }),
        ]),
      }),
    ],
  });
});

it.each(["feedbackBy", "homonym", "title"] as const)(
  "rechecks a managed Bug when %s changes during WeCom preflight",
  async (change) => {
    const f = await setup({ taskMode: false });
    await f.tick();
    const bug = f.makeBug(101, people[0]!.realname);
    f.bugs.set(101, bug);
    f.onWecomUserCheck(() => {
      if (change === "feedbackBy") bug.feedbackBy = "";
      if (change === "homonym")
        f.updateDirectory([
          ...people,
          { ...people[0]!, id: 99, account: "homonym" },
        ]);
      if (change === "title") bug.title = "离线新标题";
      return undefined;
    });
    await f.tick();
    expect(f.sent).toEqual([]);
    if (change === "title") {
      f.advance(2 * clockStep);
      await f.tick();
      expect(f.sent).toMatchObject([
        { message: expect.stringContaining("离线新标题") },
      ]);
    }
  },
);

it("fails closed when the next native deadline scan loses its department directory", async () => {
  const f = await setup({ taskMode: false });
  const admin = await f.login("admin");
  await f.admin(admin, "manager-scopes", {
    rules: [
      {
        id: "department-manager",
        instanceId: "primary",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "team_or_department", deptIds: [2] },
      },
    ],
  });
  await f.tick();
  f.failDepartmentReads();
  const task = f.fake.tasks.get(31)!;
  task.actions.push(deadlineAction(501, "2026-12-01", task.deadline));
  await f.tick();
  expect(f.sent).toEqual([]);
  expect(Object.values(f.outbox()).every((count) => count === 0)).toBe(true);
});

it("rejects external grants and external manager accounts for unmanaged instances", async () => {
  const f = await setup({ managed: false });
  const admin = await f.login("admin");
  await expect(
    f.admin(admin, "recipients/wecom-only/confirm", {}),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "managed_collector_required" },
  });
  expect(await f.admin(admin, "state", undefined)).toMatchObject({
    capabilities: { managedAuthorization: false },
  });
  await expect(
    f.admin(admin, "manager-scopes", {
      rules: [
        {
          id: "external-manager",
          instanceId: "primary",
          managerAccount: "wecom:external",
          enabled: true,
          scope: { type: "product", productId: 29 },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

it("previews task-ID manager rules using all currently responsible members", async () => {
  const f = await setup({ taskMode: false });
  const admin = await f.login("admin");
  f.updateDirectory(
    people.map((person) =>
      person.account === "bob" ? { ...person, dept: 3 } : person,
    ),
  );
  const task = f.fake.tasks.get(31)!;
  task.mode = "multi";
  task.team = ["alice", "bob"].map((account) => ({ account, status: "doing" }));
  await f.admin(admin, "manager-scopes", {
    rules: [
      {
        id: "bob-manager",
        instanceId: "primary",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "employees", accounts: ["bob"] },
      },
      {
        id: "department-manager",
        instanceId: "primary",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "team_or_department", deptIds: [3] },
      },
    ],
  });
  expect(
    await f.admin(admin, "manager-scopes/preview", { taskId: 31 }),
  ).toMatchObject({
    managers: [
      {
        managerAccount: "manager",
        matchedRuleIds: ["bob-manager", "department-manager"],
      },
    ],
  });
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
  const remediated = await f.admin(admin, "deadline-remediate", {
    ...payload,
    recipientKey: "__unrouted__",
  });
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
  for (const revokeRuleId of ["product-manager", "employee-manager"])
    await f.admin(admin, "manager-scopes", { revokeRuleId });
  await expect(
    f.admin(admin, "deadline-remediate", {
      ...payload,
      recipientKey: "manager",
    }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "manager_route_inactive" },
  });
  await f.admin(admin, "manager-scopes", { rules });
  f.setFailed();
  await f.admin(admin, "deadline-remediate", {
    ...payload,
    recipientKey: "manager",
  });
  await f.admin(admin, "deadline-remediate", {
    ...payload,
    recipientKey: "bob",
  });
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
      expect.objectContaining({
        reasonCode: "bug_product_mismatch",
      }),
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

it("跟踪中的 Bug 详情不可读时记录清晰的中文缺口", async () => {
  const f = await setup({ taskMode: false });
  await f.tick();
  f.bugs.set(102, f.makeBug(102, "alice"));
  await f.tick();
  f.bugs.set(102, { ...f.makeBug(102, "alice,bob"), status: "resolved" });
  f.setMissingDetail(102);
  const result = await f.tick();
  expect(result[0]?.gaps).toContainEqual(
    expect.objectContaining({
      source: "bug:102",
      reasonCode: "not_found",
      reason: expect.stringContaining("读取 Bug 详情"),
    }),
  );
});

it("后台仅隔离冲突员工并记审计，员工预览与后台采用同一有效策略", async () => {
  const f = await setup();
  f.grantTask("bob");
  f.fake.tasks.set(33, { ...deadlineTask(33, 8), assignedTo: "bob" });
  f.configurePolicy({
    enabled: true,
    scopedOverrides: [
      {
        id: "project-107",
        instanceId: "primary",
        scope: { type: "project_or_execution", projectId: 107 },
        policy: { digestRunAt: "10:00" },
      },
    ],
  });
  await f.tick();
  const messages = f.sent.filter(({ message }) =>
    message.includes("个人任务时效汇总"),
  );
  expect(messages).toEqual([
    expect.objectContaining({
      to: "wx-bob",
      message: expect.stringContaining("#33"),
    }),
  ]);
  expect(f.logs.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      event: "notification_scan",
      scenario: "task_deadline",
      instanceId: "primary",
      completeness: "partial",
      gaps: [{ source: "轮次", reasonCode: "task_policy_conflict" }],
    }),
  );
  const employee = await f.login("alice");
  expect(await f.preview(employee)).toMatchObject({
    effectivePolicy: {
      conflicted: true,
      digestRunAt: null,
      conflictRuleIds: expect.arrayContaining(["global", "project-107"]),
    },
  });
  const admin = await f.login("admin");
  expect(
    await f.admin(admin, "policy", {
      policy: { enabled: true, global: { digestRunAt: "06:00" } },
    }),
  ).toMatchObject({
    saved: false,
    blocked: true,
    conflicts: expect.arrayContaining([
      expect.objectContaining({ field: "digestRunAt_quiet_hours" }),
    ]),
  });
  expect(await f.admin(admin, "state", undefined)).toMatchObject({
    policy: { scopedOverrides: [{ id: "project-107" }] },
  });
});

it("原生反馈人逐人显示授权和回执，员工只看本人确认的受理，撤销即时生效", async () => {
  const f = await setup({ taskMode: false });
  await f.tick();
  f.bugs.set(101, f.makeBug(101, "alice,bob"));
  f.bugs.set(102, {
    ...f.makeBug(102, ""),
    title: "【反馈人：alice】仅标题提示",
  });
  f.bugs.set(103, f.makeBug(103, "bob"));
  f.bugs.set(104, f.makeBug(104, "bob", taskNow - clockStep));
  const admin = await f.login("admin");
  await f.admin(admin, "recipients/revoke", { account: "bob" });
  await f.tick();
  expect(
    f.sent.map(({ to, message }) => [to, message.match(/#\d+/u)?.[0]]),
  ).toEqual([["wx-alice", "#101"]]);
  expect(await f.admin(admin, "bugs", undefined)).toMatchObject({
    releaseDisabled: true,
    bugs: expect.arrayContaining([
      expect.objectContaining({ bugId: 104, preLaunchExcluded: true }),
      expect.objectContaining({
        bugId: 101,
        feedbackByTokens: [
          expect.objectContaining({
            rawToken: "alice",
            deliveryState: "accepted",
          }),
          expect.objectContaining({
            rawToken: "bob",
            grantApproved: false,
            mappingStatus: "revoked",
          }),
        ],
      }),
      expect.objectContaining({
        bugId: 102,
        titleHint: expect.any(String),
        feedbackByTokens: [{ rawToken: "", status: "missing" }],
      }),
    ]),
  });
  const alice = await f.login("alice");
  const preview = await f.preview(alice);
  expect(preview.bugLifecycle).toMatchObject({
    items: [
      {
        bugId: 101,
        previewMessage: { content: expect.stringContaining("Bug 已受理") },
      },
    ],
  });
  expect(preview.bugLifecycle).not.toHaveProperty("productsPreview");
  expect(preview).not.toHaveProperty("collector");
  const bob = await f.login("bob");
  const bugReads = f.calls.filter(
    ({ path, account }) => account === "bob" && path.includes("/bugs"),
  ).length;
  expect(await f.preview(bob)).toMatchObject({
    effectivePolicy: { grantStatus: "revoked" },
    bugLifecycle: { items: [] },
  });
  expect(
    f.calls.filter(
      ({ path, account }) => account === "bob" && path.includes("/bugs"),
    ),
  ).toHaveLength(bugReads);
});

it("管理员目录源自真实读取，试脱敏只生成预览且不触发投递", async () => {
  const f = await setup();
  const admin = await f.login("admin");
  expect(await f.admin(admin, "catalog", undefined)).toMatchObject({
    users: expect.arrayContaining([
      expect.objectContaining({
        account: "alice",
        deptId: 2,
        deptName: "离线部门",
        enabled: true,
      }),
    ]),
    products: [{ id: 29, name: "离线报表", managed: true }],
    projects: [{ id: 107, name: "报表项目" }],
    modules: [
      { id: 4, productId: 29, name: "列表" },
      { id: 9, productId: 29, name: "分析" },
    ],
    executions: expect.arrayContaining([
      expect.objectContaining({ id: 7, projectId: 107 }),
    ]),
    sampleTasks: expect.arrayContaining([
      expect.objectContaining({ id: 31, project: 107, product: 29 }),
    ]),
    capabilities: {
      wecomDirectorySyncAvailable: true,
      bugReleaseNotifyEnabled: false,
      collectorCanRotate: false,
    },
  });
  const result = await f.admin(admin, "bugs/test-title", {
    title: "【反馈人：alice】患者姓名：离线患者",
    productId: 29,
    moduleId: 4,
  });
  expect(result).toMatchObject({
    redacted: true,
    titleHint: "alice",
    hintWarning: expect.stringContaining("原生反馈人字段"),
    previewMessage: {
      type: "markdown",
      content: expect.stringContaining("标题含敏感信息"),
    },
  });
  expect(JSON.stringify(result)).not.toContain("离线患者");
  expect(f.sent).toEqual([]);
});

it("个人任务临期按真实项目覆盖和工作日历计算", async () => {
  const f = await setup();
  f.configurePolicy({
    enabled: true,
    global: { dueSoonWorkdays: 0 },
    scopedOverrides: [
      {
        id: "project-107",
        instanceId: "primary",
        scope: { type: "project_or_execution", projectId: 107 },
        policy: { dueSoonWorkdays: 2 },
      },
    ],
  });
  for (const task of f.fake.tasks.values()) task.deadline = "2026-12-07";
  const employee = await f.login("alice");
  expect(await f.preview(employee)).toMatchObject({
    effectivePolicy: { conflicted: false, dueSoonWorkdays: null },
    taskDeadline: {
      items: [
        { id: 31, timeState: "due_soon" },
        { id: 32, timeState: "normal" },
      ],
      digest: { segments: { due_soon: [31], due_today: [], overdue: [] } },
    },
  });
});

it("continues sending for a member whose override fixes the legacy global quiet-hours conflict", async () => {
  const f = await setup();
  f.grantTask("bob");
  f.fake.tasks.set(33, { ...deadlineTask(33, 8), assignedTo: "bob" });
  const aliceOtherTask = f.fake.tasks.get(32);
  if (aliceOtherTask) aliceOtherTask.assignedTo = "bob";
  f.configurePolicy({
    enabled: true,
    global: { digestRunAt: "08:00", quietHours: ["07:00", "09:00"] },
    scopedOverrides: [
      {
        id: "project-107",
        instanceId: "primary",
        scope: { type: "project_or_execution", projectId: 107 },
        policy: { digestRunAt: "10:00" },
      },
    ],
  });
  await f.tick();
  expect(
    f.sent.filter(({ message }) => message.includes("个人任务时效汇总")),
  ).toEqual([
    expect.objectContaining({
      to: "wx-alice",
      message: expect.stringContaining("#31"),
    }),
  ]);
  expect(f.logs.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      event: "notification_scan",
      scenario: "task_deadline",
      completeness: "partial",
      gaps: [{ source: "轮次", reasonCode: "task_policy_conflict" }],
    }),
  );
});

it("uses the collector directory for admin grant management while retaining the admin actor", async () => {
  const f = await setup({ denyAdminDirectory: true });
  const admin = await f.login("admin");
  const result = await f.admin(admin, "recipients/confirm", {
    candidates: [
      { userId: "wx-alice", account: "alice", realname: people[0]?.realname },
      { userId: "wx-bob", account: "bob", realname: people[1]?.realname },
    ],
    confirmations: [
      recipient("alice"),
      { ...recipient("bob"), allowedProducts: [0] },
    ],
  });
  expect(result).toMatchObject({
    saved: true,
    summary: { total: 2, succeeded: 1, failed: 1, skipped: 0 },
    results: [
      { account: "alice", status: "succeeded" },
      { account: "bob", status: "failed", reasonCode: "invalid_grant_payload" },
    ],
  });
  expect(f.calls.filter(({ path }) => path === "/api.php/v2/users")).toEqual(
    expect.arrayContaining([expect.objectContaining({ account: "collector" })]),
  );
});

it("reports partial simulation when department-scoped rules cannot be evaluated", async () => {
  const f = await setup({ failDepartments: true });
  f.configurePolicy({
    enabled: true,
    scopedOverrides: [
      {
        id: "department-rule",
        instanceId: "primary",
        scope: { type: "team_or_department", deptIds: [2] },
        policy: { digestRunAt: "10:00" },
      },
    ],
  });
  const admin = await f.login("admin");
  expect(await f.admin(admin, "simulate", {})).toMatchObject({
    completeness: "partial",
    taskGaps: expect.arrayContaining([
      { source: "轮次", reasonCode: "read_unavailable" },
    ]),
  });
});

it("reports an unchecked bracketed Bug title when the directory cannot be read", async () => {
  const f = await setup({ failUsers: true });
  const admin = await f.login("admin");
  for (const title of ["[离线同事] 列表筛选", "【离线同事】列表筛选"]) {
    const result = await f.admin(admin, "bugs/test-title", { title });
    expect(result).toMatchObject({
      completeness: "partial",
      directoryAvailable: false,
      redacted: true,
      bracketedPrefixUnverified: true,
      sanitizedTitle: null,
      warning: expect.stringContaining("正式发送在目录完整前不会放行"),
    });
    expect(JSON.stringify(result)).not.toContain("离线同事");
  }
});

it.each([
  {
    allowedProducts: [],
    taskNotifyAuthorized: true,
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
  },
  {
    allowedProducts: [29],
    taskNotifyAuthorized: false,
    bugNotifyAuthorized: false,
    bugMinimalDisclosureApproved: false,
  },
  {
    allowedProducts: [29],
    taskNotifyAuthorized: false,
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: false,
  },
])(
  "enforces persisted task and Bug grants in legacy session mode %#",
  async (grant) => {
    const f = await setup({ managed: false, taskMode: false });
    f.setGrant("alice", grant);
    const session = await f.login("alice");
    expect(await f.preview(session)).toMatchObject({
      sessionBoundaryNote: expect.stringContaining("依赖有效工作台会话"),
    });
    await f.tick();
    f.bugs.set(101, f.makeBug(101, "alice"));
    f.advance(clockStep);
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(f.outbox().accepted).toBe(0);
  },
);

it("delivers granted product digest when unmanaged policy scan sees ungranted product tasks", async () => {
  const f = await setup({ managed: false, taskMode: true });
  f.setGrant("alice", {
    allowedProducts: [29],
    taskNotifyAuthorized: true,
  });
  await f.login("alice");
  await f.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({
    to: "wx-alice",
    message: expect.stringContaining("#31"),
  });
  expect(f.sent[0]!.message).not.toContain("#32");
  expect(f.outbox().accepted).toBe(1);
});

it.each(["unregistered", "disabled"])(
  "starts despite conflicting overrides for inactive instance %s",
  async (instanceId) => {
    const f = await setup({
      startupPolicy: {
        enabled: true,
        scopedOverrides: ["10:00", "11:00"].map((digestRunAt, index) => ({
          id: "old-" + index,
          instanceId,
          scope: { type: "product", productId: 29 },
          policy: { digestRunAt },
        })),
      },
    });
    expect(await f.login("alice")).toBeTruthy();
  },
);

it("accepts UUID rule identifiers, migrates stored global IDs and keeps the admin reservation", async () => {
  const rule = {
    id: "global",
    instanceId: "primary",
    scope: { type: "product" as const, productId: 29 },
    policy: { digestRunAt: "10:00" },
  };
  const f = await setup({
    startupPolicy: { enabled: true, scopedOverrides: [rule] },
  });
  const admin = await f.login("admin");
  expect(await f.admin(admin, "state", undefined)).toMatchObject({
    policy: { scopedOverrides: [{ id: "legacy-global" }] },
  });
  f.replaceStoredPolicy({
    scopedOverrides: [rule, { ...rule, id: "legacy-global" }],
  });
  expect(await f.admin(admin, "state", undefined)).toMatchObject({
    policy: {
      scopedOverrides: [{ id: "legacy-global-old" }, { id: "legacy-global" }],
    },
  });
  await expect(
    f.admin(admin, "policy", { policy: { scopedOverrides: [rule] } }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const id = "a4e731c2-a465-44b2-ab23-123456789abc";
  expect(
    await f.admin(admin, "manager-scopes", {
      rules: [
        {
          id,
          instanceId: "primary",
          managerAccount: "manager",
          scope: rule.scope,
          enabled: true,
        },
      ],
    }),
  ).toMatchObject({ saved: true });
  expect(
    await f.admin(admin, "policy", {
      policy: { scopedOverrides: [{ ...rule, id }] },
    }),
  ).toMatchObject({ saved: true });
});

it.each([false, true])(
  "legacy delivery requires a persisted grant when the instance has grants (static-only %s)",
  async (staticOnly) => {
    const f = await setup({ managed: false, taskMode: false, staticOnly });
    await f.login("alice");
    await f.tick();
    f.bugs.set(101, f.makeBug(101, "alice"));
    f.advance(clockStep);
    await f.tick();
    if (staticOnly) expect(f.sent).toEqual([]);
    else
      expect(f.sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            to: "wx-alice",
            message: expect.stringContaining("#31"),
          }),
          expect.objectContaining({
            to: "wx-alice",
            message: expect.stringContaining("#101"),
          }),
        ]),
      );
  },
);

it("M1 联合验证：只读与禁改期下原生改期、纯企微反馈与共享试点配额协同工作", async () => {
  const f = await setup({
    oldBug: true,
    taskMode: false,
    readOnly: true,
    adjustEnabled: false,
  });
  f.registerExternal("wx-ext", "外部反馈者", ["外部代号"]);
  f.configurePilot({
    enabled: true,
    accounts: ["manager", "wecom:wx-ext"],
    products: [29],
    includeParentTasks: false,
    maxSendCount: 2,
  });
  const admin = await f.login("admin");
  await f.admin(admin, "manager-scopes", {
    rules: [
      {
        id: "product-29-manager",
        instanceId: "primary",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "product", productId: 29 },
      },
    ],
  });
  f.logout(admin);
  const task31 = f.fake.tasks.get(31);
  if (!task31) throw new Error("missing fixture");
  task31.actions.push(deadlineAction(10, "2026-12-03", "2026-12-04", "pm"));
  task31.deadline = "2026-12-04";
  f.bugs.set(90, { ...f.bugs.get(90)!, feedbackBy: "外部代号" });

  await f.tick();
  expect(f.sent).toEqual([]);

  task31.actions.push(
    deadlineAction(11, "2026-12-04", "2026-12-05", "pm", "   "),
  );
  task31.deadline = "2026-12-05";
  await f.tick();
  expect(f.sent).toEqual([
    {
      to: "wx-manager",
      message: expect.stringMatching(/#31[\s\S]*未填写（禅道原生修改）/u),
    },
  ]);

  f.bugs.set(101, f.makeBug(101, "外部代号"));
  await f.tick();
  expect(f.sent).toEqual([
    {
      to: "wx-manager",
      message: expect.stringMatching(/#31[\s\S]*未填写（禅道原生修改）/u),
    },
    {
      to: "wx-ext",
      message: expect.stringMatching(/Bug 已受理[\s\S]*#101/u),
    },
  ]);

  task31.actions.push(
    deadlineAction(12, "2026-12-05", "2026-12-06", "pm", "再次延期"),
  );
  task31.deadline = "2026-12-06";
  f.bugs.set(102, f.makeBug(102, "外部代号"));
  await f.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.logs.join("\n")).toContain("pilot_send_quota_reached");

  await expect(f.login("wecom:wx-ext")).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
  expect(f.getGrant("wecom:wx-ext")).toMatchObject({
    principalType: "wecom_only",
    taskNotifyAuthorized: false,
    managerNotifyAuthorized: false,
    taskDeadlineAdjustAuthorized: false,
    bugNotifyAuthorized: true,
  });
  const alice = await f.login("alice");
  await expect(f.adjust(alice)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  f.logout(alice);
});
