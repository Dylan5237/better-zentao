import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";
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
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const fixture = useServerFixture();
const candidates = "/api/tasks/deadline-candidates";
const change = "/api/tasks/deadline-adjust";

async function setup(guard?: () => void) {
  const server = await fixture.start(
    {
      readOnly: true,
      notify: activeNotification,
      taskDeadlineAdjust: {
        enabled: true,
        allowedAccounts: ["alice", "bob"],
        allowedInstances: ["instanceA"],
      },
    },
    undefined,
    guard,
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
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const path = new URL(String(url)).pathname;
      return path.startsWith("/api.php/v1/tasks/") ||
        path.startsWith("/api.php/v1/executions/") ||
        path === "/api.php/v2/executions"
        ? fake.handler(url, init)
        : standard(url, init);
    }),
  );
  return { client: browser(server), server, fake };
}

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
