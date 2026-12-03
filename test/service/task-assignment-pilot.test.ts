import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startServer } from "../../src/adapters/server/http.ts";
import { browser } from "../helpers/server-fixture.ts";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { createTaskAssignmentPilot } from "../../src/services/task-assignment-pilot.ts";

const executionId = 91;
const origin = "https://workbench.invalid";
const upstream = "https://zentao.invalid";
const listPath = "/api.php/v1/executions/91/tasks";
const account = "alice";
const env = {
  BZT_WECOM_APP_SECRET: "fixture-app-secret",
};
const pilotConfig = {
  mode: "send",
  instanceId: "instanceA",
  executionId,
  account,
  corpId: "fixture-corp",
  agentId: 100001,
  wecomUserId: "fixture-recipient",
  mappingApproved: true,
} as const;

function task(id: number, assignedTo = account, status = "wait") {
  return {
    id,
    name: "synthetic title to strip",
    desc: "synthetic confidential text",
    execution: executionId,
    story: 0,
    parent: 0,
    isParent: false,
    type: "devel",
    mode: "",
    status,
    assignedTo,
    deleted: false,
    estStarted: null,
    deadline: null,
    estimate: 0,
    consumed: 0,
    left: 0,
  };
}

let dir: string;
let teamFile: string;
let now: number;
let list: ReturnType<typeof task>[];
let listFault: number | undefined;
let detailFault: number | undefined;
let totalOverride: number | null | undefined;
let staleTask: object | undefined;
let reportedPage: number | undefined;
let delayList: boolean;
let afterListRead: () => void;
let listStarted: PromiseWithResolvers<void>;
let uncertain: boolean;
let memberCode: number;
let afterAppCheck: () => void;
let afterDispatch: () => void;
let sent: unknown[];
let calls: { path: string; token: string | null; host: string }[];
let logs: string[];
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bzt-task-pilot-"));
  teamFile = join(dir, "team.json");
  await writeFile(
    teamFile,
    JSON.stringify({ roles: { RD: [account] }, timezone: "Asia/Shanghai" }),
  );
  now = Date.parse("2026-12-03T02:00:00Z");
  list = [];
  listFault = undefined;
  detailFault = undefined;
  totalOverride = undefined;
  staleTask = undefined;
  reportedPage = undefined;
  delayList = false;
  afterListRead = () => {};
  listStarted = Promise.withResolvers<void>();
  uncertain = false;
  memberCode = 0;
  afterAppCheck = () => {};
  afterDispatch = () => {};
  sent = [];
  calls = [];
  logs = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input);
      const path = url.pathname;
      const token = new Headers(init?.headers).get("Token");
      calls.push({ path, token, host: url.hostname });
      if (url.origin === upstream) {
        if (path === "/api.php/v1/tokens") {
          const login = JSON.parse(String(init?.body)) as { account: string };
          return Response.json({ token: "zt-" + login.account });
        }
        if (path === "/api.php/v1/user") {
          return Response.json({
            profile: {
              id: 1,
              account: token?.slice(3),
              realname: "Fixture",
              role: "dev",
              dept: 0,
              deleted: false,
            },
          });
        }
        expect(token).toBe("zt-alice");
        if (path === listPath) {
          const page = Number(url.searchParams.get("page"));
          afterListRead();
          expect(url.searchParams.get("limit")).toBe("100");
          listStarted.resolve();
          if (delayList)
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(init.signal?.reason),
                { once: true },
              );
            });
          if (listFault) return new Response(null, { status: listFault });
          const rows = list.slice((page - 1) * 100, page * 100);
          return Response.json({
            tasks: rows,
            page: reportedPage ?? page,
            limit: 100,
            total:
              totalOverride === null
                ? undefined
                : (totalOverride ?? list.length),
          });
        }
        if (path.startsWith("/api.php/v1/tasks/")) {
          if (detailFault) return new Response(null, { status: detailFault });
          const id = Number(path.split("/").at(-1));
          return Response.json(staleTask ?? list.find((row) => row.id === id), {
            status: 200,
          });
        }
      }
      expect(url.hostname).toBe("qyapi.weixin.qq.com");
      if (path === "/cgi-bin/gettoken") {
        expect(url.searchParams.get("corpsecret")).toBe(
          env.BZT_WECOM_APP_SECRET,
        );
        return Response.json({
          errcode: 0,
          access_token: "fixture-wecom-token",
          expires_in: 7200,
        });
      }
      expect(url.searchParams.get("access_token")).toBe("fixture-wecom-token");
      if (path === "/cgi-bin/agent/get") {
        return Response.json({
          errcode: 0,
          agentid: 100001,
          close: 0,
          allow_userinfos: { user: [{ userid: "fixture-recipient" }] },
        });
      }
      if (path === "/cgi-bin/user/get") {
        afterAppCheck();
        expect(url.searchParams.get("userid")).toBe(pilotConfig.wecomUserId);
        return Response.json({
          errcode: memberCode,
          userid: pilotConfig.wecomUserId,
          status: 1,
        });
      }
      expect(path).toBe("/cgi-bin/message/send");
      expect(init?.method).toBe("POST");
      sent.push(JSON.parse(String(init?.body)) as unknown);
      afterDispatch();
      if (uncertain) throw new Error("fixture-wecom-token");
      return Response.json({ errcode: 0, msgid: "fixture-msg-id" });
    }),
  );
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

