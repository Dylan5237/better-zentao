import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createZentaoHttp,
  exchangeZentaoToken,
} from "../../src/api/internal/http.ts";
import { BztError } from "../../src/core/errors.ts";
import {
  createPartitionedReadPool,
  type PartitionedReadPool,
} from "../../src/core/http-policy.ts";
import * as tokenQueue from "../../src/core/token-queue.ts";
import { withZentaoWriteAuthorization } from "../../src/api/internal/write-authorization.ts";
import { withReadCache } from "../../src/core/read-cache.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const baseUrl = "https://instance-a.example.test/zentao";
const account = "acct_fixture";
const profile = {
  id: 1,
  account,
  realname: "Fixture",
  dept: null,
  role: null,
};
const password = "synthetic-login-example";
const token = "synthetic-opaque-token-example";
const clock = () => 1_700_000_000_000;
const tokenUrl = `${baseUrl}/api.php/v1/tokens`;
const story = {
  pathTemplate: "/api.php/v1/stories/{id}",
  params: { id: 101 },
};
const writeStory = {
  method: "POST" as const,
  pathTemplate: "/api.php/v2/stories",
  body: { title: "离线测试需求" },
};
const storyDto = z.object({ id: z.int().positive() });
const unexpectedFetch = vi.fn<typeof fetch>(() => {
  throw new Error("离线测试误用了全局 fetch");
});

beforeEach(() => {
  unexpectedFetch.mockClear();
  vi.stubGlobal("fetch", unexpectedFetch);
});

afterEach(() => {
  try {
    expect(unexpectedFetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

function exchange(fetch: typeof globalThis.fetch) {
  return exchangeZentaoToken({ baseUrl, account, password, clock, fetch });
}

function tokenClient(fetch: typeof globalThis.fetch) {
  return createZentaoHttp({ baseUrl, account, token, clock, fetch });
}

function unauthorized() {
  return new Response(null, { status: 401 });
}

function row() {
  return Response.json({ id: 102 }, { status: 201 });
}

describe("SRV-SEC-02 一次性登录换取禅道 Token", () => {
  it("只发送一次登录 POST，仅返回 Token", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ token, extra: "fixture" }, { status: 201 }),
      );
    await expect(exchange(send)).resolves.toEqual({ token });
    expect(send).toHaveBeenCalledTimes(1);
    const request = send.mock.calls[0]?.[1];
    expect(String(send.mock.calls[0]?.[0])).toBe(tokenUrl);
    expect(request).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(request?.headers).has("Token")).toBe(false);
    expect(JSON.parse(String(request?.body))).toEqual({ account, password });
  });

  it.each([
    ["401", unauthorized],
    ["空 Token", () => Response.json({ token: "" }, { status: 201 })],
    [
      "非法 Token",
      () => Response.json({ token: `\n${token}` }, { status: 201 }),
    ],
  ])("%s 立即以 AUTH_FAILED 拒绝", async (_name, response) => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(response());
    const pending = exchange(send);
    await expect(pending).rejects.toMatchObject({
      name: "BztError",
      code: "AUTH_FAILED",
    });
    await pending.catch((error: unknown) =>
      assertNoSensitiveData(error, [password, token]),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("拒绝上游重定向，不向 Location 发送登录凭据", async () => {
    const redirectUrl = "https://redirect.example.test/api.php/v1/tokens";
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { Location: redirectUrl } }),
      );
    await expect(exchange(send)).rejects.toMatchObject({ name: "BztError" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]?.[0])).toBe(tokenUrl);
    expect(send.mock.calls[0]?.[1]?.redirect).toBe("error");
  });
});

