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
  await login(client);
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
      }),
      expect.objectContaining({
        event: "login",
        instanceId: "instanceA",
        account: expect.stringMatching(/^sha256:[a-f0-9]{16}$/u),
        outcome: "failed",
        code: "AUTH_FAILED",
      }),
      expect.objectContaining({
        event: "login",
        instanceId: "[unregistered]",
        account: expect.stringMatching(/^sha256:[a-f0-9]{16}$/u),
        outcome: "failed",
        code: "PERMISSION_DENIED",
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "RD",
        tool: "get_my_work",
        outcome: "ok",
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "[unknown]",
        tool: "get_my_work",
        outcome: "failed",
        code: "PERMISSION_DENIED",
      }),
      expect.objectContaining({
        event: "tool_call",
        instanceId: "instanceA",
        account: "alice",
        role: "RD",
        tool: "[unknown]",
        outcome: "failed",
        code: "PERMISSION_DENIED",
      }),
      expect.objectContaining({
        event: "auth_recheck",
        account: "alice",
        pathTemplate: "/api.php/v1/products/{id}/stories",
        probeStatus: 200,
        tokenUsable: true,
      }),
      expect.objectContaining({
        event: "session_end",
        instanceId: "instanceA",
        account: "alice",
        reason: "logout",
      }),
    ]),
  );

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
  ).toMatchObject({ outcome: "failed", code: "ZENTAO_BUSINESS_ERROR" });
});

it("SRV-OBS-01 空闲与绝对期限都过时记录先到的原因", async () => {
  const server = await fixture.start();
  const client = browser(server);
  await login(client);
  fixture.advance(25 * hour);
  const expired = await client.send("/api/session");
  expect(expired.status).toBe(401);
  expect(
    auditEvents().find((event) => event.event === "session_end"),
  ).toMatchObject({ reason: "idle_timeout" });
});