function fixtureConfig(
  pilot: unknown = pilotConfig,
  overrides: Record<string, unknown> = {},
) {
  return {
    dataDir: dir,
    externalOrigin: origin,
    readOnly: true,
    instances: {
      instanceA: {
        name: "Fixture",
        baseUrl: upstream,
        teamConfigPath: teamFile,
      },
    },
    notify: pilot === null ? {} : { taskAssignmentPilot: pilot },
    ...overrides,
  };
}

function setup(
  pilot: unknown = pilotConfig,
  overrides: Record<string, unknown> = {},
) {
  const config = serverConfigSchema.parse(fixtureConfig(pilot, overrides));
  const runtime = createServerRuntime({
    config,
    clock: () => now,
    env,
    logSink: (line) => logs.push(line),
  });
  cleanups.push(() => runtime.close());
  return runtime;
}
const login = (runtime: ReturnType<typeof setup>, who = account) =>
  runtime.login({
    instanceId: "instanceA",
    account: who,
    password: "fixture-password",
  });

it("PN-01/02 observes only new assignments, persists across restart and handles the observed A-B-A transition", async () => {
  list = [task(1)];
  let runtime = setup();
  await login(runtime);
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "baseline",
  });
  expect(sent).toHaveLength(0);
  list.push(task(2));
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    delivered: 1,
  });
  expect(sent).toEqual([
    {
      touser: "fixture-recipient",
      agentid: 100001,
      msgtype: "textcard",
      textcard: {
        title: "有新任务待处理",
        description: "请打开工作台查看。",
        url: origin + "/",
        btntxt: "打开工作台",
      },
    },
  ]);
  expect(JSON.stringify(sent)).not.toMatch(
    /synthetic|ticket|access_token|toparty|totag/,
  );
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
  runtime.close();
  runtime = setup();
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
  list[1] = task(2, account, "closed");
  await runtime.pollTaskAssignmentPilot();
  list.pop();
  await runtime.pollTaskAssignmentPilot();
  list.push(task(2));
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);

  list[1] = task(2, "bob");
  await runtime.pollTaskAssignmentPilot();
  list[1] = task(2);
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(2);
  expect(logs.join("")).not.toMatch(
    /fixture-recipient|fixture-app-secret|fixture-wecom-token|fixture-msg-id|synthetic confidential/,
  );
});

