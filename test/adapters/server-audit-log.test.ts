import { expect, it } from "vitest";
import {
  assignment,
  browser,
  confirmation,
  login,
  password,
  report,
  reportPath,
  useServerFixture,
  viewerPath,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture();
const hour = 60 * 60 * 1000;
const work = {
  role: "RD",
  tool: "get_my_work",
  input: { groups: ["raised"] },
};

type AuditEvent = Record<string, unknown> & { event: string };

function auditEvents(): AuditEvent[] {
  return fixture.logs.flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === "object" &&
        value !== null &&
        "event" in value &&
        typeof value.event === "string"
        ? [value as AuditEvent]
        : [];
    } catch {
      return [];
    }
  });
}

it("SRV-OBS-01 登录、工具调用、401 复核与会话结束写入脱敏审计事件", async () => {
  const server = await fixture.start();
  const client = browser(server);
  const loggedIn = await login(client);
  const csrf = client.csrf();
  const cookie = client.cookie();
  const read = await client.call(work);
  expect(read.status).toBe(200);
  const deniedRole = await client.call({
    role: "NOPE",
    tool: "get_my_work",
    input: {},
  });
  expect(deniedRole.status).toBe(403);
  const deniedTool = await client.call({
    role: "RD",
    tool: "not_a_tool",
    input: {},
  });
  expect(deniedTool.status).toBe(403);

  const upstream = fixture.upstream();
  upstream.fail("instanceA", "alice", reportPath, 401);
  const denied = await client.call({ ...report, readMode: "sync" });
  expect(denied.status).not.toBe(401);

  const unknownInstance = await browser(server).send("/api/login", {
    instanceId: "unregistered",
    account: "alice",
    password,
  });
  expect([400, 403]).toContain(unknownInstance.status);

  const logout = await client.send("/api/logout", {});
  expect(logout.status).toBe(200);

  const wrong = browser(server);
  const failed = await wrong.send("/api/login", {
    instanceId: "instanceA",
    account: "alice",
    password: "synthetic-wrong-password",
  });
  expect(failed.status).toBe(401);

  const events = auditEvents();
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: "login",
        instanceId: "instanceA",
        account: "alice",
        outcome: "ok",
        statusCode: loggedIn.status,
      }),
      expect.objectContaining({
        event: "login",
        instanceId: "instanceA",
        account: expect.stringMatching(/^sha256:[a-f0-9]{16}$/u),
        outcome: "failed",
        code: "AUTH_FAILED",
        statusCode: failed.status,
      }),
      expect.objectContaining({
        event: "login",
        instanceId: "[unregistered]",
        account: expect.stringMatching(/^sha256:[a-f0-9]{16}$/u),
        outcome: "failed",
        code: "PERMISSION_DENIED",
        statusCode: unknownInstance.status,
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "RD",
        tool: "get_my_work",
        outcome: "ok",
        statusCode: read.status,
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "[unknown]",
        tool: "get_my_work",
        outcome: "failed",
        code: "PERMISSION_DENIED",
        statusCode: deniedRole.status,
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "RD",
        tool: "[unknown]",
        outcome: "failed",
        code: "PERMISSION_DENIED",
        statusCode: deniedTool.status,
      }),
      expect.objectContaining({
        event: "auth_recheck",
        account: "alice",
        pathTemplate: "/api.php/v1/products/{id}/stories",
        probeStatus: 200,
        outcome: "valid",
        tokenUsable: true,
      }),
      expect.objectContaining({
        event: "session_end",
        instanceId: "instanceA",
        account: "alice",
        reason: "logout",
        statusCode: logout.status,
      }),
    ]),
  );

  const traceId = events.find(
    ({ event, outcome }) => event === "login" && outcome === "ok",
  )?.sessionTraceId;
  expect(traceId).toMatch(/^st_[A-Za-z0-9_-]{22}$/u);
  for (const event of events.filter(({ event }) => event !== "login")) {
    expect(event.sessionTraceId).toBe(traceId);
  }
  const loginTraceIds = events
    .filter(({ event }) => event === "login")
    .map((event) => event.sessionTraceId);
  expect(loginTraceIds).toHaveLength(3);
  expect(
    loginTraceIds.every(
      (id) => typeof id === "string" && /^st_[A-Za-z0-9_-]{22}$/u.test(id),
    ),
  ).toBe(true);
  expect(new Set(loginTraceIds).size).toBe(3);

  expect(
    events
      .filter((event) => event.event === "login" && event.outcome === "failed")
      .map((event) => event.account),
  ).not.toContain("alice");

  const captured = JSON.stringify(fixture.logs);
  for (const secret of [
    password,
    ...upstream.tokens(),
    csrf ?? "",
    cookie?.split("=").slice(1).join("=") ?? "",
    "synthetic-wrong-password",
  ])
    if (secret !== "") expect(captured).not.toContain(secret);
  expect(events.some((event) => Object.hasOwn(event, "input"))).toBe(false);
});

