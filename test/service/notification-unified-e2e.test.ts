import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import { password } from "../helpers/server-fixture.ts";
import {
  changeRequest,
  fakeDeadlineApi,
  taskDay,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const hour = 60 * 60_000;
const workbench = "https://workbench.invalid";
const scope = "instanceA:product:29";
const titleMarker = "患者姓名：SYNTHETIC_BUG_TITLE";
const stepsMarker = "SYNTHETIC_BUG_STEPS";
const privateMarker = "患者姓名：SYNTHETIC_PATIENT";
const bugListPath = "/api.php/v1/products/29/bugs";
const bugDetailPath = "/api.php/v1/bugs/101";
const releaseListPath = "/api.php/v1/products/29/releases";
const taskDetailPath = "/api.php/v1/tasks/31";
const identities = ["alice", "bob", "manager"].map((account) => ({
  instanceId: "instanceA",
  zentaoAccount: account,
  wecomUserId: `wx-${account}`,
  status: "approved" as const,
}));
const cleanups: (() => Promise<void>)[] = [];
const acceptedBug = (id: number) =>
  expect.stringContaining(`> 问题：#${id}（标题含敏感信息，请到工作台查看）`);
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.unstubAllGlobals();
  }
});

function release(id: number, status: string, build: number) {
  return {
    id,
    product: 29,
    name: `离线版本 ${id}`,
    date: "2026-12-01",
    releasedDate: "2026-12-02",
    status,
    deleted: false,
    builds: [{ id: build }],
  };
}