it("PN-03/04 keeps the previous baseline on missing pages, ambiguous pagination, detail rejection and stale assignments", async () => {
  list = [task(1)];
  const runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list.push(task(2));
  totalOverride = 300;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["scope"],
  });
  totalOverride = null;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
  });
  totalOverride = undefined;
  listFault = 403;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
  });
  listFault = undefined;
  detailFault = 404;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["detail"],
  });
  detailFault = undefined;
  staleTask = task(2, "bob");
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["detail"],
  });
  expect(sent).toHaveLength(0);
  staleTask = undefined;
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
});

it("PN-05 preserves a quiet-hours queue across restart and rechecks cancellation before dispatch", async () => {
  now = Date.parse("2026-12-03T11:59:00Z");
  let runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  now = Date.parse("2026-12-03T12:01:00Z");
  list = [task(2), task(3)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "quiet",
    queued: 2,
  });
  expect(sent).toHaveLength(0);
  runtime.close();
  runtime = setup();
  now = Date.parse("2026-12-04T02:00:00Z");
  await login(runtime);
  list = [task(3, "bob")];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["detail"],
  });
  expect(sent).toHaveLength(0);
  list = [task(2), task(3, "bob")];
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
});

it("PN-06 records unknown once, does not repeat it after restart, and leaves an unlicensed target queued", async () => {
  let runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(2)];
  memberCode = 60021;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "channel_unavailable",
  });
  expect(sent).toHaveLength(0);
  memberCode = 0;
  uncertain = true;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    unknown: 1,
  });
  runtime.close();
  runtime = setup();
  await login(runtime);
  uncertain = false;
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
  using db = new DatabaseSync(join(dir, "task-notification-pilot.db"), {
    readOnly: true,
  });
  expect(db.prepare("SELECT state FROM task_pilot_outbox").all()).toEqual([
    { state: "unknown" },
  ]);
});

it("PN-07 only uses an active matching account and does not extend its idle timeout", async () => {
  const runtime = setup(pilotConfig, { session: { idleTimeoutMinutes: 1 } });
  await login(runtime, "bob");
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  expect(calls.filter((call) => call.path === listPath)).toHaveLength(0);
  const first = await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  now += 30_000;
  await runtime.pollTaskAssignmentPilot();
  now += 31_000;
  list = [task(7)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  expect(sent).toHaveLength(0);
  const second = await login(runtime);
  expect(second.sessionId).not.toBe(first.sessionId);
  runtime.logout(second.sessionId);
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  expect(sent).toHaveLength(0);
});

it("PN-07 aborts in-flight observations on logout and disallows overlapping rounds", async () => {
  const runtime = setup();
  const session = await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(9)];
  delayList = true;
  listStarted = Promise.withResolvers<void>();
  const inflight = runtime.pollTaskAssignmentPilot();
  await listStarted.promise;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "busy",
  });
  runtime.logout(session.sessionId);
  expect(await inflight).toMatchObject({ state: "paused" });
  expect(sent).toHaveLength(0);
  delayList = false;
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
});

it("PN-08 respects the whole-round deadline and never advances a timed-out baseline", async () => {
  const pilot = createTaskAssignmentPilot({
    dbPath: join(dir, "test-budget.db"),
    executionId,
    scope: "synthetic-scope",
    account,
    clock: () => now,
    mode: "dry-run",
    roundMs: 1_500,
  });
  cleanups.push(() => pilot.close());
  const context = {
    client: createZentaoReadClient({
      baseUrl: upstream,
      account,
      token: "zt-alice",
      clock: () => now,
    }),
    valid: () => true,
    schedule: async () => ({
      timezone: "Asia/Shanghai",
      quietHours: ["00:00", "00:00"] as const,
    }),
  };
  expect(await pilot.poll(context)).toMatchObject({ state: "baseline" });
  list = [task(10)];
  delayList = true;
  const started = performance.now();
  expect(await pilot.poll(context)).toMatchObject({
    state: "partial",
    gaps: ["deadline"],
  });
  expect(performance.now() - started).toBeLessThan(5_000);
  delayList = false;
  expect(await pilot.poll(context)).toMatchObject({
    state: "complete",
    simulated: 1,
  });
});

