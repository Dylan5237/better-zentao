import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskLifecycleService } from "../../src/services/task-lifecycle.ts";
import { lifecycleHarness } from "./lifecycle-harness.ts";

const error = (code: string) => expect.objectContaining({ code });
afterEach(() => vi.unstubAllGlobals());

const parent = {
  id: 11,
  execution: 7,
  product: 42,
  module: 2,
  story: 31,
  name: "【研发】查询",
  status: "wait",
  assignedTo: "dev",
  estStarted: "2026-11-24",
  deadline: "2026-11-28",
  desc: "<p>[bzt:stage=dev]</p>",
} as const;
const child = {
  name: "【研发】分支一",
  assignedTo: "dev",
  estStarted: "2026-11-24",
  deadline: "2026-11-25",
  estimate: 2,
};

describe.each(["memory", "zentao"] as const)(
  "B-03 任务生命周期 (%s)",
  (backend) => {
    it("读取详情、仅对合法已完成任务走已验证关闭；finish 永远禁用", async () => {
      const h = lifecycleHarness(
        backend,
        "dev",
        backend === "memory"
          ? { capabilities: [{ id: "task.finish", state: "verified" }] }
          : undefined,
      );
      const service = new TaskLifecycleService({
        ...h,
        role: "RD",
        channel: "gui",
      });
      await expect(
        service.getTaskDetail({ taskId: 11 }),
      ).resolves.toMatchObject({
        status: "done",
        parent: null,
        children: [],
        untrusted: true,
        effort: { consumed: 2, left: 0 },
      });
      await expect(
        service.transition({ taskId: 11, action: "finish" }),
      ).rejects.toMatchObject(error("CAPABILITY_DISABLED"));
      const p = await service.transition({ taskId: 11, action: "close" });
      h.advance();
      await expect(
        service.confirm({ opId: p.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      expect(h.writes()).toBe(1);
    });
  },
);

it("候选能力在 HTTP 底座的预览前即拦截；AI/非 CLI 工时零写入", async () => {
  const h = lifecycleHarness("zentao", "lead");
  const gui = new TaskLifecycleService({ ...h, role: "RM", channel: "gui" });
  const ai = new TaskLifecycleService({ ...h, role: "RM", channel: "ai" });
  const cli = new TaskLifecycleService({ ...h, role: "RM", channel: "cli" });
  const effort = { taskId: 11, date: "2026-11-24", consumed: 1.25, left: 0 };
  for (const transition of [
    "start",
    "pause",
    "restart",
    "cancel",
    "activate",
  ] as const)
    await expect(
      gui.transition({ taskId: 11, action: transition }),
    ).rejects.toMatchObject(error("CAPABILITY_UNVERIFIED"));
  for (const invoke of [
    () => gui.edit({ taskId: 11, name: "新名称" }),
    () => gui.assign({ taskId: 11, assignedTo: "dev" }),
    () => gui.comment({ taskId: 11, comment: "普通评论" }),
    () => gui.createSubtasks({ parentId: 11, subtasks: [child] }),
    () => cli.recordEffort(effort),
  ])
    await expect(invoke()).rejects.toMatchObject(
      error("CAPABILITY_UNVERIFIED"),
    );
  await expect(ai.recordEffort(effort)).rejects.toMatchObject(
    error("PERMISSION_DENIED"),
  );
  expect(h.writes()).toBe(0);
});

it("模拟候选能力支持 L4 和工时实际回读，不重复创建且只允许本人父任务", async () => {
  const h = lifecycleHarness("memory", "dev", {
    tasks: [parent],
    capabilities: [
      "task.create.subtask",
      "task.start",
      "task.pause",
      "task.restart",
      "task.cancel",
      "task.activate",
      "task.edit",
      "task.comment",
      "task.recordEffort",
    ].map((id) => ({ id, state: "verified" as const })),
  });
  const service = new TaskLifecycleService({
    ...h,
    role: "RD",
    channel: "cli",
  });
  const apply = async (p: Promise<{ opId: string }>) => {
    const { opId } = await p;
    h.advance();
    const result = await service.confirm({ opId, previewAck: true });
    expect(result.status).toBe("confirmed");
    return result;
  };
  const result = await apply(
    service.createSubtasks({
      parentId: 11,
      subtasks: [
        child,
        { ...child, name: "【研发】分支二", assignedTo: "other" },
      ],
    }),
  );
  expect(result.created).toHaveLength(2);
  await service.confirm({ opId: result.opId, previewAck: true });
  await apply(
    service.edit({
      taskId: 11,
      name: "【研发】更新",
      estimate: 2.5,
      deadline: "2026-11-29",
    }),
  );
  for (const action of [
    "start",
    "pause",
    "restart",
    "cancel",
    "activate",
  ] as const)
    await apply(service.transition({ taskId: 11, action }));
  await apply(service.comment({ taskId: 11, comment: "普通评论" }));
  const effort = await service.recordEffort({
    taskId: 11,
    date: "2026-11-24",
    consumed: 1.25,
    left: 0,
  });
  expect(effort.level).toBe("W3");
  await apply(Promise.resolve(effort));
  expect(await service.getTaskDetail({ taskId: 11 })).toMatchObject({
    children: [{ name: child.name }, { name: "【研发】分支二" }],
    effort: { consumed: 1.25, estimate: 2.5, left: 0 },
    history: expect.arrayContaining([
      expect.objectContaining({ comment: "普通评论", untrusted: true }),
    ]),
  });
  expect(h.writes()).toBe(10);
  const other = lifecycleHarness("memory", "other", {
    tasks: [parent],
    capabilities: [{ id: "task.create.subtask", state: "verified" }],
  });
  await expect(
    new TaskLifecycleService({
      ...other,
      role: "RD",
      channel: "gui",
    }).createSubtasks({ parentId: 11, subtasks: [child] }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
});

it("子任务回读不一致为 unknown，恢复不重新创建", async () => {
  const h = lifecycleHarness("memory", "dev", {
    tasks: [parent],
    capabilities: [{ id: "task.create.subtask", state: "verified" }],
    writeFaults: { "task.create.subtask": [{ kind: "readbackMismatch" }] },
  });
  const service = new TaskLifecycleService({
    ...h,
    role: "RD",
    channel: "gui",
  });
  const p = await service.createSubtasks({ parentId: 11, subtasks: [child] });
  h.advance();
  await expect(
    service.confirm({ opId: p.opId, previewAck: true }),
  ).resolves.toMatchObject({ status: "unknown" });
  await expect(
    service.confirm({ opId: p.opId, previewAck: true, resume: true }),
  ).resolves.toMatchObject({ status: "unknown" });
  expect(h.writes()).toBe(1);
});

it("B-02 RM 仅可把本团队任务指派给目录和执行团队交集中的本团队成员", async () => {
  const h = lifecycleHarness("memory", "lead", {
    tasks: [parent],
    capabilities: [{ id: "task.assign", state: "verified" }],
  });
  h.config.teams.dev?.members.splice(1, 1);
  const service = new TaskLifecycleService({
    ...h,
    role: "RM",
    channel: "gui",
  });
  await expect(
    service.assign({ taskId: 11, assignedTo: "other" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  await expect(
    service.assign({ taskId: 11, assignedTo: "dev,other" }),
  ).rejects.toMatchObject(error("INVALID_INPUT"));
  expect(h.writes()).toBe(0);
  const p = await service.assign({ taskId: 11, assignedTo: "lead" });
  h.advance();
  await expect(
    service.confirm({ opId: p.opId, previewAck: true }),
  ).resolves.toMatchObject({ status: "confirmed" });
  expect((await h.provider.getTaskDetail(11)).assignedTo).toBe("lead");
});