describe("SRV-LIFE-02 / SRV-OP-04 Token-only HTTP", () => {
  it("直接携带 Token 读写业务，不发登录请求", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 101 }))
      .mockResolvedValueOnce(Response.json({ id: 102 }, { status: 201 }));
    const http = tokenClient(send);

    await expect(http.read(story, storyDto)).resolves.toEqual({ id: 101 });
    await expect(http.write(writeStory, storyDto)).resolves.toEqual({
      status: "accepted",
      data: { id: 102 },
    });
    expect(
      send.mock.calls.map(([url, init]) => [
        String(url),
        init?.method,
        new Headers(init?.headers).get("Token"),
      ]),
    ).toEqual([
      [`${baseUrl}/api.php/v1/stories/101`, "GET", token],
      [`${baseUrl}/api.php/v2/stories`, "POST", token],
    ]);
  });

  it("同一 Token 的上游读取串行发送，不并发进入禅道", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<() => void> = [];
    const send = vi.fn<typeof fetch>(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => gates.push(resolve));
      inFlight -= 1;
      return Response.json({ id: 101 });
    });
    const http = tokenClient(send);
    const reads = [101, 102, 103].map((id) =>
      http.read({ ...story, params: { id } }, storyDto),
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(maxInFlight).toBe(1);
    gates.shift()?.();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(maxInFlight).toBe(1);
    gates.shift()?.();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    gates.shift()?.();
    await expect(Promise.all(reads)).resolves.toEqual([
      { id: 101 },
      { id: 101 },
      { id: 101 },
    ]);
    expect(maxInFlight).toBe(1);
  });

  it("相同 Token 的重复 GET 合并为一次上游请求", async () => {
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>(() => gate.promise);
    const http = tokenClient(send);
    const first = http.read(story, storyDto);
    const second = http.read(story, storyDto);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    gate.resolve(Response.json({ id: 101 }));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { id: 101 },
      { id: 101 },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("P1-04 同一调用内不保留已完成的响应或未投影字段", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 101, extra: "fixture" }))
      .mockResolvedValueOnce(Response.json({ id: 102 }));
    const http = tokenClient(send);
    await withReadCache(async () => {
      await expect(http.read(story, storyDto)).resolves.toEqual({ id: 101 });
      await expect(
        http.read(story, storyDto.extend({ extra: z.string().optional() })),
      ).resolves.toEqual({ id: 102 });
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("P1-04 HTTP 200 业务失败不污染下一次读取", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ result: "fail", extra: "fixture" }),
      )
      .mockResolvedValueOnce(Response.json({ id: 102 }));
    const http = tokenClient(send);
    await withReadCache(async () => {
      await expect(http.read(story, storyDto)).rejects.toMatchObject({
        code: "ZENTAO_BUSINESS_ERROR",
      });
      await expect(http.read(story, storyDto)).resolves.toEqual({ id: 102 });
    });
  });

  it("P1-04 同名账号的不同实例、新旧会话和不同客户端各自发送", async () => {
    let id = 0;
    const send = vi.fn<typeof fetch>(async () => Response.json({ id: ++id }));
    await withReadCache(async () => {
      for (const [index, client] of [
        tokenClient(send),
        createZentaoHttp({
          baseUrl: "https://instance-b.example.test",
          account,
          token,
          clock,
          fetch: send,
        }),
        createZentaoHttp({
          baseUrl,
          account,
          token: "new-fixture",
          clock,
          fetch: send,
        }),
        tokenClient(send),
      ].entries()) {
        await expect(client.read(story, storyDto)).resolves.toEqual({
          id: index + 1,
        });
      }
    });
  });

  it("P1-04 发送槽位键不含明文凭据", async () => {
    const slots = vi.spyOn(tokenQueue, "withSharedTokenSlot");
    try {
      await tokenClient(async () => row()).read(story, storyDto);
      expect(slots).toHaveBeenCalledTimes(1);
      expect(slots.mock.calls[0]?.[0]).not.toContain(token);
    } finally {
      slots.mockRestore();
    }
  });

  it.each(["viewer", "write", "separate"] as const)(
    "P1-04 %s 不加入旧的在途读取",
    async (mode) => {
      let id = 0;
      const send = vi.fn<typeof fetch>(async () => Response.json({ id: ++id }));
      const http = tokenClient(send);
      const read = () =>
        http.read(
          mode === "viewer" ? { pathTemplate: "/api.php/v1/user" } : story,
          storyDto,
        );
      const first = mode === "separate" ? withReadCache(read) : read();
      const next =
        mode === "write"
          ? withZentaoWriteAuthorization(() => {}, read)
          : mode === "separate"
            ? withReadCache(read)
            : read();
      await expect(Promise.all([first, next])).resolves.toEqual([
        { id: 1 },
        { id: 2 },
      ]);
    },
  );

  it("P1-04 同一业务调用内仅合并在途读取", async () => {
    let id = 0;
    const http = tokenClient(async () => Response.json({ id: ++id }));
    const read = () => http.read(story, storyDto);
    await withReadCache(async () => {
      await expect(Promise.all([read(), read()])).resolves.toEqual([
        { id: 1 },
        { id: 1 },
      ]);
      await expect(read()).resolves.toEqual({ id: 2 });
    });
  });

  it("P1-04 写前回调嵌套普通读取仍逐次发送", async () => {
    let id = 0;
    const http = tokenClient(async () => Response.json({ id: ++id }));
    const read = () => http.read(story, storyDto);
    const result = await http.write(
      {
        ...writeStory,
        beforeSend: () =>
          withReadCache(async () => {
            await expect(Promise.all([read(), read()])).resolves.toEqual([
              { id: 1 },
              { id: 2 },
            ]);
          }),
      },
      storyDto,
    );
    expect(result).toEqual({ status: "accepted", data: { id: 3 } });
  });

  it("写入通过初始校验并在 Token 队列等待期间撤权，不再发出上游写请求", async () => {
    let revoked = false;
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>((input) =>
      String(input).includes("/stories/")
        ? gate.promise
        : Promise.resolve(row()),
    );
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      isRevoked: () => revoked,
    });
    // 占住该 Token 的队列：一个尚未返回的读取。
    const read = http
      .read({ ...story, isAuthorized: () => !revoked }, storyDto)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    // beforeSend 在初始撤销/授权校验与会话读取之后才调用：
    // 它被调用即证明写入已通过初始校验。
    const initialChecksPassed = Promise.withResolvers<void>();
    const beforeSend = vi.fn(async () => {
      initialChecksPassed.resolve();
    });
    const writing = http.write({ ...writeStory, beforeSend }, storyDto);
    const write = writing.catch((error: unknown) => error);
    await initialChecksPassed.promise;
    expect(beforeSend).toHaveBeenCalledTimes(1);

    // 证明写入处于等待阶段：尚未发出写请求，且写入 promise 未落定。
    const writeFetches = () =>
      send.mock.calls.filter(([, init]) => init?.method === "POST").length;
    let writeSettled = false;
    void writing.then(
      () => {
        writeSettled = true;
      },
      () => {
        writeSettled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).toHaveBeenCalledTimes(1);
    expect(writeFetches()).toBe(0);
    expect(writeSettled).toBe(false);

    // 等待期间撤权，随后释放队列。
    revoked = true;
    gate.resolve(Response.json({ id: 101 }));
    const [readResult, writeResult] = await Promise.all([read, write]);
    expect(readResult).toMatchObject({ code: "AUTH_FAILED" });
    expect(writeResult).toMatchObject({
      code: "AUTH_FAILED",
      details: { phase: "pre_send" },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(writeFetches()).toBe(0);
  });

  it.each([true, false])(
    "CR-020 同一个 Token 的排队请求不占住其他读取通道的实例额度（合并=%s）",
    async (shared) => {
      const readPool = createPartitionedReadPool({
        perInstanceLimit: 2,
        perUserLimit: 2,
        authReserve: 1,
      });
      const pending = Promise.withResolvers<void>();
      const started: number[] = [];
      const send = vi.fn<typeof fetch>(async (input) => {
        const id = Number(new URL(String(input)).pathname.split("/").at(-1));
        started.push(id);
        if (id === 101) await pending.promise;
        return Response.json({ id });
      });
      const client = (token: string) =>
        createZentaoHttp({
          pooledReads: true,
          baseUrl,
          clock,
          account,
          token,
          readPool,
          instanceHash: "one",
          fetch: send,
          logSink: () => {},
        });
      const first = client(token),
        same = client(token),
        other = client(token + "-2");
      async function run() {
        const active = first.read(story, storyDto);
        await vi.waitFor(() => expect(started).toEqual([101]));
        const queued = same.read({ ...story, params: { id: 102 } }, storyDto);
        const free = other.read({ ...story, params: { id: 103 } }, storyDto);
        try {
          await vi.waitFor(() => expect(started).toEqual([101, 103]));
        } finally {
          pending.resolve();
          await Promise.all([active, queued, free]);
        }
        expect(started).toEqual([101, 103, 102]);
      }
      if (shared) await withReadCache(run);
      else await run();
    },
  );

  it("不同客户端使用同一 Token 时也串行发送", async () => {
    const gate = Promise.withResolvers<Response>();
    const sendA = vi.fn<typeof fetch>(() => gate.promise);
    const sendB = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(Response.json({ id: 101 })));
    const httpA = tokenClient(sendA);
    const httpB = tokenClient(sendB);
    const first = httpA.read(story, storyDto);
    await vi.waitFor(() => expect(sendA).toHaveBeenCalledTimes(1));
    const second = httpB.read({ ...story, params: { id: 102 } }, storyDto);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendB).not.toHaveBeenCalled();
    gate.resolve(Response.json({ id: 101 }));
    await expect(first).resolves.toEqual({ id: 101 });
    await expect(second).resolves.toEqual({ id: 101 });
    expect(sendA).toHaveBeenCalledTimes(1);
    expect(sendB).toHaveBeenCalledTimes(1);
  });

  it("GET 合并的共享发送不因单个调用方取消而中断", async () => {
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>(() => gate.promise);
    const http = tokenClient(send);
    const controller = new AbortController();
    const first = http
      .read({ ...story, signal: controller.signal }, storyDto)
      .catch((error: unknown) => error);
    const second = http.read(story, storyDto);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    controller.abort();
    gate.resolve(Response.json({ id: 101 }));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ name: "AbortError" });
    expect(secondResult).toEqual({ id: 101 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["首位调用方撤权", "authorization", { code: "AUTH_FAILED" }, undefined],
    ["首位调用方过期", "deadline", { code: "ZENTAO_TIMEOUT" }, undefined],
    ["首位调用方取消", "cancellation", { name: "AbortError" }, undefined],
    [
      "首位调用方撤权且次位过期",
      "authorization",
      { code: "AUTH_FAILED" },
      "deadline",
    ],
    [
      "首位调用方过期且次位撤权",
      "deadline",
      { code: "ZENTAO_TIMEOUT" },
      "authorization",
    ],
  ] as const)(
    "共享 GET 等待 Token 槽位时%s",
    async (_name, firstChange, firstError, secondChange) => {
      const holder = Promise.withResolvers<Response>();
      const slotTaken = Promise.withResolvers<void>();
      const send = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(() => {
          slotTaken.resolve();
          return holder.promise;
        })
        .mockImplementation(async () => Response.json({ id: 101 }));
      let now = clock();
      let authorizationChanged = false;
      const deadline = now + 60_000;
      const controller = new AbortController();
      const http = createZentaoHttp({
        baseUrl,
        account,
        token,
        clock: () => now,
        fetch: send,
        readPool: createPartitionedReadPool({
          perInstanceLimit: 4,
          perUserLimit: 4,
          authReserve: 1,
        }),
        instanceHash: "a".repeat(64),
      });
      const active = http.read({ ...story, params: { id: 102 } }, storyDto);
      await slotTaken.promise;
      const firstReady = Promise.withResolvers<void>();
      const first = http
        .read(
          {
            ...story,
            isAuthorized: () =>
              !authorizationChanged || firstChange !== "authorization",
            roundDeadline: firstChange === "deadline" ? deadline : undefined,
            signal: controller.signal,
          },
          storyDto,
          { observeSession: () => firstReady.resolve() },
        )
        .catch((error: unknown) => error);
      await firstReady.promise;
      const secondReady = Promise.withResolvers<void>();
      const second = http
        .read(
          {
            ...story,
            isAuthorized: () =>
              !authorizationChanged || secondChange !== "authorization",
            roundDeadline: secondChange === "deadline" ? deadline : undefined,
          },
          storyDto,
          {
            observeSession: () => secondReady.resolve(),
          },
        )
        .catch((error: unknown) => error);
      await secondReady.promise;

      try {
        expect(send).toHaveBeenCalledTimes(1);
        authorizationChanged = true;
        if (firstChange === "deadline" || secondChange === "deadline")
          now = deadline;
        if (firstChange === "cancellation") controller.abort();
      } finally {
        holder.resolve(row());
      }

      const [, firstResult, secondResult] = await Promise.all([
        active,
        first,
        second,
      ]);
      expect(firstResult).toMatchObject(firstError);
      if (secondChange) {
        expect(send).toHaveBeenCalledTimes(1);
        expect(secondResult).toMatchObject({
          code: secondChange === "deadline" ? "ZENTAO_TIMEOUT" : "AUTH_FAILED",
        });
      } else {
        expect(secondResult).toEqual({ status: 200, body: { id: 101 } });
        expect(send).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("共享读取的迟到响应不越过撤销与轮次截止", async () => {
    let revoked = false;
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>().mockImplementation(() => gate.promise);
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      isRevoked: () => revoked,
    });
    // 没有调用方取消信号、也没有 isAuthorized：仅靠会话撤销状态。
    const reading = http.read(story, storyDto).catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    revoked = true;
    gate.resolve(Response.json({ id: 101 }));
    await expect(reading).resolves.toMatchObject({ code: "AUTH_FAILED" });

    let now = 1_000;
    const late = Promise.withResolvers<Response>();
    const slow = vi.fn<typeof fetch>().mockImplementation(() => late.promise);
    const bounded = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock: () => now,
      fetch: slow,
    });
    const deadline = bounded
      .read({ ...story, roundDeadline: 1_100 }, storyDto)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    now = 1_101;
    late.resolve(Response.json({ id: 101 }));
    await expect(deadline).resolves.toMatchObject({
      code: "ZENTAO_TIMEOUT",
    });
  });

  it("共享读取按各等待方自己的轮次截止，先到方的截止不中止他人的读取", async () => {
    let now = 1_700_000_000_000;
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>().mockImplementation(() => gate.promise);
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock: () => now,
      fetch: send,
    });
    const short = http
      .read({ ...story, roundDeadline: now + 150 }, storyDto)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const long = http.read(story, storyDto).catch((error: unknown) => error);
    now += 200;
    await expect(short).resolves.toMatchObject({ code: "ZENTAO_TIMEOUT" });
    let settled = false;
    void long.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    gate.resolve(Response.json({ id: 101 }));
    await expect(long).resolves.toEqual({ id: 101 });
  });

  it("共享读取的迟到响应不绕过各等待方自己的授权状态", async () => {
    let revoked = false;
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>().mockImplementation(() => gate.promise);
    const http = tokenClient(send);
    const denied = http
      .read({ ...story, isAuthorized: () => !revoked }, storyDto)
      .catch((error: unknown) => error);
    const allowed = http.read(story, storyDto).catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    revoked = true;
    gate.resolve(Response.json({ id: 101 }));
    const [deniedResult, allowedResult] = await Promise.all([denied, allowed]);
    expect(deniedResult).toMatchObject({ code: "AUTH_FAILED" });
    expect(allowedResult).toEqual({ id: 101 });
  });

  it("401 复核排队期间撤权，迟到复核结果不再放行读取", async () => {
    let revoked = false;
    const probeGate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/api.php/v1/stories/101"))
        return new Response(null, { status: 401 });
      if (path.endsWith("/api.php/v1/user")) return probeGate.promise;
      throw new Error("离线测试收到未定义的请求。");
    });
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      isRevoked: () => revoked,
    });
    const reading = http
      .read({ ...story, isAuthorized: () => !revoked }, storyDto)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    revoked = true;
    probeGate.resolve(Response.json(profile));
    await expect(reading).resolves.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("最后一个等待方取消后，新调用方重新发起读取而不加入已中止的请求", async () => {
    const firstGate = Promise.withResolvers<Response>();
    const secondGate = Promise.withResolvers<Response>();
    const send = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => firstGate.promise)
      .mockImplementationOnce(() => secondGate.promise);
    const http = tokenClient(send);
    const controller = new AbortController();
    const cancelled = http
      .read({ ...story, signal: controller.signal }, storyDto)
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(cancelled).resolves.toBeTruthy();
    const fresh = http.read(story, storyDto);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    firstGate.resolve(Response.json({ id: 999 }));
    secondGate.resolve(Response.json({ id: 101 }));
    await expect(fresh).resolves.toEqual({ id: 101 });
  });

  it("同一业务调用内重复读取不绕过撤销检查", async () => {
    let revoked = false;
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: 101 }));
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      isRevoked: () => revoked,
    });
    const request = { ...story, isAuthorized: () => !revoked };
    await withReadCache(async () => {
      await http.read(request, storyDto);
      revoked = true;
      await expect(http.read(request, storyDto)).rejects.toMatchObject({
        code: "AUTH_FAILED",
      });
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("合并的重复读取在撤销后不交付迟到响应", async () => {
    const gate = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>(() => gate.promise);
    let revoked = false;
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      isRevoked: () => revoked,
    });
    const request = { ...story, isAuthorized: () => !revoked };
    const first = http.read(request, storyDto);
    const second = http.read(request, storyDto);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    revoked = true;
    gate.resolve(Response.json({ id: 101 }));
    await expect(first).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(second).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("读取 401 但 /user 复核仍有效时按单对象拒绝，不撤销 Token", async () => {
    const onAuthFailed = vi.fn();
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json({ profile }))
      .mockResolvedValueOnce(Response.json({ id: 101 }));
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      onAuthFailed,
    });

    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(onAuthFailed).not.toHaveBeenCalled();
    await expect(http.read(story, storyDto)).resolves.toEqual({ id: 101 });
    expect(
      send.mock.calls.map(([url, init]) => [
        String(url),
        init?.method,
        new Headers(init?.headers).get("Token"),
      ]),
    ).toEqual([
      [`${baseUrl}/api.php/v1/stories/101`, "GET", token],
      [`${baseUrl}/api.php/v1/user`, "GET", token],
      [`${baseUrl}/api.php/v1/stories/101`, "GET", token],
    ]);
  });

  it("读取 401 且 /user 复核也 401 时撤销 Token，不重登或再次使用该 Token", async () => {
    const onAuthFailed = vi.fn();
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => unauthorized());
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      onAuthFailed,
    });

    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(onAuthFailed).toHaveBeenCalledTimes(1);
    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[1]?.[0])).toBe(`${baseUrl}/api.php/v1/user`);
  });

  it("读取 401 后复核得到他人身份时撤销 Token", async () => {
    const onAuthFailed = vi.fn();
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(
        Response.json({ profile: { ...profile, account: "acct_other" } }),
      );
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      onAuthFailed,
    });

    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(onAuthFailed).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["空正文", () => new Response(null, { status: 204 }), "ZENTAO_UNAVAILABLE"],
    [
      "业务失败",
      () => Response.json({ result: "fail", message: "denied", profile }),
      "ZENTAO_UNAVAILABLE",
    ],
    [
      "端点拒绝访问",
      () => new Response(null, { status: 403 }),
      "ZENTAO_UNAVAILABLE",
    ],
    ["HTTP 超时", () => new Response(null, { status: 408 }), "ZENTAO_TIMEOUT"],
  ] as const)(
    "读取 401 后复核遇到%s时拒绝读取并保留 Token",
    async (_name, response, code) => {
      const onAuthFailed = vi.fn();
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(unauthorized())
        .mockResolvedValueOnce(response())
        .mockResolvedValueOnce(Response.json({ id: 101 }));
      const http = createZentaoHttp({
        baseUrl,
        account,
        token,
        clock,
        fetch: send,
        onAuthFailed,
      });

      await expect(http.read(story, storyDto)).rejects.toMatchObject({
        code,
        retryable: true,
      });
      expect(onAuthFailed).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(2);
      await expect(http.read(story, storyDto)).resolves.toEqual({ id: 101 });
    },
  );

  it("复核因认证队列满未派发时拒绝读取但保留会话", async () => {
    const onAuthFailed = vi.fn();
    let viewerCalls = 0;
    const send = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/api.php/v1/user")) viewerCalls += 1;
      return unauthorized();
    });
    const pool = {
      withReadSlot: async (
        request: { priority?: "auth" },
        work: () => Promise<unknown>,
      ) => {
        if (request.priority === "auth")
          throw new BztError("ZENTAO_UNAVAILABLE", "认证队列已满。");
        return work();
      },
    } as unknown as PartitionedReadPool;
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      readPool: pool,
      instanceHash: "a".repeat(64),
      onAuthFailed,
    });

    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "ZENTAO_UNAVAILABLE",
    });
    expect(viewerCalls).toBe(0);
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  it("复核超时保留 Token", async () => {
    const onAuthFailed = vi.fn();
    const pending = Promise.withResolvers<Response>();
    const send = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/api.php/v1/user")) return pending.promise;
      return unauthorized();
    });
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      env: { ZENTAO_TIMEOUT_MS: "5" },
      onAuthFailed,
    });

    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "ZENTAO_TIMEOUT",
      retryable: true,
    });
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  it("并发 401 共用一次 /user 复核并走认证保留通道", async () => {
    const probe = Promise.withResolvers<Response>();
    let viewerCalls = 0;
    let storyCalls = 0;
    const send = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/api.php/v1/user")) {
        viewerCalls += 1;
        return probe.promise;
      }
      storyCalls += 1;
      return unauthorized();
    });
    const pool = createPartitionedReadPool({
      perInstanceLimit: 4,
      perUserLimit: 4,
      authReserve: 1,
    });
    const withReadSlot = vi.spyOn(pool, "withReadSlot");
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      readPool: pool,
      instanceHash: "a".repeat(64),
    });

    const pending = [0, 1, 2, 3].map((index) =>
      http
        .read({ ...story, params: { id: 101 + index } }, storyDto)
        .catch((error: unknown) => error),
    );
    await vi.waitFor(() => {
      expect(storyCalls).toBe(4);
      expect(viewerCalls).toBe(1);
    });
    probe.resolve(Response.json({ profile }));
    const results = await Promise.all(pending);
    expect(viewerCalls).toBe(1);
    expect(
      withReadSlot.mock.calls.filter(
        ([request]) => request.priority === "auth",
      ),
    ).toHaveLength(1);
    expect(
      results.every(
        (result) =>
          typeof result === "object" &&
          result !== null &&
          "code" in result &&
          result.code === "PERMISSION_DENIED",
      ),
    ).toBe(true);
  });

  it("复核排队期间会话撤销后不再发送 /user", async () => {
    const gate = Promise.withResolvers<void>();
    const authQueued = Promise.withResolvers<void>();
    let revoked = false;
    let viewerCalls = 0;
    const send = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/api.php/v1/user")) {
        viewerCalls += 1;
        return Response.json({ profile });
      }
      return unauthorized();
    });
    const onAuthFailed = vi.fn();
    const pool = {
      withReadSlot: async (
        request: { priority?: "auth" },
        work: () => Promise<unknown>,
      ) => {
        if (request.priority === "auth") {
          authQueued.resolve();
          await gate.promise;
        }
        return work();
      },
    } as unknown as PartitionedReadPool;
    const http = createZentaoHttp({
      baseUrl,
      account,
      token,
      clock,
      fetch: send,
      readPool: pool,
      instanceHash: "a".repeat(64),
      isRevoked: () => revoked,
      onAuthFailed,
    });

    const pending = http.read(story, storyDto).catch((error: unknown) => error);
    await authQueued.promise;
    revoked = true;
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ code: "AUTH_FAILED" });
    expect(viewerCalls).toBe(0);
    expect(onAuthFailed).not.toHaveBeenCalled();
  });

  it.each(["会话撤销", "客户端撤销"] as const)(
    "401 复核取得认证名额后等待 Token 槽位，%s后不派发 /user",
    async (mode) => {
      const readStarted = Promise.withResolvers<void>();
      const readResponse = Promise.withResolvers<Response>();
      const holderStarted = Promise.withResolvers<void>();
      const holderResponse = Promise.withResolvers<Response>();
      const authQueued = Promise.withResolvers<void>();
      const send = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(() => {
          readStarted.resolve();
          return readResponse.promise;
        })
        .mockImplementationOnce(() => {
          holderStarted.resolve();
          return holderResponse.promise;
        })
        .mockImplementation(async () => Response.json({ profile }));
      let revoked = false;
      const onAuthFailed = vi.fn();
      const logSink = vi.fn<(line: string) => void>();
      const pool = createPartitionedReadPool({
        perInstanceLimit: 4,
        perUserLimit: 4,
        authReserve: 1,
      });
      const withReadSlot = pool.withReadSlot;
      const readPool: PartitionedReadPool = {
        withReadSlot: (request, run) =>
          withReadSlot(request, () => {
            const result = run();
            if (request.priority === "auth") authQueued.resolve();
            return result;
          }),
      };
      const http = createZentaoHttp({
        baseUrl,
        account,
        token,
        clock,
        fetch: send,
        readPool,
        instanceHash: "a".repeat(64),
        isRevoked: mode === "会话撤销" ? () => revoked : undefined,
        onAuthFailed,
        logSink,
        sessionTraceId: "st_abcdefghijklmnopqrstuv",
      });

      const failed = http
        .read(story, storyDto)
        .catch((error: unknown) => error);
      await readStarted.promise;
      const holderReady = Promise.withResolvers<void>();
      const holder = tokenClient(send).read(
        { ...story, params: { id: 102 } },
        storyDto,
        {
          observeSession: () => holderReady.resolve(),
        },
      );
      await holderReady.promise;
      readResponse.resolve(unauthorized());
      await Promise.all([holderStarted.promise, authQueued.promise]);
      try {
        expect(send).toHaveBeenCalledTimes(2);
        if (mode === "客户端撤销") http.revoke();
        else revoked = true;
      } finally {
        holderResponse.resolve(row());
      }

      const [failedResult] = await Promise.all([failed, holder]);
      expect(failedResult).toMatchObject({ code: "AUTH_FAILED" });
      expect(send.mock.calls.map(([url]) => String(url))).toEqual([
        `${baseUrl}/api.php/v1/stories/101`,
        `${baseUrl}/api.php/v1/stories/102`,
      ]);
      expect(onAuthFailed).not.toHaveBeenCalled();
      expect(logSink).toHaveBeenCalledWith(
        expect.stringContaining('"probeDispatched":false'),
      );
    },
  );

  it("身份复核请求自身 401 时不再次复核，直接撤销 Token", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => unauthorized());
    const http = tokenClient(send);

    await expect(
      http.read({ pathTemplate: "/api.php/v1/user" }, storyDto),
    ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("已失效 Token 的写请求在派发前返回 pre_send", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => unauthorized());
    const http = tokenClient(send);
    await expect(http.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });

    await expect(http.write(writeStory, storyDto)).rejects.toMatchObject({
      name: "BztError",
      code: "AUTH_FAILED",
      details: { phase: "pre_send" },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(send.mock.calls[1]?.[1]?.method).toBe("GET");
  });

  it("业务写请求收到 401 返回 post_send，且只派发一次", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => unauthorized());
    const http = tokenClient(send);

    await expect(http.write(writeStory, storyDto)).rejects.toMatchObject({
      name: "BztError",
      code: "AUTH_FAILED",
      details: { phase: "post_send" },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]?.[0])).toBe(
      `${baseUrl}/api.php/v2/stories`,
    );
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get("Token")).toBe(
      token,
    );
  });

  it("原密码模式换 Token 时失败也标记为 pre_send", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(unauthorized());
    const http = createZentaoHttp({
      baseUrl,
      account,
      password,
      clock,
      fetch: send,
    });

    await expect(http.write(writeStory, storyDto)).rejects.toMatchObject({
      name: "BztError",
      code: "AUTH_FAILED",
      details: { phase: "pre_send" },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0]?.[0])).toBe(tokenUrl);
  });
});

