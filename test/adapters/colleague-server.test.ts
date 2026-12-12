import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startColleaguePage } from "../../src/adapters/colleague/server.ts";
import { PortalError } from "../../src/adapters/colleague/client.ts";

function connection() {
  return {
    login: vi.fn(async () => ({
      initial: "action" as const,
      month: "2026-12",
    })),
    read: vi.fn(async () => ({
      month: "2026-12",
      asOf: "2026-12-01T00:00:00Z",
      group: "action" as const,
      partial: false,
      items: [],
    })),
    logout: vi.fn(async () => true),
  };
}
let client: ReturnType<typeof connection>;
let app: Awaited<ReturnType<typeof startColleaguePage>>;
let origin: string;
let launch: string;
let key = "";
let now = 0;
const assets = {
  html: "<!doctype html>",
  style: "body{}",
  script: "export {};",
};
const signIn = { account: "viewer", password: "sample-only" };
async function post(
  path: string,
  body: unknown = {},
  extra: Record<string, string> = {},
) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "X-Bzt-Window": key,
      ...extra,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
async function claim() {
  const response = await post("/window", {}, { "X-Bzt-Window": launch });
  expect(response.status).toBe(200);
  key = response.body.key;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(key).not.toBe(launch);
}
beforeEach(async () => {
  now = 0;
  key = "";
  client = connection();
  app = await startColleaguePage({ client, assets, clock: () => now });
  const url = new URL(app.launchUrl);
  origin = url.origin;
  launch = url.hash.slice("#launch=".length);
});
afterEach(async () => {
  await app.close();
});
describe("AC-019-2 · 仅限已领取的本机窗口", () => {
  it("只绑定回环，禁止嵌套、缓存和目录穿越", async () => {
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    for (const path of ["/", "/today.css", "/today.js"]) {
      const res = await fetch(origin + path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
      expect(res.headers.get("Content-Security-Policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(await res.text()).not.toContain(launch);
    }
    expect((await fetch(origin + "/package.json")).status).toBe(404);
  });
  it("启动凭证只能领取一次，其他窗口不能提交、读取或退出", async () => {
    expect((await post("/login", signIn)).status).toBe(403);
    await claim();
    expect((await post("/window", {}, { "X-Bzt-Window": launch })).status).toBe(
      403,
    );
    for (const path of ["/login", "/read", "/logout", "/close"]) {
      expect((await post(path, {}, { "X-Bzt-Window": launch })).status).toBe(
        403,
      );
      expect(
        (await post(path, {}, { Origin: "https://foreign.example.test" }))
          .status,
      ).toBe(403);
      expect(
        (await post(path, {}, { "Content-Type": "text/plain" })).status,
      ).toBe(403);
    }
    expect(client.login).not.toHaveBeenCalled();
    expect(client.read).not.toHaveBeenCalled();
    expect(client.logout).not.toHaveBeenCalled();
  });
  it("拒绝更改目标、指派对象、工具或已读选项", async () => {
    await claim();
    expect(
      (
        await post("/login", {
          ...signIn,
          origin: "https://foreign.example.test",
        })
      ).status,
    ).toBe(400);
    expect((await post("/login", signIn)).status).toBe(200);
    expect((await post("/login", signIn)).status).toBe(403);
    for (const body of [
      { group: "action", tool: "create_story" },
      { group: "new" },
      { group: "raised", who: "other" },
      { group: "action", markSeen: true },
    ]) {
      expect((await post("/read", body)).status).toBe(400);
    }
    expect((await post("/api/call", {})).status).toBe(404);
    expect((await post("/read", { group: "action" })).status).toBe(200);
    expect(client.read).toHaveBeenCalledExactlyOnceWith("action", undefined);
    expect(
      (await post("/read", { group: "action", month: "2026-00" })).status,
    ).toBe(400);
    expect(
      (await post("/read", { group: "action", month: "2026-11" })).status,
    ).toBe(200);
    expect(client.read).toHaveBeenLastCalledWith("action", "2026-11");
    expect((await post("/logout")).body).toEqual({ ok: true });
    expect((await post("/read", { group: "action" })).status).toBe(401);
    expect(client.logout).toHaveBeenCalledTimes(1);
  });
  it("超时后清除身份、旧窗口不能继续发请求", async () => {
    await claim();
    await post("/login", signIn);
    now = 16 * 60000;
    expect((await post("/read", { group: "action" })).status).toBe(401);
    expect(client.read).not.toHaveBeenCalled();
    expect(client.logout).toHaveBeenCalledOnce();
  });
  it("错误仅返回受限代码，不转发身份或后端消息", async () => {
    await claim();
    client.login.mockRejectedValueOnce(new Error("private"));
    expect((await post("/login", signIn)).body).toEqual({
      code: "ZENTAO_UNAVAILABLE",
    });
    await post("/login", signIn);
    client.read.mockRejectedValueOnce(new PortalError("PERMISSION_DENIED"));
    const res = await post("/read", { group: "action" });
    expect(res).toEqual({ status: 403, body: { code: "PERMISSION_DENIED" } });
    expect((await post("/read", { group: "action" })).status).toBe(401);
  });
  it("双击只发一次，退出后迟到的结果被丢弃", async () => {
    await claim();
    await post("/login", signIn);
    const original = await client.read();
    client.read.mockClear();
    let finish: (value: typeof original) => void = () => {};
    client.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const read = post("/read", { group: "action" });
    await vi.waitFor(() => expect(client.read).toHaveBeenCalledOnce());
    expect((await post("/read", { group: "action" })).status).toBe(409);
    await post("/logout");
    finish(original);
    expect((await read).status).toBe(401);
  });
});
