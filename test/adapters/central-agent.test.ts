import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpServer } from "../../src/adapters/mcp/server.ts";
import { createCentralAgentClient } from "../../src/adapters/mcp/central-client.ts";
import { allTools } from "../../src/contracts/tools/index.ts";
import {
  assignment,
  browser,
  confirmation,
  detail,
  filesBelow,
  login,
  operation,
  password,
  storyPath,
  tokenPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const loopbackFetch = globalThis.fetch;
const fixture = useServerFixture();
const work = {
  tool: "get_my_work",
  input: { groups: ["raised"], markSeen: false },
};

function agentLogin(client: ReturnType<typeof browser>, baseUrl?: string) {
  return client.send("/api/agent/login", {
    instanceId: "instanceA",
    baseUrl: baseUrl ?? fixture.upstream().instances.instanceA.baseUrl,
    account: "alice",
    password,
  });
}

async function seenCursor() {
  for (const path of await filesBelow(fixture.root())) {
    if (basename(path) !== "state.db") continue;
    using db = new DatabaseSync(path, { readOnly: true });
    if (db.prepare("SELECT account FROM store_meta").get()?.account === "alice")
      return db
        .prepare("SELECT last_seen_at FROM seen_cursor WHERE scope = ?")
        .get("my_work")?.last_seen_at;
  }
  throw new Error("预期找到 Alice 的隔离会话状态库。");
}

async function vacantPort() {
  for (const port of [17443, 17444, 17445]) {
    const probe = createServer();
    const available = await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => {
        probe.close((error) => resolve(!error));
      });
    });
    if (available) return port;
  }
  throw new Error("隔离测试无可用回环端口。");
}

function centralStdio(
  externalOrigin: string,
  env: Record<string, string>,
  nodeArgs: string[] = [],
) {
  const client = new Client({ name: "wp-c-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...nodeArgs,
      "--experimental-transform-types",
      fileURLToPath(new URL("../../src/adapters/cli/bzt.ts", import.meta.url)),
      "mcp",
      "--central",
    ],
    env: {
      BZT_CENTRAL_ORIGIN: externalOrigin,
      BZT_CENTRAL_INSTANCE: "instanceA",
      ...env,
    },
  });
  return { client, transport };
}

