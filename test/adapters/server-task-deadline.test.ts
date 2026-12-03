import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { deadlineDocument } from "../helpers/task-deadline-dom.ts";
// @ts-expect-error Native browser module.
import { renderTaskDeadline } from "../../web/task-deadline.js";
import {
  browser,
  externalOrigin,
  login,
  password,
  useServerFixture,
} from "../helpers/server-fixture.ts";
import {
  activeNotification,
  changeRequest,
  deadlineTask,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const fixture = useServerFixture();
const candidates = "/api/tasks/deadline-candidates";
const change = "/api/tasks/deadline-adjust";

async function setup(
  guard?: () => void,
  allowedAccounts = ["alice", "bob"],
  mode: "dry-run" | "send" = "dry-run",
) {
  const server = await fixture.start(
    {
      readOnly: true,
      notify: serverConfigSchema.shape.notify.parse({
        ...activeNotification,
        taskDeadlineNotify: { mode },
        wecomApp: { corpId: "fixture-corp", agentId: 100 },
      }),
      taskDeadlineAdjust: {
        enabled: true,
        allowedAccounts,
        allowedInstances: ["instanceA"],
      },
    },
    undefined,
    guard,
    { BZT_WECOM_APP_SECRET: "isolated-app-fixture-secret" },
  );
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RD: ["alice", "bob"] },
      products: { "29": { name: "离线产品", state: "runtime" } },
      modules: { "29:4": { name: "模块", devLead: "manager" } },
    }),
  );
  const fake = fakeDeadlineApi();
  const standard = fixture.upstream().fetcher;
  const sends: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (parsed.hostname === "qyapi.weixin.qq.com") {
        switch (path) {
          case "/cgi-bin/gettoken":
            return Promise.resolve(
              Response.json({
                errcode: 0,
                access_token: "isolated-wecom-fixture",
                expires_in: 7200,
              }),
            );
          case "/cgi-bin/agent/get":
            return Promise.resolve(
              Response.json({ errcode: 0, agentid: 100, close: 0 }),
            );
          case "/cgi-bin/user/get":
            return Promise.resolve(
              Response.json({
                errcode: 0,
                userid: parsed.searchParams.get("userid"),
                status: 1,
              }),
            );
          case "/cgi-bin/message/send":
            sends.push(String(init?.body));
            return Promise.resolve(
              Response.json({ errcode: 0, msgid: "fixture-receipt" }),
            );
          default:
            throw new Error("禁止未登记的企微请求");
        }
      }
      return path.startsWith("/api.php/v1/tasks/") ||
        path.startsWith("/api.php/v1/executions/") ||
        path === "/api.php/v2/executions"
        ? fake.handler(url, init)
        : standard(url, init);
    }),
  );
  return { client: browser(server), server, fake, sends };
}

it("允许名单只含 alice 时 bob 的候选和写入明确拒绝且零 PUT", async () => {
  const fx = await setup(() => {}, ["alice"]);
  fx.fake.tasks.set(33, { ...deadlineTask(33), assignedTo: "bob" });
  const bob = browser(fx.server);
  await login(bob, "instanceA", "bob");
  expect((await bob.send(candidates)).status).toBe(403);
  expect(
    (await bob.send(change, { ...changeRequest, taskId: 33 })).status,
  ).toBe(403);
  expect(fx.fake.puts).toHaveLength(0);
  await login(fx.client);
  expect((await fx.client.send(candidates)).status).toBe(200);
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
  });
  expect(fx.fake.puts).toHaveLength(1);
});

