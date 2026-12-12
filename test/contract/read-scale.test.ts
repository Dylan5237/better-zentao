import { expect, it, vi } from "vitest";
import { listPlanStories } from "../../src/api/plan.ts";
import { getStoryDetail } from "../../src/api/story.ts";
import { listExecutionTasks } from "../../src/api/task.ts";
import * as plans from "../../src/core/dto/plan.ts";
import * as stories from "../../src/core/dto/story.ts";
import * as tasks from "../../src/core/dto/task.ts";
import { mockReadClient } from "./read-fixture.ts";

it("CR-020 同一客户端复用校验器，每次读取仍核验新响应", async () => {
  const detail = vi.spyOn(stories, "storyDetailDtoFor");
  const execution = vi.spyOn(tasks, "taskDtoFor");
  const plan = vi.spyOn(plans, "planStoryPageDtoFor");
  let revision = 0;
  const { client, fetch } = mockReadClient((url) => {
    if (url.pathname.endsWith("/tasks"))
      return Response.json({ tasks: [], total: 0 });
    if (url.pathname.endsWith("/view"))
      return Response.json({
        plan: {
          id: Number(url.searchParams.get("planID")),
          product: 29,
          deleted: false,
        },
        planStories: [],
      });
    return Response.json({
      id: Number(url.pathname.split("/").at(-1)),
      product: 29,
      type: "story",
      title: String(++revision),
      status: "active",
    });
  });
  try {
    const [storyCount, executionCount, planCount] = [580, 164, 128] as const;
    for (let id = 1; id <= storyCount; id++) {
      const row = await getStoryDetail(client, id);
      expect(row.title).toBe(String(id));
    }
    for (let id = 1; id <= executionCount; id++)
      await listExecutionTasks(client, id);
    for (let id = 1; id <= planCount; id++)
      await listPlanStories(client, { id, product: 29 });
    expect(fetch).toHaveBeenCalledTimes(
      1 + storyCount + executionCount + planCount,
    );
    expect([
      detail.mock.calls.length,
      execution.mock.calls.length,
      plan.mock.calls.length,
    ]).toEqual([1, 1, 1]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("CR-020 同一编号重新投影，普通任务页不能替代严格分页校验", async () => {
  let revision = 0;
  const { client } = mockReadClient((url) =>
    Response.json(
      url.pathname.endsWith("/tasks")
        ? { tasks: [], total: 0, page: 2 }
        : {
            id: 1,
            product: 29,
            type: "story",
            status: "active",
            title: String(++revision),
          },
    ),
  );
  expect((await getStoryDetail(client, 1)).title).toBe("1");
  expect((await getStoryDetail(client, 1)).title).toBe("2");
  expect((await listExecutionTasks(client, 1)).truncated).toBe(false);
  expect(
    (await listExecutionTasks(client, 1, "all", { maxPages: 1 })).truncated,
  ).toBe(true);
});