async function setup(
  options: {
    quiet?: boolean;
    bugMode?: "send" | "off";
    scannerAccounts?: string[];
    taskMode?: "send" | "off";
    adjustment?: boolean;
    managers?: "missing" | "unauthorized" | "unapproved";
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "bzt-unified-notifications-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const teamPath = join(dir, "team.json");
  const dataDir = join(dir, "runtime");
  await writeFile(
    teamPath,
    JSON.stringify({
      roles: { RD: ["alice", "bob"] },
      products: {
        "29": { name: "离线产品一", state: "runtime" },
        "30": { name: "离线产品二", state: "runtime" },
      },
      modules: {
        ...(!options.managers || options.managers === "unapproved"
          ? { "29:4": { name: "模块一", devLead: "manager" } }
          : {}),
        "30:4": { name: "模块二", devLead: "alice" },
      },
    }),
  );

  let now = taskNow;
  const clock = () => now;
  const taskApi = fakeDeadlineApi();
  const bug = {
    id: 101,
    product: 29,
    module: 4,
    openedDate: "2026-12-03T02:00:01Z",
    title: titleMarker,
    steps: stepsMarker,
    description: privateMarker,
    severity: 2,
    deleted: false,
    status: "active",
    resolution: "",
    feedbackBy: "alice",
    resolvedBuild: null as { id: string; title: string } | null,
  };
  let showBug = false;
  const extraBugs = new Map<number, typeof bug>();
  const detailOverrides = new Map<number, Partial<typeof bug>>();
  let bugListGate: Promise<void> | undefined;
  const releases = new Map<number, ReturnType<typeof release>>();
  const requests: { path: string; method: string; account: string | null }[] =
    [];
  const faults = new Map<string, number>();
  const unexpected: string[] = [];
  const logs: string[] = [];
  const sendBody = z.object({
    touser: z.string(),
    agentid: z.number(),
    msgtype: z.literal("markdown"),
    markdown: z.object({ content: z.string() }),
  });
  const sent: z.infer<typeof sendBody>[] = [];
  const sendReplies: Response[] = [];
  const visible = new Map<string, "hidden" | "inactive">();
  const wecomReads = { token: 0, people: [] as string[] };
  const people = identities.map(({ zentaoAccount: account }, i) => ({
    id: i + 1,
    account,
    realname: `离线成员${i}`,
    dept: 0,
    role: "dev",
    deleted: false,
  }));

  const upstream = createServer(async (req, res) => {
    // Each test owns a short-lived listener. Keep its sockets out of the shared fetch pool.
    res.setHeader("Connection", "close");
    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://localhost");
      const { pathname: path } = url;
      const account =
        typeof req.headers.token === "string"
          ? req.headers.token.replace(/^mock-/u, "")
          : null;
      requests.push({ path, method, account });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      let reply: Response;
      const fault = faults.get(`${account}:${path}`) ?? faults.get(path);
      if (fault)
        reply = Response.json({ message: privateMarker }, { status: fault });
      else if (path === "/index.php" && method === "GET")
        reply = Response.json({ version: "22.6", URAndSR: true });
      else if (path === "/api.php/v1/tokens" && method === "POST") {
        const login = z.object({ account: z.string() }).parse(JSON.parse(body));
        reply = Response.json(
          { token: `mock-${login.account}` },
          { status: 201 },
        );
      } else if (!people.some((p) => p.account === account)) {
        unexpected.push("missing fixture identity");
        reply = new Response(null, { status: 401 });
      } else if (path === "/api.php/v1/user" && method === "GET")
        reply = Response.json({
          profile: people.find((p) => p.account === account),
        });
      else if (path === "/api.php/v2/users" && method === "GET")
        reply = Response.json({ users: people, total: people.length });
      else if (path === "/api.php/v1/departments" && method === "GET")
        reply = Response.json([]);
      else if (path === bugListPath && method === "GET") {
        expect(url.searchParams.get("status")).toBe("all");
        await bugListGate;
        const bugs = [...(showBug ? [bug] : []), ...extraBugs.values()];
        reply = Response.json({ bugs, total: bugs.length });
      } else if (
        /^\/api\.php\/v1\/bugs\/\d+$/u.test(path) &&
        method === "GET"
      ) {
        const id = Number(path.split("/").at(-1));
        const record = id === bug.id ? bug : extraBugs.get(id);
        reply = record
          ? Response.json({ ...record, ...detailOverrides.get(id) })
          : new Response(null, { status: 404 });
      } else if (path === releaseListPath && method === "GET")
        reply = Response.json({
          releases: [...releases.values()],
          total: releases.size,
        });
      else if (path.startsWith("/api.php/v1/releases/") && method === "GET") {
        const record = releases.get(Number(path.split("/").at(-1)));
        reply = record
          ? Response.json(record)
          : new Response(null, { status: 404 });
      } else if (
        (method === "GET" &&
          (path === "/api.php/v2/executions" ||
            path === "/api.php/v2/task/view" ||
            /^\/api\.php\/v1\/(?:executions\/\d+\/tasks|tasks\/\d+)$/u.test(
              path,
            ))) ||
        (method === "PUT" && /^\/api\.php\/v1\/tasks\/\d+$/u.test(path)) ||
        (method === "POST" && path === "/api.php/v2/action/comment")
      )
        reply = await taskApi.handler(url, { method, body: body || undefined });
      else {
        unexpected.push(`${method} ${path}`);
        reply = new Response(null, { status: 404 });
      }
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(await reply.text());
    } catch {
      unexpected.push("fake ZenTao handler failed");
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
        upstream.closeAllConnections();
      }),
  );
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("missing fake server port");
  const zentao = `http://127.0.0.1:${address.port}`;
  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === zentao)
        return realFetch(input, { ...init, redirect: "error" });
      if (url.origin === "https://qyapi.weixin.qq.com") {
        switch (url.pathname) {
          case "/cgi-bin/gettoken":
            wecomReads.token++;
            return Response.json({
              errcode: 0,
              access_token: "mock-fixture-receipt",
              expires_in: 7200,
            });
          case "/cgi-bin/agent/get":
            return Response.json({ errcode: 0, agentid: 17, close: 0 });
          case "/cgi-bin/user/get": {
            const userid = url.searchParams.get("userid") ?? "";
            wecomReads.people.push(userid);
            if (visible.get(userid) === "hidden")
              return Response.json({ errcode: 60011 });
            return Response.json({
              errcode: 0,
              userid,
              status: visible.get(userid) === "inactive" ? 2 : 1,
            });
          }
          case "/cgi-bin/message/send":
            sent.push(sendBody.parse(JSON.parse(String(init?.body))));
            return (
              sendReplies.shift() ??
              Response.json({ errcode: 0, msgid: `receipt-${sent.length}` })
            );
        }
      }
      unexpected.push("unexpected outbound request");
      throw new Error("离线测试禁止其他网络请求");
    },
  );

  const config = serverConfigSchema.parse({
    externalOrigin: workbench,
    dataDir,
    readOnly: false,
    notify: {
      enabled: true,
      wecomApp: { corpId: "offline-corp", agentId: 17 },
      identities: identities.map((identity) => ({
        ...identity,
        status:
          options.managers === "unapproved" &&
          identity.zentaoAccount === "manager"
            ? "pending"
            : identity.status,
      })),
      quietHours: options.quiet ? ["09:00", "11:00"] : undefined,
      taskDeadlineNotify: { mode: options.taskMode ?? "send" },
      bugLifecycleNotify:
        options.bugMode === "off"
          ? { mode: "off" }
          : {
              mode: "send",
              products: [29],
              scannerAccounts: options.scannerAccounts,
            },
    },
    taskDeadlineAdjust: {
      enabled: options.adjustment ?? options.taskMode !== "off",
      allowedAccounts: ["alice", "bob"],
      managerScopes: [
        {
          id: "product-30",
          instanceId: "instanceA",
          managerAccount: "alice",
          enabled: true,
          scope: { type: "product", productId: 30 },
        },
        ...(options.managers === "missing"
          ? []
          : [
              {
                id: "product-29",
                instanceId: "instanceA",
                managerAccount: "manager",
                enabled: true,
                scope: { type: "product", productId: 29 },
              },
            ]),
      ],
      authorizedManagers: [
        ...(options.managers === "unauthorized"
          ? []
          : [
              {
                instanceId: "instanceA",
                managerAccount: "manager",
                products: [29],
              },
            ]),
        { instanceId: "instanceA", managerAccount: "alice", products: [30] },
      ],
    },
    instances: {
      instanceA: {
        name: "离线上游",
        baseUrl: zentao,
        teamConfigPath: teamPath,
      },
    },
  });
  function createRuntime(bugMode?: "send" | "dry-run" | "off") {
    return createServerRuntime({
      clock,
      config:
        bugMode === undefined
          ? config
          : {
              ...config,
              notify: {
                ...config.notify,
                bugLifecycleNotify:
                  bugMode === "off"
                    ? { mode: "off" }
                    : { mode: bugMode, products: [29] },
              },
            },
      logSink: (line) => logs.push(line),
      env: {
        BZT_WECOM_APP_SECRET: "offline-fixture-key",
        BZT_WECOM_WEBHOOK: "https://robot.invalid/fallback",
      },
      deadlineCapabilityGuard: () => {},
    });
  }
  let runtime = createRuntime();
  cleanups.push(async () => {
    runtime.close();
    expect(unexpected).toEqual([]);
    const surfaced = JSON.stringify({ sent, logs });
    for (const marker of [titleMarker, stepsMarker, "SYNTHETIC_PATIENT"])
      expect(surfaced).not.toContain(marker);
    for (const file of ["notifications.db", "bug-lifecycle.db"]) {
      const bytes = await readFile(join(dataDir, file), "utf8").catch(() => "");
      expect(bytes).not.toMatch(/SYNTHETIC_(?:BUG|PATIENT)/u);
    }
  });

  const readOutbox = () => {
    const db = new DatabaseSync(join(dataDir, "notifications.db"), {
      readOnly: true,
    });
    try {
      return db
        .prepare(
          "SELECT id, scenario, object_id AS objectId, event_version AS eventVersion, state, reason_code AS reasonCode, attempt_count AS attemptCount FROM notification_outbox ORDER BY id",
        )
        .all();
    } finally {
      db.close();
    }
  };
  const login = async (account = "alice") =>
    (await runtime.login({ instanceId: "instanceA", account, password }))
      .sessionId;
  const tick = async () => {
    await runtime.runTaskDeadlineScheduler();
    return runtime.runBugLifecycleScheduler();
  };
  return {
    bug,
    extraBugs,
    detailOverrides,
    logs,
    releases,
    requests,
    taskApi,
    faults,
    sendReplies,
    sent,
    visible,
    wecomReads,
    dataDir,
    clock,
    readOutbox,
    login,
    tick,
    holdBugList: (until: Promise<void>) => {
      bugListGate = until;
    },
    showBug: () => {
      if (!showBug) bug.openedDate = new Date(now + 1000).toISOString();
      showBug = true;
    },
    hideBug: () => {
      showBug = false;
    },
    fixBug: () => {
      bug.status = "resolved";
      bug.resolution = "fixed";
      bug.resolvedBuild = { id: "501", title: "离线构建" };
    },
    advance: (ms: number) => {
      now += ms;
    },
    get runtime() {
      return runtime;
    },
    restart: (bugMode?: "send" | "dry-run" | "off") => {
      runtime.close();
      runtime = createRuntime(bugMode);
    },
    contents: () => sent.map(({ markdown }) => markdown.content),
  };
}