it.each(["刷新列表", "刷新列表且任务已退出候选", "点击行核对状态"])(
  "PUT 已落地而回读失败后，%s 只确认及通知一次",
  async (method) => {
    const fx = await setup(() => {}, ["alice"], "send");
    await login(fx.client);
    fx.fake.failReadback(404);
    expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
      writeState: "unknown",
      requestId: changeRequest.requestId,
    });
    expect(fx.fake.tasks.get(31)?.deadline).toBe(changeRequest.newDeadline);
    expect(fx.sends).toHaveLength(0);
    if (method !== "点击行核对状态") {
      const task = fx.fake.tasks.get(31);
      if (task && method === "刷新列表且任务已退出候选") task.status = "done";
      fx.fake.fall.delete("/api.php/v1/tasks/31");
      expect((await fx.client.send(candidates)).body).toMatchObject({
        recent: [{ writeState: "confirmed", notifyState: "accepted" }],
      });
    } else {
      const root = deadlineDocument();
      const submit = vi.fn(
        async (body: unknown) => (await fx.client.send(change, body)).body,
      );
      await renderTaskDeadline(
        root,
        {
          current: () => true,
          candidates: async () => (await fx.client.send(candidates)).body,
          submit,
        },
        31,
      );
      expect(root.text).toContain(changeRequest.requestId);
      fx.fake.fall.delete("/api.php/v1/tasks/31");
      root.find("button", "核对状态").dispatchEvent(new Event("click"));
      await vi.waitFor(() => expect(root.text).toContain("企微已接受主管通知"));
      expect(submit).toHaveBeenCalledExactlyOnceWith(changeRequest);
    }
    expect(fx.fake.puts).toHaveLength(1);
    expect(fx.sends).toHaveLength(1);
    expect(JSON.parse(fx.sends[0] ?? "{}")).toMatchObject({
      touser: "wx-manager",
    });
    expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
      writeState: "confirmed",
    });
    expect(fx.sends).toHaveLength(1);
    expect(fx.fake.puts).toHaveLength(1);
  },
);

it("候选和改期都需登录，改期独立于通用只读且缺少 CSRF 或 Origin 拒绝", async () => {
  const fx = await setup(() => {});
  const { client } = fx;
  expect((await client.send(candidates)).status).toBe(401);
  expect((await client.send(change, changeRequest)).status).toBe(401);
  const identity = await login(client);
  expect(identity.body).toMatchObject({
    readOnly: true,
    taskDeadlineAdjust: true,
  });
  expect((await client.send(candidates)).body).toMatchObject({
    tasks: expect.arrayContaining([
      expect.objectContaining({ id: 31, managerAccount: "manager" }),
    ]),
    writeAvailable: true,
  });
  expect(
    (await client.send(change, changeRequest, { "X-Bzt-Csrf": undefined }))
      .status,
  ).toBe(403);
  expect(
    (
      await client.send(change, changeRequest, {
        Origin: "https://other.invalid",
      })
    ).status,
  ).toBe(403);
  expect(
    (await client.send(change, { ...changeRequest, account: "bob" })).status,
  ).toBe(400);
  expect(
    (
      await client.send(change, {
        ...changeRequest,
        expectedOldDeadline: "2026-12-02",
      })
    ).status,
  ).toBe(409);
  expect(fx.fake.puts).toEqual([]);
  expect((await client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
    notifyState: "simulated",
  });
  expect(fx.fake.puts).toEqual(['{"deadline":"2026-12-08"}']);
  expect((await client.send(candidates)).body).toMatchObject({
    recent: [{ taskId: 31, writeState: "confirmed" }],
  });
  expect((await client.send("/?view=task-deadline&taskId=31")).status).toBe(
    200,
  );
  expect((await client.send("/task-deadline.js")).status).toBe(200);
});

it("默认能力关闭，其他账号不能操作或查询本人的改期", async () => {
  const fx = await setup();
  await login(fx.client);
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    code: "CAPABILITY_UNVERIFIED",
  });
  const bob = browser(fx.server);
  await login(bob, "instanceA", "bob");
  expect((await bob.send(change, changeRequest)).status).toBe(403);
  expect((await bob.send(candidates)).body).toMatchObject({
    tasks: [],
    recent: [],
  });
  const excluded = browser(fx.server);
  expect((await login(excluded, "instanceB", "alice")).body).not.toHaveProperty(
    "taskDeadlineAdjust",
  );
  expect((await excluded.send(change, changeRequest)).status).toBe(403);
  expect(fx.fake.puts).toEqual([]);
});

it("开关关闭时隐藏入口、拒绝候选和改期", async () => {
  const server = await fixture.start();
  const client = browser(server);
  expect((await login(client)).body).not.toHaveProperty("taskDeadlineAdjust");
  expect((await client.send(candidates)).status).toBe(403);
  expect((await client.send(change, changeRequest)).status).toBe(403);
});

