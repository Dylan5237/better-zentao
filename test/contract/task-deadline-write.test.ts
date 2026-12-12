import { afterEach, expect, it, vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { assertSanitizedJson } from "../../src/api/internal/fixture-sensitivity.ts";
import {
  commentTask,
  updateTaskDeadline,
} from "../../src/api/task-deadline-write.ts";
import { taskDetailDtoFor } from "../../src/core/dto/task.ts";
import { BztError } from "../../src/core/errors.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import { readFixture } from "./read-fixture.ts";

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

it("实采 #5274 回读通过脱敏扫描并保留截止日期、缺省产品和备注动作", () => {
  const fixture = readFixture("task-detail.5274");
  assertSanitizedJson(fixture);
  assertNoSensitiveData(fixture);
  const detail = taskDetailDtoFor("Asia/Shanghai").parse(fixture.body);
  expect(detail).toMatchObject({ id: 5274, deadline: "2026-12-10" });
  expect(detail).not.toHaveProperty("product");
  expect(detail.actions).toEqual(
    expect.arrayContaining([expect.objectContaining({ action: "commented" })]),
  );
});

it.each([true, false])(
  "备注回执不明时只确认新增的同人同文动作 (%s)",
  async (applied) => {
    const fx = client();
    let dispatched = false;
    const previous = {
      id: 120,
      action: "commented",
      actor: "alice",
      date: "2026-12-08 09:00:00",
      comment: input.reason,
    };
    fx.fetcher.mockImplementation(async (url, init) => {
      if (init?.method === "POST") {
        dispatched = true;
        expect(new URL(String(url)).search).toBe(
          "?objectType=task&objectID=33",
        );
        expect(init.body).toBe(JSON.stringify({ comment: input.reason }));
        // 禅道可能已应用写入，但响应缺少动作编号。
        return Response.json({ status: "success" });
      }
      const actions =
        dispatched && applied
          ? [previous, { ...previous, id: 121 }]
          : [previous];
      if (new URL(String(url)).pathname === "/api.php/v2/task/view")
        return Response.json({ task, actions });
      return Response.json({
        ...task,
        actions: actions.map((action) => ({ ...action, actor: "显示名" })),
      });
    });
    await expect(
      commentTask(fx.client, task.id, input.reason, {
        instanceVersion: "22.6",
      }),
    ).resolves.toEqual(
      applied ? { state: "confirmed", actionId: 121 } : { state: "unknown" },
    );
    expect(
      fx.fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
  },
);

it.each([
  {
    name: "注入门禁拒绝",
    options: {
      capabilityGuard: () => {
        throw new BztError("CAPABILITY_UNVERIFIED", "夹具能力门禁拒绝。");
      },
    },
  },
  { name: "实例版本低于 22.6", options: { instanceVersion: "22.5" } },
])("$name 时零派发", async ({ options }) => {
  const fx = client();
  await expect(
    updateTaskDeadline(fx.client, input, options),
  ).rejects.toMatchObject({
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

it("默认采用 22.6 已验证配方，仅发送 deadline 并立刻回读核对", async () => {
  const fx = client();
  expect(await updateTaskDeadline(fx.client, input)).toMatchObject({
    state: "confirmed",
  });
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