it("M3-01 实际 stdio 客户端经集中 Server 调用 W0，保持工具 schema、结果和错误信封", async () => {
  const port = await vacantPort();
  const externalOrigin = `http://127.0.0.1:${port}`;
  await fixture.start({
    centralAgent: true,
    externalOrigin,
    allowInsecureHttp: true,
    port,
  });
  const zentaoEnv = {
    ZENTAO_BASE_URL: fixture.upstream().instances.instanceA.baseUrl,
    ZENTAO_ACCOUNT: "alice",
    ZENTAO_PASSWORD: password,
  };
  const clientHome = join(fixture.root(), "agent-home");
  const envFile = join(clientHome, "credentials.env");
  await mkdir(clientHome);
  await writeFile(
    envFile,
    Object.entries(zentaoEnv)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
    { mode: 0o600, flag: "wx" },
  );
  const [localClient, localServer] = InMemoryTransport.createLinkedPair();
  const local = createMcpServer({
    clock: fixture.clock,
    env: {
      ...zentaoEnv,
      BZT_CONFIG: fixture.teamPath("instanceA"),
      BZT_HOME: fixture.root(),
    },
  });
  const reference = new Client({ name: "wp-c-local-reference", version: "1" });
  const { client, transport } = centralStdio(
    externalOrigin,
    {
      BZT_SETUP_TARGET: zentaoEnv.ZENTAO_BASE_URL,
      BZT_HOME: clientHome,
    },
    [`--env-file-if-exists=${envFile}`],
  );
  try {
    await local.connect(localServer);
    await reference.connect(localClient);
    await client.connect(transport);
    const catalog = await client.listTools();
    const allowed = [
      "get_my_work",
      "query_stories",
      "get_story_progress",
      "get_plan_progress",
    ];
    expect(catalog.tools.map(({ name }) => name)).toEqual(allowed);
    expect(catalog.tools).toEqual(
      (await reference.listTools()).tools.filter(({ name }) =>
        allowed.includes(name),
      ),
    );
    const result = await client.callTool({
      name: work.tool,
      arguments: work.input,
    });
    expect(result).toMatchObject({
      content: [
        { type: "text", text: expect.stringContaining('"account":"alice"') },
      ],
    });
    expect(result).toEqual(
      await reference.callTool({ name: work.tool, arguments: work.input }),
    );
    const badRequest = { name: work.tool, arguments: { account: "bob" } };
    const bad = await client.callTool(badRequest);
    expect(bad).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining('"code":"INVALID_INPUT"'),
        },
      ],
    });
    expect(bad).toEqual(await reference.callTool(badRequest));
    const unavailable = await client.callTool({
      name: "assign_story",
      arguments: assignment.input,
    });
    expect(unavailable).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining('"code":"PERMISSION_DENIED"'),
        },
      ],
    });
    const deletion = await client.callTool({
      name: "delete_story",
      arguments: {},
    });
    expect(deletion).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining('"code":"PERMISSION_DENIED"'),
        },
      ],
    });
    expect(fixture.upstream().writes()).toEqual([]);
    expect(await filesBelow(clientHome)).toEqual([envFile]);
    const loginCount = () =>
      fixture.upstream().requests.filter(({ path }) => path === tokenPath)
        .length;
    const previousLogins = loginCount();
    fixture.advance(1441 * 60_000);
    const expired = await client.callTool({
      name: work.tool,
      arguments: work.input,
    });
    expect(expired).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: expect.stringContaining('"code":"AUTH_FAILED"') },
      ],
    });
    expect(loginCount()).toBe(previousLogins);
    expect(
      await client.callTool({ name: work.tool, arguments: work.input }),
    ).not.toHaveProperty("isError");
    expect(loginCount()).toBe(previousLogins + 1);
  } finally {
    await Promise.all([client.close(), reference.close(), local.close()]);
  }
});

it("CR-018 集中安装只验证当前实例登录，不执行任何业务工具", async () => {
  const port = await vacantPort();
  const origin = "http://127.0.0.1:" + port;
  await fixture.start({
    centralAgent: true,
    externalOrigin: origin,
    allowInsecureHttp: true,
    port,
  });
  const fakeFetch = globalThis.fetch;
  vi.stubGlobal("fetch", ((url, options) =>
    String(url).startsWith(origin + "/")
      ? loopbackFetch(url, options)
      : fakeFetch(url, options)) satisfies typeof fetch);
  const client = createCentralAgentClient({
    BZT_CENTRAL_ORIGIN: origin,
    BZT_CENTRAL_INSTANCE: "instanceA",
    ZENTAO_BASE_URL: fixture.upstream().instances.instanceA.baseUrl,
    ZENTAO_ACCOUNT: "alice",
    ZENTAO_PASSWORD: password,
  });
  if (!client.ok) throw new Error("应允许隔离接入");
  try {
    expect(await client.verify()).toBe(true);
    expect(await client.verify()).toBe(true);
    expect(
      fixture.upstream().requests.filter((r) => r.path === tokenPath),
    ).toHaveLength(1);
    expect(fixture.upstream().writes()).toEqual([]);
  } finally {
    await client.close();
  }
});

