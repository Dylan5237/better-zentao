import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { getStoryDetail } from "../../src/api/story.ts";
import {
  getTaskActionAccounts,
  listExecutionTasks,
  verifiedTaskActions,
} from "../../src/api/task.ts";
import {
  createScopedCollectorClient,
  revokeZentaoReadClient,
} from "../../src/api/client.ts";
import { listExecutions } from "../../src/api/execution.ts";
import { taskDetailDtoFor } from "../../src/core/dto/task.ts";
import {
  deadlineTask,
  deadlineAction,
} from "../helpers/task-deadline-fixture.ts";
import { mockReadClient } from "./read-fixture.ts";

// 同一个隔离账号在原生 v1/v2 需求与任务详情的对应动作，经 sanitize-fixture 后成对保留。
const action = z.object({
  id: z.number(),
  action: z.string(),
  date: z.string(),
  actor: z.string(),
  comment: z.string(),
});
const [display, canonical, taskDisplay, taskCanonical] = z
  .tuple([action, action, action, action])
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          "../fixtures/isolated-22.6/action-identities.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
const story = {
  id: 11,
  product: 1,
  type: "story",
  category: "feature",
  title: "关联",
  status: "active",
};

const task = taskDetailDtoFor("Asia/Shanghai").parse({
  ...deadlineTask(),
  actions: [deadlineAction(127, "2026-12-08", "2026-12-09", "显示名")],
});
it.each(["错执行", "其他任务", "错产品", "错动作", "缺作者", "拒绝", "正确"])(
  "CR-020 改期只采信同一原生任务动作的账号 %s",
  async (reason) => {
    const { client } = mockReadClient(() =>
      Response.json(
        {
          task: {
            ...deadlineTask(),
            id: reason === "其他任务" ? 32 : 31,
            execution: reason === "错执行" ? 8 : 7,
            product: reason === "错产品" ? 30 : 29,
          },
          actions: [
            {
              ...deadlineAction(
                127,
                "2026-12-08",
                "2026-12-09",
                reason === "缺作者" ? "" : "alice",
              ),
              action: reason === "错动作" ? "commented" : "edited",
            },
          ],
        },
        { status: reason === "拒绝" ? 403 : 200 },
      ),
    );
    const result = verifiedTaskActions(client, task, {}, 126);
    if (reason === "正确") {
      expect((await result).actions[0]?.actor).toBe("alice");
      expect(task.actions[0]?.actor).toBe("显示名");
    } else
      await expect(result).rejects.toMatchObject({
        code:
          reason === "拒绝" ? "PERMISSION_DENIED" : "ZENTAO_SCHEMA_MISMATCH",
      });
  },
);
it("CR-020 水位前的任务历史不补读也不重新发送", async () => {
  const { client, fetch } = mockReadClient(() =>
    Response.json({}, { status: 403 }),
  );
  expect(await verifiedTaskActions(client, task, {}, 127)).toBe(task);
  expect(fetch).not.toHaveBeenCalled();
});

it("CR-020 采集会话按当前项目、执行与任务授权核实账号，撤权后不再请求", async () => {
  const { client, fetch } = mockReadClient((url) => {
    if (url.pathname.endsWith("v2/executions"))
      return Response.json({
        executions: [
          {
            id: 7,
            project: 107,
            name: "迭代",
            type: "sprint",
            status: "doing",
            begin: "",
            end: "",
          },
        ],
      });
    if (url.pathname.endsWith("/tasks"))
      return Response.json({ tasks: [deadlineTask()] });
    return Response.json({
      task: deadlineTask(),
      actions: [deadlineAction(1, "", "2026-12-09")],
    });
  });
  const reader = createScopedCollectorClient(client, {
    products: [29],
    projects: [107],
  });
  await expect(getTaskActionAccounts(reader, 31)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  expect(fetch).not.toHaveBeenCalled();
  await listExecutions(reader);
  await listExecutionTasks(reader, 7);
  await expect(getTaskActionAccounts(reader, 31)).resolves.toMatchObject({
    id: 31,
    actions: [{ actor: "alice" }],
  });
  const count = fetch.mock.calls.length;
  await expect(getTaskActionAccounts(reader, 99)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  revokeZentaoReadClient(reader);
  await expect(getTaskActionAccounts(reader, 31)).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
  expect(fetch).toHaveBeenCalledTimes(count);
});
const comment =
  '[bzt:meta v1 {"stageRequirements":{"test":{"required":false}}}]';

it("CR-020 同名不能替代账号通过结构化评论授权", async () => {
  expect(display.id).toBe(canonical.id);
  expect(display.actor).not.toBe(canonical.actor);
  expect([taskDisplay.actor, taskCanonical.actor]).toEqual([
    display.actor,
    canonical.actor,
  ]);
  const { client } = mockReadClient((url) =>
    Response.json(
      url.pathname.endsWith("/v2/story/view")
        ? { story, actions: [{ ...canonical, comment }] }
        : { ...story, actions: [{ ...display, comment }] },
    ),
  );
  const detail = await getStoryDetail(client, 11);
  expect(detail.actions?.[0]?.actor).toBe(canonical.actor);
});

it.each(["无权", "错产品", "删除", "缺失记录"])(
  "CR-020 结构化评论的账号来源%s时拒绝将显示名当作作者",
  async (reason) => {
    const { client } = mockReadClient((url) =>
      url.pathname.endsWith("/v2/story/view")
        ? Response.json(
            {
              story: {
                ...story,
                product: reason === "错产品" ? 2 : 1,
                deleted: reason === "删除",
              },
              actions: reason === "缺失记录" ? [] : [{ ...canonical, comment }],
            },
            { status: reason === "无权" ? 403 : 200 },
          )
        : Response.json({ ...story, actions: [{ ...display, comment }] }),
    );
    await expect(getStoryDetail(client, 11)).rejects.toMatchObject({
      code: reason === "无权" ? "PERMISSION_DENIED" : "ZENTAO_SCHEMA_MISMATCH",
    });
  },
);