it("01 同一员工收到两个产品、两个执行的个人任务提醒", async () => {
  const f = await setup();
  await f.login();
  await f.tick();
  expect(f.sent.map(({ touser }) => touser)).toEqual(["wx-alice", "wx-alice"]);
  expect(f.contents()).toEqual([
    expect.stringContaining("#31"),
    expect.stringContaining("#32"),
  ]);
  expect(f.taskApi.paths).toEqual(
    expect.arrayContaining([
      "/api.php/v1/executions/7/tasks",
      "/api.php/v1/executions/8/tasks",
    ]),
  );
});

it("02 员工在同一企微应用接收提醒、Bug 受理、主管改期通知", async () => {
  const f = await setup();
  const owner = f.taskApi.tasks.get(32);
  if (!owner) throw new Error("missing task");
  owner.assignedTo = "bob";
  await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  f.fixBug();
  f.releases.set(91, release(91, "normal", 501));
  await f.tick();
  const bob = await f.login("bob");
  await f.runtime.submitDeadlineAdjust(bob, { ...changeRequest, taskId: 32 });
  expect(f.contents()).toEqual([
    expect.stringContaining("#31"),
    acceptedBug(101),
    expect.stringContaining("**【任务改期】截止日期已调整**"),
  ]);
  expect(f.contents()[1]).toContain(
    "**【Bug 已受理】离线产品一**\n> 问题：#101（标题含敏感信息，请到工作台查看）\n> 模块：模块一",
  );
  expect(f.sent.map(({ touser, agentid }) => [touser, agentid])).toEqual(
    Array(3).fill(["wx-alice", 17]),
  );
  expect(f.wecomReads.token).toBe(1);
});