it("CR-018 集中查重、跟进和月度计划复用门户授权，用户输入不能拼接职责", async () => {
  const server = await fixture.start({ centralAgent: true });
  const agent = browser(server);
  const web = browser(server);
  await agentLogin(agent);
  await login(web);
  const search = {
    tool: "query_stories",
    input: { product: "29", status: ["all"] },
  };
  const progress = { tool: detail.tool, input: detail.input };
  const pm = {
    tool: "get_plan_progress",
    input: { view: "plan", product: "29", includeMembers: true },
  };
  const report = z.object({ data: z.unknown() });
  for (const query of [search, progress]) {
    const result = await agent.send("/api/agent/call", query);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject(
      report.parse((await web.call({ ...query, role: "RM" })).body),
    );
  }
  expect((await agent.send("/api/agent/call", pm)).status).toBe(403);
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { PM: ["alice"], RD: ["alice"] },
      roleProductScopes: [{ account: "alice", role: "PM", productIds: [29] }],
    }),
  );
  expect((await agent.send("/api/agent/call", pm)).status).toBe(403);
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({ roles: { PM: ["alice"] } }),
  );
  const allowed = await agent.send("/api/agent/call", pm);
  expect(allowed).toMatchObject({
    status: 200,
    body: { data: { total: 1, members: [{ id: 101 }] } },
  });
  expect(allowed.body).toMatchObject(
    report.parse((await web.call({ ...pm, role: "PM" })).body),
  );
  expect(
    (
      await agent.send("/api/agent/call", {
        ...pm,
        input: { view: "iteration" },
      })
    ).status,
  ).toBe(403);
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { PM: ["alice"] },
      roleProductScopes: [{ account: "alice", role: "PM", productIds: [29] }],
    }),
  );
  expect((await agent.send("/api/agent/call", search)).status).toBe(200);
  expect(
    (
      await agent.send("/api/agent/call", {
        ...search,
        input: { product: "30" },
      })
    ).status,
  ).toBe(403);
  expect((await agent.send("/api/agent/call", progress)).status).toBe(403);
  expect(fixture.upstream().writes()).toEqual([]);
});

it("CR-018 同名账号编号变化时两端均在本人查询及更新游标前停止", async () => {
  const server = await fixture.start({ centralAgent: true });
  const agent = browser(server);
  const web = browser(server);
  await agentLogin(agent);
  await login(web);
  const upstream = fixture.upstream();
  upstream.instances.instanceA.people[0]!.id += 100;
  const before = upstream.requests.length;
  expect((await agent.send("/api/agent/call", work)).status).toBe(401);
  expect((await web.call({ role: "RD", ...work })).status).toBe(401);
  expect(upstream.requests.slice(before).map((r) => r.path)).toEqual([
    "/api.php/v1/user",
    "/api.php/v1/user",
  ]);
});

it("CR-018 两端在本人身份发生漂移时停止读取详情", async () => {
  const server = await fixture.start({ centralAgent: true });
  const agent = browser(server);
  const web = browser(server);
  await agentLogin(agent);
  await login(web);
  fixture.upstream().mismatchViewer();
  const before = fixture.upstream().requests.length;
  expect(
    (
      await agent.send("/api/agent/call", {
        tool: detail.tool,
        input: detail.input,
      })
    ).status,
  ).toBe(401);
  expect((await web.call(detail)).status).toBe(401);
  expect(
    fixture
      .upstream()
      .requests.slice(before)
      .some((r) => r.path === storyPath),
  ).toBe(false);
});

it("M3-02 服务器默认关闭，旧凭据的实例不匹配时零换取 Token", async () => {
  const disabled = await fixture.start();
  expect((await agentLogin(browser(disabled))).status).toBe(404);
  await fixture.close(disabled);
  const enabled = await fixture.start({ centralAgent: true });
  const wrong = await agentLogin(browser(enabled), "https://other.invalid");
  expect(wrong.status).toBe(403);
  expect(
    fixture.upstream().requests.filter(({ path }) => path === tokenPath),
  ).toEqual([]);
});

