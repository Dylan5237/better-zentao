import { afterEach, expect, it, vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { getProbeWriteRoute } from "../../src/api/internal/probe-transport.ts";
import { getTaskEfforts } from "../../src/api/task.ts";

const target = { productId: 29, id: 71 };
const realStarted = "2027-01-15 13:00:00";

afterEach(() => vi.unstubAllGlobals());

it("22.6 任务探查走原厂动作路由并拒绝凭空生成工时或完成事实", () => {
  for (const action of ["task.start", "task.restart"] as const) {
    expect(() => getProbeWriteRoute({ ...target, action, body: {} })).toThrow();
    expect(() =>
      getProbeWriteRoute({
        ...target,
        action,
        body: { realStarted, assignedTo: "fixture", consumed: 1, left: 0 },
      }),
    ).toThrow();
    expect(
      getProbeWriteRoute({
        ...target,
        action,
        body: { realStarted, assignedTo: "fixture", consumed: 1, left: 2 },
      }),
    ).toBe(`POST /api.php/v1/tasks/71/${action.slice(5)}`);
  }
  expect(() =>
    getProbeWriteRoute({
      ...target,
      action: "task.activate",
      body: { status: "wait" },
    }),
  ).toThrow();
  expect(
    getProbeWriteRoute({
      ...target,
      action: "task.assign",
      executionId: 315,
      body: { assignedTo: "fixture" },
    }),
  ).toBe("POST /api.php/v2/task/assignTo?executionID=315&taskID=71");
  const effort = { date: "2027-01-15", consumed: 0.5, work: "合成工时" };
  expect(() =>
    getProbeWriteRoute({
      ...target,
      action: "task.recordEffort",
      body: { ...effort, left: 0 },
    }),
  ).toThrow();
  expect(
    getProbeWriteRoute({
      ...target,
      action: "task.recordEffort",
      body: { ...effort, left: 1 },
    }),
  ).toBe("POST /api.php/v1/tasks/71/estimate");
});

it("22.6 工时从单独 estimate 端点回读，核对对象及投影后的字段", async () => {
  const response = {
    effort: {
      25: {
        id: "25",
        objectID: "71",
        objectType: "task",
        account: "fixture",
        date: "2027-01-15",
        consumed: "0.50",
        left: "1.25",
        work: "合成工时",
        deleted: "0",
        password: "fixture-private",
      },
    },
    users: { fixture: { password: "fixture-private-directory" } },
  };
  const calls = vi.fn<typeof fetch>();
  calls.mockResolvedValueOnce(Response.json(response));
  calls.mockResolvedValueOnce(
    Response.json({
      effort: { 25: { ...response.effort[25], objectID: 72 } },
    }),
  );
  calls.mockResolvedValueOnce(Response.json({ effort: {} }));
  vi.stubGlobal("fetch", calls);
  const client = createZentaoReadClient({
    baseUrl: "https://fixture.invalid/",
    account: "fixture",
    token: "synthetic",
    clock: () => 1_800_000_000_000,
    logSink: () => {},
  });
  const entries = await getTaskEfforts(client, 71);
  expect(entries).toEqual([
    {
      id: 25,
      account: "fixture",
      date: "2027-01-15",
      consumed: 0.5,
      left: 1.25,
      work: "合成工时",
    },
  ]);
  expect(String(calls.mock.calls[0]?.[0])).toBe(
    "https://fixture.invalid/api.php/v1/tasks/71/estimate",
  );
  await expect(getTaskEfforts(client, 71)).rejects.toMatchObject({
    code: "ZENTAO_SCHEMA_MISMATCH",
  });
  await expect(getTaskEfforts(client, 71)).resolves.toEqual([]);
});