it("03 重复扫描相同状态不会重复投递", async () => {
  const f = await setup();
  await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  const before = f.readOutbox();
  await f.tick();
  await f.tick();
  expect(f.readOutbox()).toEqual(before);
  expect(f.sent).toHaveLength(3);
});

it("04 仅写截止日期并回读，保留审计、撤销旧提醒并同日重算", async () => {
  const f = await setup({ quiet: true });
  const session = await f.login();
  expect((await f.runtime.readIdentity(session)).readOnly).toBe(false);
  await f.tick();
  expect(f.readOutbox()).toContainEqual(
    expect.objectContaining({ objectId: 31, state: "pending" }),
  );
  const updated = { ...changeRequest, newDeadline: "2026-12-04" };
  const result = await f.runtime.submitDeadlineAdjust(session, updated);
  expect(result).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
  });
  expect(f.taskApi.puts).toEqual(['{"deadline":"2026-12-04"}']);
  const detailMethods = f.requests
    .filter(({ path }) => path === taskDetailPath)
    .map(({ method }) => method);
  const putIndex = detailMethods.indexOf("PUT");
  expect(putIndex).toBeGreaterThan(0);
  expect(detailMethods.slice(putIndex + 1)).toEqual([
    "GET",
    "GET",
    "GET",
    "GET",
  ]);
  expect(f.taskApi.comments).toEqual([
    JSON.stringify({ comment: updated.reason }),
  ]);
  const config = { dataDir: f.dataDir, clock: f.clock };
  const store = openNotificationStore(config);
  try {
    expect(
      store.findDeadlineChangeByRequestId(updated.requestId),
    ).toMatchObject({
      oldDeadline: taskDay,
      newDeadline: updated.newDeadline,
      operatorAccount: "alice",
      managerAccount: "manager",
      writeState: "confirmed",
      commentState: "confirmed",
      commentActionId: 901,
      notifyState: "accepted",
    });
  } finally {
    store.close();
  }
  await f.tick();
  expect(f.readOutbox()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        objectId: 31,
        eventVersion: taskDay,
        state: "cancelled",
        reasonCode: "task_deadline_changed",
      }),
      expect.objectContaining({
        objectId: 31,
        eventVersion: updated.newDeadline,
        scenario: "task_due_soon",
        state: "pending",
      }),
    ]),
  );
  expect(f.sent.map(({ touser }) => touser)).toEqual(["wx-manager"]);
});