it("退出会话会中止后台扫描，不使用过期身份派发", async () => {
  const upstream = fixture.upstream();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const executions = vi.fn<typeof fetch>(async (_url, init) => {
    started.resolve(init?.signal);
    return new Promise(() => {});
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) =>
      new URL(String(url)).pathname === "/api.php/v2/executions"
        ? executions(url, init)
        : upstream.fetcher(url, init),
    ),
  );
  const runtime = createServerRuntime({
    clock: () => taskNow,
    logSink: () => {},
    config: serverConfigSchema.parse({
      externalOrigin,
      dataDir: join(fixture.root(), "scheduler"),
      notify: activeNotification,
      instances: {
        instanceA: {
          name: "Fixture",
          baseUrl: upstream.instances.instanceA.baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    const { sessionId } = await runtime.login({
      instanceId: "instanceA",
      account: "alice",
      password,
    });
    const scheduled = runtime.runTaskDeadlineScheduler();
    const wireSignal = await Promise.race([
      started.promise,
      scheduled.then(() => {
        throw new Error("调度结束前未读取执行列表。");
      }),
    ]);
    runtime.logout(sessionId);
    await scheduled;
    expect(wireSignal?.aborted).toBe(true);
    await runtime.runTaskDeadlineScheduler();
    expect(executions).toHaveBeenCalledTimes(1);
  } finally {
    runtime.close();
  }
});

it("后台读取缺口只审计受约束字段，改期成功当日立即重算提醒", async () => {
  const fx = fakeDeadlineApi();
  const upstream = fixture.upstream();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const path = new URL(String(url)).pathname;
      return path === "/api.php/v2/executions" ||
        /^\/api\.php\/v1\/(?:tasks|executions)\//u.test(path)
        ? fx.handler(url, init)
        : upstream.fetcher(url, init);
    }),
  );
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      products: { "29": { name: "离线产品", state: "runtime" } },
      modules: { "29:4": { name: "模块", devLead: "manager" } },
    }),
  );
  let now = taskNow;
  const logs: string[] = [];
  const runtime = createServerRuntime({
    clock: () => now,
    logSink: (line) => logs.push(line),
    deadlineCapabilityGuard: () => {},
    config: serverConfigSchema.parse({
      externalOrigin,
      dataDir: join(fixture.root(), "risk-reset"),
      notify: activeNotification,
      taskDeadlineAdjust: { enabled: true },
      instances: {
        instanceA: {
          name: "Fixture",
          baseUrl: upstream.instances.instanceA.baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    const { sessionId } = await runtime.login({
      instanceId: "instanceA",
      account: "alice",
      password,
    });
    fx.fall.set("/api.php/v1/executions/8/tasks", 403);
    await runtime.runTaskDeadlineScheduler();
    const audit = logs
      .map((line) => JSON.parse(line))
      .find((event) => event.scenario === "task_deadline");
    expect(audit).toEqual({
      event: "notification_scan",
      instanceId: "instanceA",
      scenario: "task_deadline",
      completeness: "partial",
      gaps: [{ source: "执行 #8", reasonCode: "acl_denied" }],
    });
    expect(JSON.stringify(audit)).not.toMatch(
      /测试工作|offline refusal|token/iu,
    );
    now += 15 * 60_000 + 1;
    fx.fall.clear();
    await runtime.runTaskDeadlineScheduler();
    const fullScans = () =>
      fx.paths.filter((path) => path === "/api.php/v2/executions").length;
    expect(fullScans()).toBe(2);
    await runtime.runTaskDeadlineScheduler();
    expect(fullScans()).toBe(2);
    expect(
      await runtime.submitDeadlineAdjust(sessionId, changeRequest),
    ).toMatchObject({ writeState: "confirmed" });
    await runtime.runTaskDeadlineScheduler();
    expect(fullScans()).toBe(3);
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        scenario: "task_due_soon",
        objectId: 31,
        state: "simulated",
      }),
    );
  } finally {
    runtime.close();
  }
});