it("M3-03 不接受伪造调用主体，已登录的代理会话不可转作门户写入", async () => {
  const server = await fixture.start({ centralAgent: true, readOnly: false });
  const agent = browser(server);
  expect((await agentLogin(agent)).status).toBe(200);
  for (const field of [
    { account: "bob" },
    { role: "RM" },
    { selection: { kind: "workspace" } },
    { level: "W1" },
  ]) {
    expect(
      (await agent.send("/api/agent/call", { ...work, ...field })).status,
    ).toBe(400);
  }
  const web = browser(server);
  await login(web);
  const webCookie = web.cookie()?.split("=")[0];
  const agentSession = agent.cookie()?.split("=")[1];
  const renamed = {
    Cookie: `${webCookie}=${agentSession}`,
    "X-Bzt-Csrf": agent.csrf(),
  };
  expect((await web.call(assignment, renamed)).status).toBe(401);
  expect(
    (
      await agent.send("/api/agent/call", {
        tool: assignment.tool,
        input: assignment.input,
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await agent.send("/api/agent/call", {
        tool: "confirm_operation",
        input: { opId: "foreign", previewAck: true },
      })
    ).status,
  ).toBe(403);
  expect(fixture.upstream().writes()).toEqual([]);
});

it("M3-04 原 Server 写入仍实行服务端 W1/W2 分类、确认护栏与幂等，M3 代理无写入能力", async () => {
  const server = await fixture.start({ centralAgent: true, readOnly: false });
  const web = browser(server);
  await login(web);
  const w1 = await web.call({
    ...assignment,
    input: { ...assignment.input, to: "alice" },
  });
  expect(w1.body).toMatchObject({ level: "W1", requiresPreviewAck: false });
  const fabricated = await web.call({
    ...assignment,
    input: { ...assignment.input, level: "W1" },
  });
  expect(fabricated.body).toMatchObject({ code: "INVALID_INPUT" });
  const w2 = allTools.assign_story.output.parse(
    (await web.call(assignment)).body,
  );
  expect(w2).toMatchObject({ level: "W2", requiresPreviewAck: true });
  const confirm = confirmation(w2.opId);
  expect(
    (await web.call({ ...confirm, input: { opId: w2.opId } })).body,
  ).toMatchObject({ code: "PREVIEW_REQUIRED" });
  expect((await web.call(confirm)).body).toMatchObject({
    code: "PREVIEW_TOO_FAST",
  });
  expect(fixture.upstream().writes()).toEqual([]);
  fixture.advance(3001);
  expect((await web.call(confirm)).body).toMatchObject({ status: "confirmed" });
  expect((await web.call(confirm)).body).toMatchObject({
    code: "PERMISSION_DENIED",
  });
  expect(fixture.upstream().writes()).toHaveLength(1);
});

it.each([403, "network"] as const)(
  "CR-018 本人来源失败 %s 不交付业务数据",
  async (fault) => {
    const agent = browser(await fixture.start({ centralAgent: true }));
    await agentLogin(agent);
    fixture
      .upstream()
      .fail("instanceA", "alice", "/api.php/v2/my/contribute", fault);
    const response = await agent.send("/api/agent/call", work);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body).not.toHaveProperty("data");
    expect(fixture.upstream().writes()).toEqual([]);
  },
);

it("M3-06 原 Server 保留 unknown 并反查，代理无法用原回执重放派发", async () => {
  const server = await fixture.start(
    { centralAgent: true, readOnly: false },
    "300",
  );
  const web = browser(server);
  const agent = browser(server);
  await login(web);
  await agentLogin(agent);
  const prepared = allTools.assign_story.output.parse(
    (await web.call(assignment)).body,
  );
  fixture.advance(3001);
  const upstream = fixture.upstream();
  upstream.hideAssignmentReadback();
  const confirm = confirmation(prepared.opId);
  const before = upstream.requests.length;
  expect((await web.call(confirm)).body).toMatchObject({
    status: "unknown",
    steps: [{ state: "unknown", zentaoId: 101 }],
  });
  const afterWrite = upstream.requests.slice(before);
  const sentAt = afterWrite.findIndex(({ method }) => method === "POST");
  expect(sentAt).toBeGreaterThanOrEqual(0);
  expect(
    afterWrite.slice(sentAt + 1).filter(({ path }) => path === storyPath)
      .length,
  ).toBeGreaterThanOrEqual(2);
  expect((await web.call(operation(prepared.opId))).body).toMatchObject({
    data: { status: "unknown" },
  });
  expect(
    (
      await agent.send("/api/agent/call", {
        tool: confirm.tool,
        input: { ...confirm.input, resume: true },
      })
    ).status,
  ).toBe(403);
  expect(
    (await web.call({ ...confirm, input: { ...confirm.input, resume: true } }))
      .status,
  ).toBe(403);
  upstream.fail("instanceA", "alice", storyPath);
  expect((await web.call(detail)).status).toBe(200);
  expect(upstream.instances.instanceA.story.assignedTo).toBe("bob");
  expect(upstream.writes()).toHaveLength(1);
});

it("M3-07 双向隔离 Cookie 和 CSRF，关闭集中入口后门户原路径仍可用", async () => {
  const server = await fixture.start({ centralAgent: true });
  const agent = browser(server);
  const web = browser(server);
  await agentLogin(agent);
  await login(web);
  const portalCall = { role: "RD", ...work };
  const agentCookie = agent.cookie()?.split("=");
  const webCookie = web.cookie()?.split("=");
  expect(agentCookie?.[0]).toBe("__Host-bzt_agent_session");
  expect(webCookie?.[0]).toBe("__Host-bzt_session");
  expect(
    (
      await agent.send("/api/agent/call", work, {
        Cookie: `${agentCookie?.[0]}=${webCookie?.[1]}`,
        "X-Bzt-Csrf": web.csrf(),
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await web.call(portalCall, {
        Cookie: `${webCookie?.[0]}=${agentCookie?.[1]}`,
        "X-Bzt-Csrf": agent.csrf(),
      })
    ).status,
  ).toBe(401);
  expect(
    (await agent.send("/api/agent/call", work, { "X-Bzt-Csrf": web.csrf() }))
      .status,
  ).toBe(403);
  expect(
    (await web.call(portalCall, { "X-Bzt-Csrf": agent.csrf() })).status,
  ).toBe(403);
  expect((await agent.send("/api/agent/call", work)).status).toBe(200);
  expect((await web.call(portalCall)).status).toBe(200);
  await fixture.close(server);
  const rollback = browser(await fixture.start());
  expect((await agentLogin(rollback)).status).toBe(404);
  expect((await login(rollback)).status).toBe(200);
  expect((await rollback.call(portalCall)).status).toBe(200);
});

it("M3-08 Agent 登录共享容量且不淘汰同账号门户会话", async () => {
  const session = {
    maxSessions: 2,
    maxSessionsPerUser: 1,
    idleTimeoutMinutes: 480,
    absoluteTimeoutMinutes: 1440,
  };
  const server = await fixture.start({ centralAgent: true, session });
  const web = browser(server);
  const portalCall = { role: "RD", ...work };
  expect((await login(web)).status).toBe(200);
  fixture.advance(1000);
  expect((await agentLogin(browser(server))).status).toBe(503);
  expect((await web.call(portalCall)).status).toBe(200);
  const other = browser(server);
  const credentials = {
    instanceId: "instanceA",
    account: "bob",
    password,
    baseUrl: fixture.upstream().instances.instanceA.baseUrl,
  };
  expect((await other.send("/api/agent/login", credentials)).status).toBe(200);
  expect((await browser(server).login("instanceB")).status).toBe(503);
  const newWeb = browser(server);
  expect((await login(newWeb, "instanceA", "bob")).status).toBe(200);
  expect((await other.send("/api/agent/call", work)).status).toBe(401);
  expect((await newWeb.call(portalCall)).status).toBe(200);
});

const newWork = { ...work, input: { groups: ["new"], markSeen: true } };

it.each(["退出", "过期"])(
  "CR-018 在途会话%s，不交付结果或推进游标",
  async (reason) => {
    const agent = browser(await fixture.start({ centralAgent: true }));
    await agentLogin(agent);
    const slow = fixture.upstream().pauseNext("/api.php/v2/my/work");
    const inFlight = agent.send("/api/agent/call", newWork);
    try {
      await Promise.race([
        slow.started,
        inFlight.then(() => {
          throw new Error("未到达暂停点");
        }),
      ]);
      if (reason === "退出")
        expect((await agent.send("/api/agent/logout", {})).status).toBe(200);
      else fixture.advance(1441 * 60_000);
    } finally {
      slow.release();
    }
    expect(await inFlight).toMatchObject({
      status: 401,
      body: { code: "AUTH_FAILED" },
    });
    expect(await seenCursor()).toBeUndefined();
  },
);

it("CR-018 即使显式要求已读，集中读取也不写游标", async () => {
  const agent = browser(await fixture.start({ centralAgent: true }));
  await agentLogin(agent);
  expect((await agent.send("/api/agent/call", newWork)).body).toMatchObject({
    scope: { filters: { markSeen: false } },
    completeness: "complete",
  });
  expect(await seenCursor()).toBeUndefined();
});

it("M3-11 真实 stdio 用正式授权核对本人、产品范围、在途角色与修订", async () => {
  const teamPath = fixture.teamPath("instanceA");
  const original = JSON.stringify({
    roles: { RM: ["alice", "bob"], RD: ["alice"] },
    roleProductScopes: [
      { account: "alice", role: "RD", productIds: [29] },
      { account: "bob", role: "RM", productIds: [29] },
    ],
  });
  await writeFile(teamPath, original);
  const port = await vacantPort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await fixture.start({
    centralAgent: true,
    externalOrigin: origin,
    port,
    allowInsecureHttp: true,
    peopleAdminAccounts: ["bob"],
  });
  const env = {
    ZENTAO_BASE_URL: fixture.upstream().instances.instanceA.baseUrl,
    ZENTAO_PASSWORD: password,
    BZT_HOME: join(fixture.root(), "agent-home"),
  };
  const alice = centralStdio(origin, { ...env, ZENTAO_ACCOUNT: "alice" });
  const bob = centralStdio(origin, { ...env, ZENTAO_ACCOUNT: "bob" });
  const admin = browser(server);
  const people = "/api/admin/people/";
  async function saveRoles(
    account: string,
    roles: string[],
    scopes: unknown[],
  ) {
    const view = await admin.send(people + "roles", { account });
    expect(view.status).toBe(200);
    const { revision } = z.object({ revision: z.string() }).parse(view.body);
    expect(
      (
        await admin.send(people + "roles/save", {
          account,
          roles,
          scopes,
          revision,
          aliases: [],
        })
      ).status,
    ).toBe(200);
  }
  const newCall = { name: newWork.tool, arguments: newWork.input };
  const denied = {
    isError: true,
    content: [
      {
        type: "text",
        text: expect.stringContaining('"code":"PERMISSION_DENIED"'),
      },
    ],
  };
  try {
    await Promise.all([
      alice.client.connect(alice.transport),
      bob.client.connect(bob.transport),
      login(admin, "instanceA", "bob"),
    ]);
    expect(await alice.client.callTool(newCall)).toMatchObject({
      content: [
        { type: "text", text: expect.stringContaining('"account":"alice"') },
      ],
    });
    expect(await seenCursor()).toBeUndefined();
    const upstream = fixture.upstream();
    const before = upstream.requests.length;
    expect(await bob.client.callTool(newCall)).toMatchObject(denied);
    expect(upstream.requests.slice(before).map(({ path }) => path)).toEqual([
      tokenPath,
      "/api.php/v1/user",
    ]);

    for (const change of ["revision", "role"] as const) {
      fixture.advance(1000);
      const slow = upstream.pauseNext("/api.php/v2/my/work");
      const inFlight = alice.client.callTool(newCall);
      try {
        await Promise.race([
          slow.started,
          inFlight.then(() => {
            throw new Error("本人待办读取未到达暂停点");
          }),
        ]);
        if (change === "revision") {
          // 另一账号的人员修订不得使旧轮次继续交付，即使配置字节随后恢复。
          await saveRoles("bob", ["RM"], [{ role: "RM", productIds: [30] }]);
          expect(await readFile(teamPath, "utf8")).not.toBe(original);
          await writeFile(teamPath, original);
        } else {
          await saveRoles("alice", [], []);
        }
      } finally {
        slow.release();
      }
      expect(await inFlight).toMatchObject(denied);
      expect(await seenCursor()).toBeUndefined();
    }
    expect(await alice.client.callTool(newCall)).toMatchObject(denied);
  } finally {
    await Promise.all([alice.client.close(), bob.client.close()]);
  }
});

it("CR-018 登录后原生本人身份漂移，终止会话并拒绝后续查询", async () => {
  const agent = browser(await fixture.start({ centralAgent: true }));
  await agentLogin(agent);
  fixture.upstream().mismatchViewer();
  for (let i = 0; i < 2; i++) {
    expect(await agent.send("/api/agent/call", work)).toMatchObject({
      status: 401,
      body: { code: "AUTH_FAILED" },
    });
  }
});

it("CR-018 登录后职责变为仅限产品，不能复用完整读取", async () => {
  const agent = browser(await fixture.start({ centralAgent: true }));
  await agentLogin(agent);
  expect((await agent.send("/api/agent/call", work)).status).toBe(200);
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RD: ["alice"] },
      roleProductScopes: [{ account: "alice", role: "RD", productIds: [29] }],
    }),
  );
  const before = fixture.upstream().requests.length;
  expect((await agent.send("/api/agent/call", work)).status).toBe(403);
  expect(fixture.upstream().requests).toHaveLength(before);
});