it.each([
  ["missing", "unrouted"],
  ["unauthorized", "unauthorized"],
  ["unapproved", "mapping_missing"],
] as const)(
  "05 主管配置异常 %s 时仍确认改期并记录缺口",
  async (managers, state) => {
    const f = await setup({ managers });
    const session = await f.login();
    await expect(
      f.runtime.submitDeadlineAdjust(session, changeRequest),
    ).resolves.toMatchObject({
      writeState: "confirmed",
      notifications: expect.arrayContaining([
        expect.objectContaining({ state }),
      ]),
    });
    expect(f.taskApi.puts).toHaveLength(1);
    expect(f.sent).toEqual([]);
  },
);

it.each(["hidden", "inactive"] as const)(
  "06 企微成员 %s 时不发送应用消息或群消息",
  async (visibility) => {
    const f = await setup();
    await f.login();
    f.visible.set("wx-alice", visibility);
    await f.tick();
    f.showBug();
    await f.tick();
    expect(f.wecomReads.people).toContain("wx-alice");
    expect(f.sent).toEqual([]);
    expect(f.readOutbox()).toHaveLength(3);
    expect(
      f
        .readOutbox()
        .every(
          ({ state, reasonCode }) =>
            state === "failed" &&
            reasonCode ===
              (visibility === "hidden" ? "not_visible" : "invalid_user"),
        ),
    ).toBe(true);
  },
);

it("07 禅道拒绝读取时暂停相应范围，恢复后才投递", async () => {
  const f = await setup();
  await f.login();
  f.faults.set(bugListPath, 403);
  f.faults.set("/api.php/v2/executions", 403);
  const paused = await f.tick();
  expect(paused).toMatchObject([
    {
      completeness: "partial",
      baselineEstablished: false,
      gaps: [{ source: "product:29" }],
    },
  ]);
  expect(JSON.stringify(paused)).not.toContain("SYNTHETIC_PATIENT");
  expect(f.sent).toEqual([]);
  f.faults.clear();
  f.advance(15 * 60_000 + 1);
  expect(await f.tick()).toMatchObject([
    { completeness: "complete", baselineEstablished: true },
  ]);
  expect(f.sent).toHaveLength(2);
});

it("08 已完成或关闭的任务在派发前撤销待发送提醒", async () => {
  const f = await setup({ quiet: true });
  await f.login();
  await f.tick();
  for (const task of f.taskApi.tasks.values())
    task.status = task.id === 31 ? "done" : "closed";
  f.advance(hour);
  await f.tick();
  expect(f.sent).toEqual([]);
  expect(f.readOutbox().map(({ state }) => state)).toEqual([
    "cancelled",
    "cancelled",
  ]);
  expect(f.taskApi.paths).toContain(taskDetailPath);
});

it("09 Bug 已修复但没有正式关联发布，仅发送受理通知", async () => {
  const f = await setup({ taskMode: "off", adjustment: false });
  await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  f.fixBug();
  await f.tick();
  expect(f.requests.some(({ path }) => path === releaseListPath)).toBe(false);
  expect(f.contents()).toEqual([acceptedBug(101)]);
});

