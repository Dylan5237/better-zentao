import { describe, expect, it, vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { getTaskDetail, listExecutionTasks } from "../../src/api/task.ts";
import { createPartitionedReadPool } from "../../src/core/http-policy.ts";

const baseUrl = "https://zentao.invalid";
const account = "offline-account";
const instanceHash = "a".repeat(64);
const logSink = () => {};

function client(
  fetcher: typeof fetch,
  clock = () => 100,
  readPool?: ReturnType<typeof createPartitionedReadPool>,
) {
  vi.stubGlobal("fetch", fetcher);
  return createZentaoReadClient({
    baseUrl,
    account,
    token: "offline-token",
    clock,
    logSink,
    instanceHash,
    readPool,
  });
}

describe("任务读取轮次边界", () => {
  it("过期、取消或撤权时不派发任务详情", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = client(fetcher);
    try {
      await expect(
        getTaskDetail(api, 31, { roundDeadline: 100 }),
      ).rejects.toMatchObject({ code: "ZENTAO_TIMEOUT" });
      await expect(
        getTaskDetail(api, 31, { isAuthorized: () => false }),
      ).rejects.toMatchObject({ code: "AUTH_FAILED" });
      const abort = AbortSignal.abort(new Error("offline cancel"));
      await expect(getTaskDetail(api, 31, { signal: abort })).rejects.toBe(
        abort.reason,
      );
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("排队取消释放等待名额，轮次中止传入实际读取", async () => {
    const pool = createPartitionedReadPool({
      perInstanceLimit: 1,
      perUserLimit: 1,
      authReserve: 1,
      maxQueueSize: 1,
    });
    const slot = Promise.withResolvers<void>();
    const occupied = pool.withReadSlot(
      { instanceHash, account },
      () => slot.promise,
    );
    const dispatched = Promise.withResolvers<AbortSignal | undefined>();
    const fetcher = vi.fn<typeof fetch>(async (_url, req) => {
      dispatched.resolve(req?.signal ?? undefined);
      return new Promise(() => {});
    });
    const api = client(fetcher, () => 100, pool);
    try {
      const queuedAbort = new AbortController();
      const queued = getTaskDetail(api, 31, { signal: queuedAbort.signal });
      await Promise.resolve();
      await Promise.resolve();
      queuedAbort.abort(new Error("cancel queued"));
      await expect(queued).rejects.toThrow("cancel queued");
      expect(fetcher).not.toHaveBeenCalled();

      const requestAbort = new AbortController();
      const reading = getTaskDetail(api, 32, { signal: requestAbort.signal });
      slot.resolve();
      await occupied;
      const wireSignal = await dispatched.promise;
      requestAbort.abort(new Error("cancel in flight"));
      await expect(reading).rejects.toThrow("cancel in flight");
      expect(wireSignal?.aborted).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      slot.resolve();
      vi.unstubAllGlobals();
    }
  });

  it("轮次分页上限和元数据漂移返回不完整", async () => {
    const minimal = {
      id: 31,
      name: "离线事项",
      status: "wait",
      execution: 7,
      story: 0,
      parent: 0,
      isParent: false,
      type: "devel",
      mode: "",
      estStarted: "",
      deadline: "",
      estimate: 0,
      consumed: 0,
      left: 0,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        Response.json({
          tasks: Array.from({ length: 100 }, (_, index) => ({
            ...minimal,
            id: index + 1,
          })),
          total: 101,
          page: 1,
          limit: 100,
        }),
      )
      .mockImplementationOnce(async () =>
        Response.json({ tasks: [], total: 0, page: 2, limit: 100 }),
      );
    const api = client(fetcher);
    try {
      const bounded = await listExecutionTasks(api, 7, "all", {
        maxPages: 1,
        roundDeadline: 1000,
      });
      expect(bounded.truncated).toBe(true);
      expect(bounded.items).toHaveLength(100);
      await expect(
        listExecutionTasks(api, 7, "all", { maxPages: 50 }),
      ).resolves.toEqual({ truncated: true, items: [] });
      expect(fetcher).toHaveBeenCalledTimes(2);
      await expect(
        listExecutionTasks(api, 7, "all", { maxPages: 51 }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("轮次取消后，共享复核确认令牌失效仍撤销会话", async () => {
    const probeStarted = Promise.withResolvers<void>();
    const probeReply = Promise.withResolvers<Response>();
    const revoked = Promise.withResolvers<void>();
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/user")) {
        probeStarted.resolve();
        return probeReply.promise;
      }
      return new Response(null, { status: 401 });
    });
    vi.stubGlobal("fetch", fetcher);
    const api = createZentaoReadClient({
      baseUrl,
      account,
      token: "offline-token",
      clock: () => 100,
      logSink,
      onAuthFailed: revoked.resolve,
    });
    try {
      const abort = new AbortController();
      const reading = getTaskDetail(api, 31, { signal: abort.signal });
      await probeStarted.promise;
      abort.abort(new Error("round cancelled"));
      await expect(reading).rejects.toThrow("round cancelled");
      probeReply.resolve(new Response(null, { status: 401 }));
      await revoked.promise;
      await expect(getTaskDetail(api, 32)).rejects.toMatchObject({
        code: "AUTH_FAILED",
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      probeReply.resolve(new Response(null, { status: 401 }));
      vi.unstubAllGlobals();
    }
  });
});