it("CR-018 仅 Agent 在线时通知调度不使用代理身份，也无门户管理权限", async () => {
  const { createServerRuntime } =
    await import("../../src/services/server-runtime.ts");
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  const baseUrl = fixture.upstream().instances.instanceA.baseUrl;
  const runtime = createServerRuntime({
    clock: fixture.clock,
    env: { BZT_HOME: fixture.root() },
    logSink: () => {},
    config: serverConfigSchema.parse({
      centralAgent: true,
      externalOrigin: "https://workbench.invalid",
      dataDir: join(fixture.root(), "data"),
      adminAccounts: ["alice"],
      peopleAdminAccounts: ["alice"],
      notify: {
        enabled: true,
        taskDeadlineNotify: { mode: "dry-run" },
        bugLifecycleNotify: { mode: "dry-run", products: [29] },
      },
      instances: {
        instanceA: {
          name: "A",
          baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    const { sessionId } = await runtime.login(
      { instanceId: "instanceA", account: "alice", password },
      { baseUrl },
    );
    const before = fixture.upstream().requests.length;
    await expect(
      runtime.getNotificationPreview(sessionId),
    ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(
      runtime.getDeadlineCandidates(sessionId),
    ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(
      runtime.peopleAdminAction(sessionId, "directory", {}),
    ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await runtime.scheduleBackgroundNotificationRound();
    expect(fixture.upstream().requests).toHaveLength(before);
  } finally {
    runtime.close();
  }
});

it("CR-018 集中地址无效时 CLI 关闭且不使用可用的本地身份", async () => {
  const { runCli } = await import("../../src/adapters/cli/run-cli.ts");
  const errors: string[] = [];
  const exit = await runCli(["mcp", "--central"], {
    env: {
      BZT_HOME: fixture.root(),
      BZT_CENTRAL_ORIGIN: "http://remote.invalid",
      BZT_CENTRAL_INSTANCE: "instanceA",
      ZENTAO_BASE_URL: fixture.upstream().instances.instanceA.baseUrl,
      ZENTAO_ACCOUNT: "alice",
      ZENTAO_PASSWORD: password,
    },
    clock: fixture.clock,
    nodeVersion: process.versions.node,
    stdout: () => {},
    stderr: (line) => errors.push(line),
  });
  expect(exit).toBe(1);
  expect(errors.join("")).toContain("CONFIG_MISSING");
  expect(errors.join("")).not.toContain(password);
  expect(fixture.upstream().requests).toEqual([]);
});
