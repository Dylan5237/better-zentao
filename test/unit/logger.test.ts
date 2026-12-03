import { stderr } from "node:process";
import { expect, it, vi } from "vitest";
import { writeHttpLog, writeServerEvent } from "../../src/core/logger.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

it("S01 日志只序列化白名单字段并写到指定的 stderr sink", () => {
  const sink = vi.fn<(line: string) => void>();
  const event = {
    method: "GET" as const,
    pathTemplate: "/api.php/v1/stories/{id}" as const,
    status: 201,
    durationMs: 2,
    objectId: 29,
    headers: { Token: "fake-secret" },
    response: { users: { acct_a: { password: "fake-hash" } } },
  };

  writeHttpLog(event, sink);

  expect(sink).toHaveBeenCalledExactlyOnceWith(
    '{"method":"GET","pathTemplate":"/api.php/v1/stories/{id}","status":201,"durationMs":2,"objectId":29}\n',
  );
  assertNoSensitiveData(sink.mock.calls[0]?.[0]);
});

it("S01 拒绝把含凭据的 URL 当成路径模板", () => {
  const sink = vi.fn();
  expect(() =>
    writeHttpLog(
      {
        method: "GET",
        pathTemplate: "/api.php/v1/stories/29?token=fake",
        status: 200,
        durationMs: 1,
      },
      sink,
    ),
  ).toThrow("日志字段不合法");
  expect(sink).not.toHaveBeenCalled();
});

const baseEvent = { method: "GET", status: 200, durationMs: 1 };
const sessionTraceId = "st_0123456789AbcdefGHIJKQ";

it("SRV-OBS-01 服务端审计事件只序列化白名单字段并忽略正文与凭据", () => {
  const sink = vi.fn<(line: string) => void>();
  writeServerEvent(
    {
      event: "tool_call",
      sessionTraceId,
      instanceId: "instanceA",
      account: "alice",
      role: "RD",
      tool: "get_my_work",
      outcome: "ok",
      statusCode: 200,
      durationMs: 2,
      input: { password: "offline-password-example" },
      response: { token: "offline-opaque-credential" },
    },
    sink,
  );
  expect(sink).toHaveBeenCalledExactlyOnceWith(
    '{"event":"tool_call","sessionTraceId":"st_0123456789AbcdefGHIJKQ","instanceId":"instanceA","account":"alice","role":"RD","tool":"get_my_work","outcome":"ok","statusCode":200,"durationMs":2}\n',
  );
  assertNoSensitiveData(sink.mock.calls[0]?.[0], [
    "offline-password-example",
    "offline-opaque-credential",
  ]);
});

it("SRV-OBS-01 拒绝含控制字符或超长的账号、工具与错误码", () => {
  const sink = vi.fn();
  const valid = {
    event: "tool_call" as const,
    sessionTraceId,
    instanceId: "instanceA",
    account: "alice",
    role: "RD",
    tool: "get_my_work",
    outcome: "ok" as const,
    statusCode: 200,
    durationMs: 1,
  };
  for (const invalid of [
    { ...valid, account: "alice\nforged" },
    { ...valid, tool: "x".repeat(65) },
    { ...valid, role: "x".repeat(17) },
    { ...valid, instanceId: "instanceA\nforged" },
    { ...valid, sessionTraceId: "a".repeat(64) },
    { ...valid, statusCode: 0 },
    { ...valid, outcome: "failed", code: "AUTH_FAILED\n" },
    { ...valid, outcome: "failed", code: "UNREGISTERED_TEST_CODE" },
  ])
    expect(() => writeServerEvent(invalid, sink)).toThrow("日志字段不合法");
  expect(sink).not.toHaveBeenCalled();
});

it.each([
  ["info", "logout", true],
  ["warn", "logout", false],
  ["warn", "auth_rejected", true],
  ["error", "auth_rejected", false],
  ["error", "absolute_timeout", false],
] as const)(
  "%s 级别处理会话结束原因 %s（输出 %s）",
  (level, reason, visible) => {
    const sink = vi.fn();
    writeServerEvent(
      {
        event: "session_end",
        sessionTraceId,
        instanceId: "instanceA",
        account: "alice",
        reason,
      },
      sink,
      { BZT_LOG_LEVEL: level },
    );
    expect(sink).toHaveBeenCalledTimes(visible ? 1 : 0);
  },
);