it("10 正式发布未含修复构建，含构建的非正式发布也不触发", async () => {
  const f = await setup({ taskMode: "off" });
  await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  f.fixBug();
  f.releases.set(91, release(91, "normal", 502));
  for (const [i, status] of ["wait", "fail", "terminate"].entries())
    f.releases.set(92 + i, release(92 + i, status, 501));
  f.releases.set(95, {
    ...release(95, "normal", 501),
    releasedDate: "2026-12-04",
  });
  await f.tick();
  expect(f.contents()).toEqual([acceptedBug(101)]);
  expect(
    f.requests.some(({ path }) => path.startsWith("/api.php/v1/releases/")),
  ).toBe(false);
});

it("11 已跟踪的 Bug 离开列表后继续读详情，D1 未确定时只发送受理", async () => {
  const f = await setup({ taskMode: "off" });
  await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  f.fixBug();
  f.bug.status = "closed";
  f.hideBug();
  const offset = f.requests.length;
  await f.tick();
  expect(f.requests.slice(offset)).toContainEqual(
    expect.objectContaining({ path: bugDetailPath, method: "GET" }),
  );
  f.releases.set(91, release(91, "normal", 501));
  await f.tick();
  await f.tick();
  expect(f.contents()).toEqual([acceptedBug(101)]);
  expect(f.requests).not.toContainEqual(
    expect.objectContaining({ path: "/api.php/v1/releases/91" }),
  );
});

it.each(["missing_msgid", "timeout"])(
  "12 发出后 %s 标记 unknown，后续轮询不重试",
  async (reasonCode) => {
    const f = await setup({ taskMode: "off" });
    await f.login();
    await f.tick();
    f.sendReplies.push(
      Response.json(
        { errcode: 0 },
        { status: reasonCode === "timeout" ? 408 : 200 },
      ),
    );
    f.showBug();
    await f.tick();
    f.advance(hour);
    await f.tick();
    expect(f.sent).toHaveLength(1);
    expect(f.readOutbox()).toMatchObject([
      {
        scenario: "bug_accepted",
        state: "unknown",
        reasonCode,
        attemptCount: 1,
      },
    ]);
  },
);

it("13 重启恢复未知回执，保留待发送、去重、改期和 Bug 基线", async () => {
  const f = await setup({ quiet: true });
  const session = await f.login();
  await f.tick();
  f.showBug();
  await f.tick();
  await f.runtime.submitDeadlineAdjust(session, changeRequest);
  const records = f.readOutbox();
  const manager = records.find(
    ({ scenario }) => scenario === "task_deadline_changed",
  );
  expect(manager).toMatchObject({ state: "accepted" });
  const db = new DatabaseSync(join(f.dataDir, "notifications.db"));
  try {
    db.prepare(
      "UPDATE notification_outbox SET state = 'sending' WHERE id = ?",
    ).run(Number(manager?.id));
  } finally {
    db.close();
  }
  f.restart();
  await f.login();
  const store = openBugLifecycleStore({ dataDir: f.dataDir, clock: f.clock });
  try {
    expect(store.hasBaseline(scope)).toBe(true);
    expect(store.list(scope)).toMatchObject([
      { bugId: 101, acceptedNotified: true },
    ]);
  } finally {
    store.close();
  }
  expect(f.readOutbox()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        scenario: "task_deadline_changed",
        state: "unknown",
      }),
      expect.objectContaining({ scenario: "bug_accepted", state: "pending" }),
    ]),
  );
  f.advance(hour);
  await f.tick();
  await f.tick();
  const ledger = openNotificationStore({ dataDir: f.dataDir, clock: f.clock });
  try {
    expect(
      ledger.findDeadlineChangeByRequestId(changeRequest.requestId),
    ).toMatchObject({ writeState: "confirmed", notifyState: "unknown" });
  } finally {
    ledger.close();
  }
  expect(f.contents().filter((line) => line.includes("已调整"))).toHaveLength(
    1,
  );
  expect(f.contents().filter((line) => line.includes("已受理"))).toHaveLength(
    1,
  );
});