const poolOptions = { perInstanceLimit: 2, perUserLimit: 1, authReserve: 1 };

describe("SRV-CONC-02 分区读取并发池", () => {
  it("各实例和账号有独立额度，A 饱和时 B 的普通读和认证仍能完成", async () => {
    const pool = createPartitionedReadPool(poolOptions);
    const blocked = Promise.withResolvers<void>();
    const slow = vi.fn(() => blocked.promise);
    const queuedUser = vi.fn(async () => "same-user");
    const queuedInstance = vi.fn(async () => "same-instance");
    const a1 = { instanceHash: "instance-a", account: "acct_a" };
    const a2 = { instanceHash: "instance-a", account: "acct_b" };
    const a3 = { instanceHash: "instance-a", account: "acct_c" };
    const b1 = { instanceHash: "instance-b", account: "acct_a" };
    const work: Promise<unknown>[] = [pool.withReadSlot(a1, slow)];
    try {
      await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
      work.push(pool.withReadSlot(a1, queuedUser), pool.withReadSlot(a2, slow));
      await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(2));
      const instanceWork = pool.withReadSlot(a3, queuedInstance);
      const otherRead = vi.fn(async () => "read");
      const otherAuth = vi.fn(async () => "auth");
      work.push(
        instanceWork,
        pool.withReadSlot(b1, otherRead),
        pool.withReadSlot({ ...b1, priority: "auth" }, otherAuth),
      );
      await vi.waitFor(() => {
        expect(otherRead).toHaveBeenCalledOnce();
        expect(otherAuth).toHaveBeenCalledOnce();
      });
      expect(queuedUser).not.toHaveBeenCalled();
      expect(queuedInstance).not.toHaveBeenCalled();
    } finally {
      blocked.resolve();
      await Promise.allSettled(work);
    }
    expect(await Promise.all(work)).toEqual([
      undefined,
      "same-user",
      undefined,
      "same-instance",
      "read",
      "auth",
    ]);
  });

  it("同实例的普通读取用满两个槽位时仍保留认证槽位", async () => {
    const pool = createPartitionedReadPool(poolOptions);
    const blocked = Promise.withResolvers<void>();
    const slow = vi.fn(() => blocked.promise);
    const auth = vi.fn(async () => "token");
    const a1 = { instanceHash: "instance-a", account: "acct_a" };
    const a2 = { instanceHash: "instance-a", account: "acct_b" };
    const work: Promise<unknown>[] = [
      pool.withReadSlot(a1, slow),
      pool.withReadSlot(a2, slow),
    ];
    try {
      await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(2));
      work.push(pool.withReadSlot({ ...a1, priority: "auth" }, auth));
      await vi.waitFor(() => expect(auth).toHaveBeenCalledOnce());
    } finally {
      blocked.resolve();
      await Promise.allSettled(work);
    }
    expect(await Promise.all(work)).toEqual([undefined, undefined, "token"]);
  });

  it("Gate C P1-5 换 Token 超时及时中止，读池等待队列超限立即拒绝", async () => {
    const hanging = vi.fn<typeof fetch>(() => new Promise(() => {}));
    await expect(
      exchangeZentaoToken({
        baseUrl: "https://zentao.example.test/",
        account: "acct_a",
        password: "synthetic-password",
        clock,
        env: { ZENTAO_TIMEOUT_MS: "50" },
        fetch: hanging,
      }),
    ).rejects.toMatchObject({ code: "ZENTAO_TIMEOUT" });

    const pool = createPartitionedReadPool({
      ...poolOptions,
      perInstanceLimit: 1,
      perUserLimit: 1,
      maxQueueSize: 1,
    });
    const blocked = Promise.withResolvers<void>();
    const active = pool.withReadSlot(
      { instanceHash: "instance-a", account: "acct_a" },
      () => blocked.promise,
    );
    const queued = pool.withReadSlot(
      { instanceHash: "instance-a", account: "acct_a" },
      async () => "ok",
    );
    try {
      await expect(
        pool.withReadSlot(
          { instanceHash: "instance-a", account: "acct_a" },
          async () => "overflow",
        ),
      ).rejects.toMatchObject({ code: "ZENTAO_UNAVAILABLE" });
    } finally {
      blocked.resolve();
      await Promise.allSettled([active, queued]);
    }
  });

  it("Gate C P1-1 等待实例写锁期间撤销会话后不发送写入，且后续读写均失败", async () => {
    const holder = Promise.withResolvers<Response>();
    const fetchA = vi.fn<typeof fetch>(() => holder.promise);
    const fetchB = vi.fn<typeof fetch>(async () =>
      Response.json({ id: 202 }, { status: 201 }),
    );
    let revoked = false;
    const httpA = createZentaoHttp({
      baseUrl,
      account: "acct_a",
      token,
      clock,
      fetch: fetchA,
    });
    const httpB = createZentaoHttp({
      baseUrl,
      account: "acct_b",
      token,
      clock,
      fetch: fetchB,
      isRevoked: () => revoked,
    });

    const firstWrite = httpA.write(writeStory, storyDto);
    await vi.waitFor(() => expect(fetchA).toHaveBeenCalledOnce());
    const secondWrite = httpB.write(writeStory, storyDto).catch((err) => err);
    revoked = true;
    httpB.revoke();
    holder.resolve(Response.json({ id: 101 }, { status: 201 }));

    await expect(firstWrite).resolves.toEqual({
      status: "accepted",
      data: { id: 101 },
    });
    expect(await secondWrite).toMatchObject({
      code: "AUTH_FAILED",
      details: { phase: "pre_send" },
    });
    await expect(httpB.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(fetchB).not.toHaveBeenCalled();

    // 独立验证 revoke() 自身已清除客户端持有的 Token（即使未提供 isRevoked 回调）
    const fetchC = vi.fn<typeof fetch>(async () =>
      Response.json({ id: 303 }, { status: 201 }),
    );
    const httpC = createZentaoHttp({
      baseUrl,
      account: "acct_c",
      token,
      clock,
      fetch: fetchC,
    });
    httpC.revoke();
    await expect(httpC.read(story, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    await expect(httpC.write(writeStory, storyDto)).rejects.toMatchObject({
      code: "AUTH_FAILED",
      details: { phase: "pre_send" },
    });
    expect(fetchC).not.toHaveBeenCalled();
  });
});
