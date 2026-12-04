import { afterEach, expect, it, vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { updateTaskDeadline } from "../../src/api/task-deadline-write.ts";

const task = {
  id: 33,
  execution: 7,
  product: 29,
  module: 4,
  story: 0,
  parent: 0,
  isParent: false,
  name: "工作项",
  type: "devel",
  mode: "single",
  status: "doing",
  assignedTo: "alice",
  deadline: "2026-12-08",
  estStarted: "2026-12-01",
  estimate: 3,
  left: 2,
  consumed: 1,
  deleted: false,
  team: [],
  children: [],
};
const input = {
  taskId: 33,
  expectedOldDeadline: "2026-12-08",
  newDeadline: "2026-12-09",
  reason: "等待环境",
  requestId: "offline-request-a",
};
const allow = () => {};
afterEach(() => vi.unstubAllGlobals());
function client(get: object = task, putStatus = 200, update: object = {}) {
  let sent = false;
  const fetcher = vi.fn<typeof fetch>(async (_url, options) => {
    if (options?.method === "PUT") {
      sent = true;
      return Response.json({ id: 33 }, { status: putStatus });
    }
    return Response.json(
      sent ? { ...get, deadline: input.newDeadline, ...update } : get,
    );
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    fetcher,
    client: createZentaoReadClient({
      baseUrl: "https://zentao.invalid",
      account: "alice",
      token: "offline-token",
      clock: () => 100,
      logSink: () => {},
    }),
  };
}

it("默认能力未验证，零派发", async () => {
  const fx = client();
  await expect(updateTaskDeadline(fx.client, input)).rejects.toMatchObject({
    code: "CAPABILITY_UNVERIFIED",
  });
  expect(fx.fetcher).not.toHaveBeenCalled();
});

it("合法空状态只允许读取，不能提交改期", async () => {
  const fx = client({ ...task, status: "" });
  await expect(
    updateTaskDeadline(fx.client, input, { capabilityGuard: allow }),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  expect(fx.fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "GET",
  ]);
});

it("仅发送 deadline 并立刻回读核对", async () => {
  const fx = client();
  expect(
    await updateTaskDeadline(fx.client, input, { capabilityGuard: allow }),
  ).toMatchObject({ state: "confirmed" });
  expect(fx.fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "GET",
    "PUT",
    "GET",
  ]);
  expect(fx.fetcher.mock.calls[1]?.[1]?.body).toBe('{"deadline":"2026-12-09"}');
});

it("PUT 后回读显示任务已删除时保留未知结果", async () => {
  const fx = client(task, 200, { deleted: true });
  await expect(
    updateTaskDeadline(fx.client, input, { capabilityGuard: allow }),
  ).resolves.toEqual({ state: "unknown" });
  expect(fx.fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "GET",
    "PUT",
    "GET",
  ]);
});

it.each([
  { mode: "multi" },
  { mode: "linear" },
  { status: "done" },
  { left: 0 },
  { deleted: true },
  { assignedTo: "other" },
  { isParent: true },
  { team: [{ account: "alice" }] },
])("拒绝不符合写条件的任务 %j", async (fields) => {
  const fx = client({ ...task, ...fields });
  await expect(
    updateTaskDeadline(fx.client, input, { capabilityGuard: allow }),
  ).rejects.toThrow();
  expect(fx.fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "GET",
  ]);
});

it("旧日期冲突返回 PLAN_STALE，写后其他字段变化保留 unknown", async () => {
  const stale = client();
  await expect(
    updateTaskDeadline(
      stale.client,
      { ...input, expectedOldDeadline: "2026-12-07" },
      { capabilityGuard: allow },
    ),
  ).rejects.toMatchObject({ code: "PLAN_STALE" });
  const changed = client(task, 200, { estimate: 6 });
  expect(
    await updateTaskDeadline(changed.client, input, { capabilityGuard: allow }),
  ).toEqual({ state: "unknown" });
  const denied = client(task, 400);
  expect(
    await updateTaskDeadline(denied.client, input, { capabilityGuard: allow }),
  ).toEqual({ state: "failed" });
  const staleEdit = client();
  await expect(
    updateTaskDeadline(
      staleEdit.client,
      { ...input, expectedLastEditedDate: 1 },
      { capabilityGuard: allow },
    ),
  ).rejects.toMatchObject({ code: "PLAN_STALE" });
  const upstreamConflict = client(task, 409);
  await expect(
    updateTaskDeadline(upstreamConflict.client, input, {
      capabilityGuard: allow,
    }),
  ).rejects.toMatchObject({ code: "PLAN_STALE" });
});