it("14 Bug 静默时段入账，恢复时使用收件人权限重新读取后发送", async () => {
  const f = await setup({ quiet: true, taskMode: "off" });
  const alice = await f.login();
  f.advance(1000);
  await f.login("bob");
  await f.tick();
  f.showBug();
  await f.tick();
  expect(f.readOutbox()).toMatchObject([
    { state: "pending", reasonCode: "quiet_hours" },
  ]);
  expect(f.sent).toEqual([]);
  const offset = f.requests.length;
  f.runtime.logout(alice);
  f.advance(hour);
  await f.tick();
  expect(f.sent).toEqual([]);
  await f.login();
  f.advance(60_000);
  await f.tick();
  expect(f.requests.slice(offset)).toContainEqual({
    path: bugDetailPath,
    method: "GET",
    account: "alice",
  });
  expect(f.contents()).toEqual([acceptedBug(101)]);
});

it.each([
  ["M27 已删除", { deleted: true }, "bug_deleted"],
  ["M28 已换反馈人", { feedbackBy: "bob" }, "bug_reporter_changed"],
  ["M28 无匹配反馈人", { feedbackBy: "unmatched" }, "bug_reporter_changed"],
  ["M29 产品越界", { product: 30 }, "bug_product_mismatch"],
] as const)(
  "%s 时派发复核取消既有待发送通知",
  async (_case, change, reasonCode) => {
    const f = await setup({ quiet: true, taskMode: "off", adjustment: false });
    await f.login();
    await f.tick();
    f.showBug();
    await f.tick();
    expect(f.readOutbox()).toMatchObject([
      { scenario: "bug_accepted", state: "pending" },
    ]);
    f.detailOverrides.set(f.bug.id, change);
    f.advance(hour);
    await f.tick();
    expect(f.sent).toEqual([]);
    expect(f.readOutbox()).toMatchObject([{ state: "cancelled", reasonCode }]);
  },
);

it("M30 / P1-1 404 隔离故障 Bug，partial 轮次仍通知同产品健康 Bug 和到期队列", async () => {
  const f = await setup({ quiet: true, taskMode: "off", adjustment: false });
  await f.login();
  await f.tick();
  f.showBug();
  f.extraBugs.set(303, { ...f.bug, id: 303 });
  await f.tick();
  expect(f.readOutbox()).toMatchObject([
    { objectId: 101, state: "pending" },
    { objectId: 303, state: "pending" },
  ]);
  f.hideBug();
  f.faults.set(bugDetailPath, 404);
  f.extraBugs.set(404, { ...f.bug, id: 404 });
  f.advance(hour);
  expect(await f.tick()).toMatchObject([
    {
      completeness: "partial",
      acceptedNotified: 1,
      gaps: [{ source: "bug:101", reasonCode: "not_found" }],
    },
  ]);
  expect(f.contents().sort()).toEqual([acceptedBug(303), acceptedBug(404)]);
  expect(f.readOutbox()).toMatchObject([
    { objectId: 101, state: "cancelled", reasonCode: "bug_not_found" },
    { objectId: 303, state: "accepted" },
    { objectId: 404, state: "accepted" },
  ]);
  expect(
    f.logs
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === "notification_scan"),
  ).toEqual([
    expect.objectContaining({
      instanceId: "instanceA",
      scenario: "bug_lifecycle",
      completeness: "partial",
      gaps: [{ source: "bug:101", reasonCode: "not_found" }],
    }),
  ]);
  const store = openBugLifecycleStore({ dataDir: f.dataDir, clock: f.clock });
  try {
    expect(store.get(scope, 101)).toMatchObject({
      terminalClosed: true,
      terminalReason: "bug_not_found",
      detailFailCount: 1,
    });
  } finally {
    store.close();
  }
  const offset = f.requests.length;
  expect(await f.tick()).toMatchObject([{ completeness: "complete" }]);
  expect(
    f.requests.slice(offset).some(({ path }) => path === bugDetailPath),
  ).toBe(false);
});

