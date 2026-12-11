import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createZentaoReadClient } from "../../src/api/client.ts";
import {
  getReadClient,
  revokeReadClient,
} from "../../src/api/internal/read-client.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";

const baseUrl = "https://pool.example.test/zentao";
const dto = z.object({ id: z.int().positive() });
const story = (id: number) => ({
  pathTemplate: "/api.php/v1/stories/{id}",
  params: { id },
});

afterEach(() => vi.unstubAllGlobals());

function setup(tokens?: readonly string[]) {
  const inFlight = new Map<string, number>();
  const peaks = new Map<string, number>();
  const usedByToken = new Map<string, Set<number>>();
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const token = new Headers(init?.headers).get("Token") ?? "";
    const id = Number(new URL(String(input)).pathname.split("/").at(-1));
    inFlight.set(token, (inFlight.get(token) ?? 0) + 1);
    peaks.set(token, Math.max(peaks.get(token) ?? 0, inFlight.get(token) ?? 0));
    usedByToken.set(token, (usedByToken.get(token) ?? new Set()).add(id));
    // 模拟上游耗时：若同一 Token 的请求并发进入，这里会观察到在途数大于 1。
    await new Promise((resolve) => setTimeout(resolve, 8));
    inFlight.set(token, (inFlight.get(token) ?? 1) - 1);
    return Response.json({ id });
  });
  vi.stubGlobal("fetch", send);
  const client = createZentaoReadClient({
    baseUrl,
    account: "acct_fixture",
    token: "token-a",
    ...(tokens ? { tokens } : {}),
    clock: () => 0,
    logSink: () => {},
  });
  const read = (id: number) => getReadClient(client).http.read(story(id), dto);
  return { client, send, peaks, usedByToken, read };
}

it("读取池：相同请求固定路由到同一 Token，不同请求分散到多个 Token，每个 Token 始终串行", async () => {
  const { peaks, usedByToken, read } = setup(["token-b", "token-c"]);
  const ids = [1, 2, 3, 4, 5, 6];
  // 相同请求重复一次：由 HTTP 层合并或排队到同一 Token。
  const results = await Promise.all([...ids.map(read), read(1), read(4)]);
  expect(results.map(({ id }) => id)).toEqual([...ids, 1, 4]);
  const used = [...usedByToken.keys()];
  expect(used).toHaveLength(3);
  for (const token of used) expect(peaks.get(token)).toBeLessThanOrEqual(1);
  // 同一请求只经过一个 Token；全部请求分散到各 Token。
  for (const id of [1, 4])
    expect([...usedByToken.values()].filter((set) => set.has(id))).toHaveLength(
      1,
    );
  expect([...usedByToken.values()].flatMap((set) => [...set]).sort()).toEqual(
    ids,
  );
});

it("未提供读取池时行为与单 Token 完全一致", async () => {
  const { usedByToken, read } = setup();
  await Promise.all([1, 2, 3].map(read));
  expect([...usedByToken.keys()]).toEqual(["token-a"]);
});

it("重复的额外 Token 不重复建通道", async () => {
  const { usedByToken, read } = setup(["token-a", "token-a"]);
  await Promise.all([1, 2, 3].map(read));
  expect([...usedByToken.keys()]).toEqual(["token-a"]);
});

it("撤销客户端后读取池不再发送请求", async () => {
  const { client, send, read } = setup(["token-b"]);
  revokeReadClient(client);
  await expect(read(1)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  expect(send).not.toHaveBeenCalled();
});

it("tokensPerSession 默认为 1，上限为 4", () => {
  const base = {
    externalOrigin: "https://portal.example.test",
    dataDir: "/tmp/bzt",
    instances: {
      primary: {
        name: "x",
        baseUrl: "https://z.example.test",
        teamConfigPath: "/tmp/t.json",
      },
    },
  };
  expect(serverConfigSchema.parse(base).http.tokensPerSession).toBe(1);
  expect(
    serverConfigSchema.parse({ ...base, http: { tokensPerSession: 4 } }).http
      .tokensPerSession,
  ).toBe(4);
  expect(
    serverConfigSchema.safeParse({ ...base, http: { tokensPerSession: 5 } })
      .success,
  ).toBe(false);
});