it("PN-09 disabled and dry-run modes make zero WeCom requests and dry-run does not seed the live baseline", async () => {
  let runtime = setup(null);
  await login(runtime);
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "disabled",
  });
  expect(calls.every(({ path }) => path !== listPath)).toBe(true);
  runtime.close();
  runtime = setup({ ...pilotConfig, mode: "dry-run" });
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(10)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    simulated: 1,
  });
  expect(calls.every(({ host }) => host !== "qyapi.weixin.qq.com")).toBe(true);
  runtime.close();
  runtime = setup();
  await login(runtime);
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "baseline",
  });
  expect(sent).toHaveLength(0);
});

it("PN-03 validates every bounded page and preserves the baseline at either budget limit", async () => {
  list = Array.from({ length: 100 }, (_, i) => task(i + 1, "bob"));
  const runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  const others = list;
  reportedPage = 1;
  list = [...others, task(101)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["scope"],
  });
  reportedPage = undefined;
  list = [...others, task(1)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["scope"],
  });
  list = [
    ...others,
    ...Array.from({ length: 201 }, (_, i) => task(i + 101, "bob")),
  ];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["scope"],
  });
  expect(calls.filter(({ path }) => path === listPath)).toHaveLength(8);
  list = [...others, ...Array.from({ length: 7 }, (_, i) => task(i + 101))];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["budget"],
  });
  expect(sent).toHaveLength(0);
  list = [...others, task(101)];
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    delivered: 1,
  });
});

it("PN-06 treats an interrupted claim as unknown and does not repeat it", async () => {
  let runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(10)];
  memberCode = 60021;
  await runtime.pollTaskAssignmentPilot();
  runtime.close();
  const path = join(dir, "task-notification-pilot.db");
  {
    using db = new DatabaseSync(path);
    db.exec(
      "UPDATE task_pilot_outbox SET state = 'sending' WHERE state = 'queued'",
    );
  }
  memberCode = 0;
  runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  using db = new DatabaseSync(path, { readOnly: true });
  expect(db.prepare("SELECT state FROM task_pilot_outbox").all()).toEqual([
    { state: "unknown" },
  ]);
  expect(sent).toHaveLength(0);
});

it("PN-09 rejects a missing approval, a broad target, an unlisted instance and write mode", () => {
  for (const bad of [
    fixtureConfig({ ...pilotConfig, mappingApproved: false }),
    fixtureConfig({ ...pilotConfig, wecomUserId: "@all" }),
    fixtureConfig({ ...pilotConfig, instanceId: "other" }),
    fixtureConfig(pilotConfig, { readOnly: false }),
    fixtureConfig(pilotConfig, {
      externalOrigin: "http://localhost",
      allowInsecureHttp: true,
    }),
  ])
    expect(serverConfigSchema.safeParse(bad).success).toBe(false);
});

it("PN-09 uses the Server timer after real loopback login and logs only safe dry-run evidence", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const config = serverConfigSchema.parse(
      fixtureConfig(
        { ...pilotConfig, mode: "dry-run" },
        {
          trustedProxies: ["127.0.0.1"],
          port: 0,
        },
      ),
    );
    const server = await startServer({
      config,
      clock: () => now,
      env,
      logSink: (line) => logs.push(line),
    });
    try {
      const client = browser(server);
      vi.advanceTimersByTime(60_000);
      expect(calls).toHaveLength(0);
      const login = await client.send("/api/login", {
        instanceId: "instanceA",
        account,
        password: "fixture-password",
      });
      expect(login.status).toBe(200);
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() =>
        expect(logs.join("")).toContain(
          "/internal/task-notification-pilot/baseline",
        ),
      );
      list = [task(92)];
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() =>
        expect(logs.join("")).toContain(
          "/internal/task-notification-pilot/complete",
        ),
      );
      using db = new DatabaseSync(join(dir, "task-notification-pilot.db"), {
        readOnly: true,
      });
      expect(db.prepare("SELECT state FROM task_pilot_outbox").all()).toEqual([
        { state: "simulated" },
      ]);
      expect(calls.every(({ host }) => host !== "qyapi.weixin.qq.com")).toBe(
        true,
      );
      expect(
        logs.filter((line) => line.includes("/internal/")).join(""),
      ).not.toMatch(/fixture|alice|synthetic/);
    } finally {
      await server.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("PN-07 does not start another page after mid-round expiry or retry after upstream revocation", async () => {
  const runtime = setup(pilotConfig, { session: { idleTimeoutMinutes: 1 } });
  await login(runtime);
  list = Array.from({ length: 101 }, (_, i) => task(i + 1, "bob"));
  afterListRead = () => {
    now += 60_001;
  };
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  expect(calls.filter(({ path }) => path === listPath)).toHaveLength(1);
  afterListRead = () => {};
  await login(runtime);
  listFault = 401;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  listFault = undefined;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "paused",
  });
  expect(calls.filter(({ path }) => path === listPath)).toHaveLength(2);
  expect(calls.every(({ host }) => host !== "qyapi.weixin.qq.com")).toBe(true);
});