it.each(["dry-run", "off"] as const)(
  "P2-11 send → %s → send 永久取消旧模式的待发送通知",
  async (otherMode) => {
    const f = await setup({ quiet: true, taskMode: "off", adjustment: false });
    await f.login();
    await f.tick();
    f.showBug();
    await f.tick();
    f.fixBug();
    f.releases.set(91, release(91, "normal", 501));
    await f.tick();
    expect(f.readOutbox()).toMatchObject([
      { scenario: "bug_accepted", state: "pending" },
    ]);
    f.restart(otherMode);
    expect(
      f.readOutbox().map(({ state, reasonCode }) => [state, reasonCode]),
    ).toEqual([["cancelled", "notification_mode_changed"]]);
    f.restart("send");
    await f.login();
    f.advance(hour);
    await f.tick();
    expect(f.readOutbox().map(({ state }) => state)).toEqual(["cancelled"]);
    expect(f.sent).toEqual([]);
  },
);

it.each([
  [429, "pending"],
  [400, "failed"],
] as const)(
  "15 企微拒绝 %s 独立记录，禅道调期维持 confirmed",
  async (status, notifyState) => {
    const f = await setup();
    const session = await f.login();
    f.sendReplies.push(Response.json({ message: privateMarker }, { status }));
    const result = await f.runtime.submitDeadlineAdjust(session, changeRequest);
    expect(result).toMatchObject({ writeState: "confirmed", notifyState });
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC_PATIENT");
    expect(f.taskApi.puts).toEqual(['{"deadline":"2026-12-08"}']);
    expect(f.taskApi.tasks.get(31)?.deadline).toBe(changeRequest.newDeadline);
    f.advance(60_000);
    await f.tick();
    expect(f.sent.filter(({ touser }) => touser === "wx-manager")).toHaveLength(
      status === 429 ? 2 : 1,
    );
    expect(f.taskApi.puts).toHaveLength(1);
  },
);

it("默认关闭 Bug 通知时不读取 Bug 或创建生命周期库", async () => {
  const f = await setup({ bugMode: "off", taskMode: "off", adjustment: false });
  await f.login();
  expect(await f.tick()).toEqual([]);
  expect(f.requests.some(({ path }) => path === bugListPath)).toBe(false);
  await expect(
    readFile(join(f.dataDir, "bug-lifecycle.db")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("B1 白名单扫描会话未登录时不读 Bug、不建立基线，授权会话出现后才扫描", async () => {
  const f = await setup({ taskMode: "off", scannerAccounts: ["alice"] });
  await f.login("bob");
  f.showBug();
  expect(await f.tick()).toMatchObject([
    {
      completeness: "partial",
      baselineEstablished: false,
      gaps: [{ source: "bugs", reasonCode: "scanner_session_unavailable" }],
    },
  ]);
  expect(f.requests.some(({ path }) => path === bugListPath)).toBe(false);
  await expect(
    readFile(join(f.dataDir, "bug-lifecycle.db")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    f.logs.some((line) =>
      line.includes('"reasonCode":"scanner_session_unavailable"'),
    ),
  ).toBe(true);
  await f.login();
  f.advance(1000);
  await f.login("bob");
  expect(await f.tick()).toMatchObject([
    { completeness: "complete", baselineEstablished: true },
  ]);
  expect(
    f.requests
      .filter(({ path }) => path === bugListPath)
      .map(({ account }) => account),
  ).toEqual(["alice"]);
  expect(f.sent).toEqual([]);
});

it("反馈人字段含任意正文时不写入账本或 Bug 跟踪库", async () => {
  const f = await setup({ taskMode: "off", adjustment: false });
  await f.login();
  await f.tick();
  f.bug.feedbackBy = privateMarker;
  f.showBug();
  expect(await f.tick()).toMatchObject([
    { completeness: "complete", acceptedNotified: 0 },
  ]);
  expect(f.sent).toEqual([]);
  expect(f.readOutbox()).toEqual([]);
});

it("关闭运行时中止正在进行的 Bug 扫描，并允许使用同一目录重新启动", async () => {
  const f = await setup({ taskMode: "off" });
  await f.login();
  const gate = Promise.withResolvers<void>();
  f.holdBugList(gate.promise);
  const work = f.tick();
  try {
    await vi.waitFor(() =>
      expect(f.requests.some(({ path }) => path === bugListPath)).toBe(true),
    );
    f.restart();
    expect(await work).toMatchObject([{ completeness: "partial" }]);
    expect(f.sent).toEqual([]);
  } finally {
    gate.resolve();
  }
});