it("默认将结构化日志输出到 stderr", () => {
  const write = vi.spyOn(stderr, "write").mockReturnValue(true);
  try {
    writeHttpLog({ ...baseEvent, pathTemplate: "/index.php" });
    expect(write).toHaveBeenCalledExactlyOnceWith(
      '{"method":"GET","pathTemplate":"/index.php","status":200,"durationMs":1}\n',
    );
  } finally {
    write.mockRestore();
  }
});

it.each([
  "/api.php/v1/tokens",
  "/api.php/v1/products/{id}/plans",
  "/api.php/v2/company/browse",
])("允许受控路径模板 %s", (pathTemplate) => {
  const sink = vi.fn();
  writeHttpLog({ ...baseEvent, pathTemplate }, sink);
  expect(sink).toHaveBeenCalledOnce();
  assertNoSensitiveData(sink.mock.calls);
});

it.each([
  "/index.php?",
  "/api.php/v1/stories/29",
  "/api.php/v1/stories/{29}",
  "/api.php/v2/story/view#tab",
  "/api.php/v2/story/{password}",
  "/api.php/v2/api-key/hidden",
  "/api.php/v2/bearer/hidden",
  "/api.php/v2/story/view=secret",
  "/api.php/v1/tokens/more",
  "/api.php/v2/story/a8d4fa71ec2d4913e40cd3216789abcd",
  "/api.php/v1/stories/%32%39",
  "/api.php/v1/stories/..",
  "/api.php/v1/stories/{id}\n",
  "/api.php/v1/stories/tab\tspace",
  "/api.php/v1/stories/end\0",
  "https://fixture.example.test/api.php/v1/stories/{id}",
])("S01 拒绝不安全的路径模板 %j", (pathTemplate) => {
  const sink = vi.fn();
  expect(() => writeHttpLog({ ...baseEvent, pathTemplate }, sink)).toThrow(
    "日志字段不合法",
  );
  expect(sink).not.toHaveBeenCalled();
});

it.each(["debug", "  DEBUG  "])(
  "S01 %s 也只输出白名单，忽略正文、头、错误原文和其他字段",
  (level) => {
    const password = "offline-password-example";
    const token = "offline-opaque-credential";
    const sink = vi.fn();
    writeHttpLog(
      {
        ...baseEvent,
        pathTemplate: "/api.php/v2/stories",
        status: 0,
        body: { password },
        response: { token },
        headers: { Token: token },
        error: new Error(password),
      },
      sink,
      { BZT_LOG_LEVEL: level },
    );
    expect(sink).toHaveBeenCalledExactlyOnceWith(
      '{"method":"GET","pathTemplate":"/api.php/v2/stories","status":0,"durationMs":1}\n',
    );
    assertNoSensitiveData(sink.mock.calls, [password, token]);
  },
);

it.each([
  ["info", 200, true],
  ["warn", 200, false],
  ["warn", 401, true],
  ["error", 401, false],
  ["error", 503, true],
  ["error", 0, true],
  ["  WARN  ", 200, false],
  ["WaRn", 401, true],
  ["  ERROR  ", 401, false],
  ["typo", 200, true],
] as const)("%s 级别处理 HTTP 状态 %i（输出 %s）", (level, status, visible) => {
  const sink = vi.fn();
  writeHttpLog(
    { ...baseEvent, pathTemplate: "/api.php/v2/stories", status },
    sink,
    { BZT_LOG_LEVEL: level },
  );
  expect(sink).toHaveBeenCalledTimes(visible ? 1 : 0);
});

it("S01 日志 opId 兼容 op_ + ULID 并拒绝非法格式或含凭据文本", () => {
  const sink = vi.fn<(line: string) => void>();
  const opId = "op_01J9Z000000000000000000000";
  writeHttpLog(
    { ...baseEvent, method: "POST", pathTemplate: "/api.php/v2/stories", opId },
    sink,
  );
  expect(sink).toHaveBeenCalledExactlyOnceWith(
    `{"method":"POST","pathTemplate":"/api.php/v2/stories","status":200,"durationMs":1,"opId":"${opId}"}\n`,
  );

  for (const invalid of [
    "op_short",
    "op_01J9Z00000000000000000000I",
    "op_01J9Z00000000000000000000L",
    "op_01J9Z00000000000000000000O",
    "op_01J9Z00000000000000000000U",
    "op_01j9z000000000000000000000",
    "op_password00000000000000000",
  ]) {
    expect(() =>
      writeHttpLog(
        {
          ...baseEvent,
          method: "POST",
          pathTemplate: "/api.php/v2/stories",
          opId: invalid,
        },
        sink,
      ),
    ).toThrow("日志字段不合法");
  }
});
