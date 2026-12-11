import { expect, it, vi } from "vitest";
import { BztError } from "../../src/core/errors.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { createPortalSnapshots } from "../../src/services/portal-snapshots.ts";

const clock = () => 1000;

it("O-11 权限拒绝清理报告、需求和目录缓存，保留永久操作授权", async () => {
  const store = openLocalStore({
    baseUrl: "http://local.test",
    account: "dev",
    clock,
    dbPath: ":memory:",
  });
  try {
    const snapshots = createPortalSnapshots(
      store.cache,
      clock,
      async () => [],
      { disableReportCache: true },
    );
    const keys = [
      "portal-report-v1:test",
      "story:42",
      "stories:29",
      "resolve_context:month:{}",
    ];
    for (const key of keys) store.cache.set(key, "cached", 1000);
    store.cache.setPermanent("portal-op-grant-v1:test", "grant");
    const denied = new BztError("PERMISSION_DENIED", "权限已撤销");
    await expect(
      snapshots.read("RD", "get_my_work", {}, "sync", async () => {
        throw denied;
      }),
    ).rejects.toBe(denied);
    for (const key of keys) expect(store.cache.get(key)).toBeUndefined();
    expect(store.cache.get("portal-op-grant-v1:test")).toBe("grant");
    expect(snapshots.aclVersion()).toBe(1);
    snapshots.invalidate();
    expect(snapshots.aclVersion()).toBe(2);
  } finally {
    store.close();
  }
});

it("O-11 临时 SQLite 锁不阻止其他清理，意外存储错误会向上传播", () => {
  const failure = new Error("broken store");
  const storage = {
    get: () => undefined,
    set: () => {},
    pruneExpired: () => 0,
    trimPrefix: vi
      .fn()
      .mockImplementationOnce(() => {
        throw new BztError("INVALID_INPUT", "SQLite busy", { errcode: 261 });
      })
      .mockImplementationOnce(() => {
        throw failure;
      }),
  };
  const snapshots = createPortalSnapshots(storage, clock, async () => []);
  expect(() => snapshots.invalidate()).toThrow(failure);
  expect(storage.trimPrefix).toHaveBeenCalledTimes(2);
  expect(snapshots.aclVersion()).toBe(1);
});

it("O-11 淘汰失败后禁用报表缓存并改为实时读取", async () => {
  const storage = {
    get: vi.fn(() =>
      JSON.stringify({
        savedAt: 0,
        report: { ok: true, completeness: "complete" },
      }),
    ),
    set: vi.fn(),
    delete: vi.fn(() => {
      throw new Error("broken delete");
    }),
    pruneExpired: () => 0,
    trimPrefix: vi.fn(),
  };
  const snapshots = createPortalSnapshots(
    storage,
    () => 8 * 24 * 60 * 60 * 1000,
    async () => [],
  );
  const first = vi.fn(async () => ({ ok: true, completeness: "complete" }));
  await snapshots.read("RD", "get_my_work", {}, "sync", first);
  expect(first).toHaveBeenCalledTimes(1);
  expect(storage.get).toHaveBeenCalledTimes(1);
  expect(storage.set).not.toHaveBeenCalled();
  const second = vi.fn(async () => ({ ok: true, completeness: "complete" }));
  await snapshots.read("RD", "get_my_work", {}, "sync", second);
  expect(second).toHaveBeenCalledTimes(1);
  expect(storage.get).toHaveBeenCalledTimes(1);
});

it("O-11 权限失效后拦截在途报表，普通数据缺口仍可返回", async () => {
  const storage = {
    get: () => undefined,
    set: vi.fn(),
    pruneExpired: () => 0,
    trimPrefix: vi.fn(),
  };
  const partial = {
    ok: true,
    completeness: "partial",
    gaps: [{ reason: "分页未读完整。" }],
  };
  const direct = createPortalSnapshots(storage, clock, async () => [], {
    disableReportCache: true,
  });
  await expect(
    direct.read("RD", "get_my_work", {}, "sync", async () => partial),
  ).resolves.toBe(partial);
  expect(direct.aclVersion()).toBe(0);

  const cached = createPortalSnapshots(storage, clock, async () => []);
  const pending = Promise.withResolvers<unknown>();
  const reading = cached.read(
    "RD",
    "get_my_work",
    {},
    "sync",
    () => pending.promise,
  );
  const denied = new BztError("AUTH_FAILED", "会话失效");
  await expect(
    cached.read("QA", "get_my_work", {}, "sync", async () => {
      throw denied;
    }),
  ).rejects.toBe(denied);
  pending.resolve({ ok: true, completeness: "complete" });
  await expect(reading).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(storage.set).not.toHaveBeenCalled();
  expect(cached.aclVersion()).toBe(1);
});