it("PN-04 checks the current assignee again after the application preflight", async () => {
  const runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(10)];
  afterAppCheck = () => {
    staleTask = task(10, "bob");
  };
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["detail"],
  });
  expect(sent).toHaveLength(0);
  {
    using db = new DatabaseSync(join(dir, "task-notification-pilot.db"), {
      readOnly: true,
    });
    expect(
      db.prepare("SELECT task_ids FROM task_pilot_baselines").get(),
    ).toEqual({ task_ids: "[]" });
  }
  afterAppCheck = () => {};
  staleTask = undefined;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    delivered: 1,
  });
});

it("PN-08 does not seed a baseline when synchronous work delays the timeout callback", async () => {
  let monotonicMs = 0;
  const pilot = createTaskAssignmentPilot({
    dbPath: join(dir, "delayed-deadline.db"),
    scope: "fixture",
    executionId,
    account,
    clock: () => now,
    mode: "dry-run",
    roundMs: 1_500,
    monotonicNow: () => monotonicMs,
  });
  cleanups.push(() => pilot.close());
  let delay = true;
  const context = {
    client: createZentaoReadClient({
      baseUrl: upstream,
      account,
      token: "zt-alice",
      clock: () => now,
    }),
    valid: () => true,
    schedule: async () => {
      if (delay) monotonicMs += 1_501;
      return {
        timezone: "Asia/Shanghai",
        quietHours: ["00:00", "00:00"] as const,
      };
    },
  };
  expect(await pilot.poll(context)).toMatchObject({
    state: "partial",
    gaps: ["deadline"],
  });
  expect(calls).toHaveLength(0);
  delay = false;
  expect(await pilot.poll(context)).toMatchObject({ state: "baseline" });
});

it("PN-04 requires explicit live, single and leaf evidence from task detail", async () => {
  const runtime = setup({ ...pilotConfig, mode: "dry-run" });
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(10)];
  for (const invalid of [
    { ...task(10), deleted: undefined },
    { ...task(10), team: [{ account }, { account: "bob" }] },
    { ...task(10), children: [task(11)] },
  ]) {
    staleTask = invalid;
    expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
      state: "partial",
      gaps: ["detail"],
      simulated: 0,
    });
  }
  staleTask = undefined;
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "complete",
    simulated: 1,
  });
});

it("PN-04 stops before a later send if the assignee changes while another receipt is pending", async () => {
  const runtime = setup();
  await login(runtime);
  await runtime.pollTaskAssignmentPilot();
  list = [task(10), task(11)];
  afterDispatch = () => {
    list[1] = task(11, "bob");
  };
  expect(await runtime.pollTaskAssignmentPilot()).toMatchObject({
    state: "partial",
    gaps: ["detail"],
    delivered: 1,
    queued: 1,
  });
  expect(sent).toHaveLength(1);
  await runtime.pollTaskAssignmentPilot();
  expect(sent).toHaveLength(1);
});