it("SRV-OBS-01 同账号独立会话的复核、工具调用和结束原因可分别追踪", async () => {
  const server = await fixture.start();
  const left = browser(server);
  const right = browser(server);
  await login(left);
  await login(right);
  const [leftTrace, rightTrace] = auditEvents()
    .filter(({ event }) => event === "login")
    .map((event) => event.sessionTraceId);
  expect(leftTrace).toMatch(/^st_[A-Za-z0-9_-]{22}$/u);
  expect(rightTrace).toMatch(/^st_[A-Za-z0-9_-]{22}$/u);
  expect(leftTrace).not.toBe(rightTrace);

  const upstream = fixture.upstream();
  upstream.fail("instanceA", "alice", reportPath, 401);
  // 放行每次报表前的主动身份检查，专门验证业务 401 后同一令牌的复核与撤销。
  upstream.fail("instanceA", "alice", viewerPath, 503, 1);
  const unavailable = await left.call(report);
  expect(unavailable.status).toBe(503);
  upstream.fail("instanceA", "alice", viewerPath, 401, 1);
  const expired = await left.call(report);
  expect(expired.status).toBe(401);
  expect((await right.send("/api/session")).status).toBe(200);
  expect((await right.send("/api/logout", {})).status).toBe(200);

  expect(auditEvents().filter(({ event }) => event !== "login")).toEqual([
    expect.objectContaining({
      event: "auth_recheck",
      sessionTraceId: leftTrace,
      outcome: "unavailable",
      probeStatus: 503,
    }),
    expect.objectContaining({
      event: "tool_call",
      sessionTraceId: leftTrace,
      statusCode: 503,
      code: "ZENTAO_UNAVAILABLE",
    }),
    expect.objectContaining({
      event: "auth_recheck",
      sessionTraceId: leftTrace,
      outcome: "invalid",
      probeStatus: 401,
    }),
    expect.objectContaining({
      event: "session_end",
      sessionTraceId: leftTrace,
      reason: "auth_rejected",
    }),
    expect.objectContaining({
      event: "tool_call",
      sessionTraceId: leftTrace,
      statusCode: 401,
      code: "AUTH_FAILED",
    }),
    expect.objectContaining({
      event: "session_end",
      sessionTraceId: rightTrace,
      reason: "logout",
      statusCode: 200,
    }),
  ]);
});

it("CR-018 主动身份核验失败时不发业务请求，只有明确失效才撤销会话", async () => {
  const server = await fixture.start();
  const client = browser(server);
  await login(client);
  const upstream = fixture.upstream();
  upstream.fail("instanceA", "alice", viewerPath, 503);
  expect((await client.call(report)).status).toBe(503);
  expect((await client.send("/api/session")).status).toBe(200);
  upstream.fail("instanceA", "alice", viewerPath, 401);
  expect((await client.call(report)).status).toBe(401);
  expect((await client.send("/api/session")).status).toBe(401);
  expect(upstream.requests.some(({ path }) => path === reportPath)).toBe(false);
  expect(auditEvents().filter(({ event }) => event !== "login")).toEqual([
    expect.objectContaining({ event: "tool_call", statusCode: 503 }),
    expect.objectContaining({ event: "session_end", reason: "auth_rejected" }),
    expect.objectContaining({ event: "tool_call", statusCode: 401 }),
  ]);
});

it("SRV-OBS-01 非 BztError 的登录异常仍记为 failed，不误记成功", async () => {
  const server = await fixture.start();
  fixture.upstream().malformedToken();
  const client = browser(server);
  const result = await client.send("/api/login", {
    instanceId: "instanceA",
    account: "alice",
    password,
  });
  expect(result.status).toBe(400);
  const events = auditEvents();
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: "login",
        instanceId: "instanceA",
        account: expect.stringMatching(/^sha256:[a-f0-9]{16}$/u),
        outcome: "failed",
        code: "ZENTAO_SCHEMA_MISMATCH",
        statusCode: result.status,
      }),
    ]),
  );
  expect(events).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: "login",
        instanceId: "instanceA",
        account: "alice",
        outcome: "ok",
      }),
    ]),
  );
});

it("SRV-OBS-01 确认操作的明确失败回执记为 failed", async () => {
  const server = await fixture.start({ readOnly: false });
  const client = browser(server);
  await login(client);
  const prepared = await client.call(assignment);
  expect(prepared.status).toBe(200);
  const { opId } = prepared.body as { opId: string };
  fixture.advance(3001);
  fixture.upstream().rejectAssignment();
  const confirmed = await client.call(confirmation(opId));
  expect(confirmed.status).toBe(200);
  expect(confirmed.body).toMatchObject({ ok: false, status: "failed" });
  expect(
    auditEvents().find(
      (event) =>
        event.event === "tool_call" && event.tool === "confirm_operation",
    ),
  ).toMatchObject({
    outcome: "failed",
    code: "ZENTAO_BUSINESS_ERROR",
    statusCode: confirmed.status,
  });
});

it("SRV-OBS-01 空闲与绝对期限都过时记录先到的原因", async () => {
  const server = await fixture.start();
  const client = browser(server);
  await login(client);
  fixture.advance(25 * hour);
  const expired = await client.send("/api/session");
  expect(expired.status).toBe(401);
  const ended = auditEvents().find((event) => event.event === "session_end");
  expect(ended).toMatchObject({ reason: "idle_timeout" });
  expect(ended).not.toHaveProperty("statusCode");
});
