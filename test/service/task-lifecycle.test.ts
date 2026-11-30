import { afterEach, describe, expect, it, vi } from "vitest";
import * as capabilities from "../../src/api/capabilities.ts";
import { FlowService } from "../../src/services/flow.ts";
import { OperationExecutor } from "../../src/services/operation.ts";
import { TaskLifecycleService } from "../../src/services/task-lifecycle.ts";
import { lifecycleHarness } from "./lifecycle-harness.ts";

const error = (code: string) => expect.objectContaining({ code });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

const startedAt = "2026-11-24 10:12:30";
const startedMs = Date.UTC(2026, 10, 24, 2, 12, 30);
const ordinaryTaskAbilities = [
  "task.start",
  "task.pause",
  "task.restart",
  "task.cancel",
  "task.activate",
  "task.recordEffort",
].map((id) => ({ id, state: "verified" as const }));

function enableNativeTaskFixtures(...ids: string[]) {
  const original = capabilities.assertCapabilityExecutable;
  vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
    (id, options) => {
      const capability = capabilities.getCapability(id);
      return ids.includes(id) && capability
        ? { ...capability, state: "verified" }
        : original(id, options);
    },
  );
}

describe("B-03 普通任务流转事实", () => {
  it("待开始的单人叶子须经本人录入实际开始，已耗从禅道读取", async () => {
    const h = lifecycleHarness("memory", "dev", {
      tasks: [{ ...parent, consumed: 0, left: 2 }],
      capabilities: ordinaryTaskAbilities,
    });
    const service = new TaskLifecycleService({
      ...h,
      role: "RD",
      channel: "gui",
    });
    const ai = new TaskLifecycleService({ ...h, role: "RD", channel: "ai" });
    const input = {
      taskId: 11,
      action: "start",
      realStarted: startedAt,
    } as const;
    await expect(
      service.transition({ taskId: 11, action: "start" }),
    ).rejects.toMatchObject(error("INVALID_INPUT"));
    await expect(ai.transition(input)).rejects.toMatchObject(
      error("PERMISSION_DENIED"),
    );
    await expect(
      service.transition({ ...input, consumed: 0 }),
    ).rejects.toMatchObject(error("INVALID_INPUT"));
    await expect(
      service.transition({ ...input, left: 0 }),
    ).rejects.toMatchObject(error("INVALID_INPUT"));
    await expect(
      service.transition({ ...input, realStarted: "2026-11-25 10:00:00" }),
    ).rejects.toMatchObject(error("INVALID_INPUT"));
    expect(await service.inspect({ taskId: 11 })).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          action: "transition",
          transition: "start",
          enabled: true,
          fields: ["realStarted", "left"],
          requiredFields: ["realStarted"],
        }),
      ]),
    });
    const preview = await service.transition(input);
    expect(h.writes()).toBe(0);
    h.advance();
    await expect(
      service.confirm({ opId: preview.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(await service.getTaskDetail({ taskId: 11 })).toMatchObject({
      status: "doing",
      realStarted: startedMs,
      effort: { consumed: 0, left: 2 },
    });
    expect(h.writes()).toBe(1);
  });

  it("重启和激活复用实际事实，激活只给合法目标并要求正数剩余", async () => {
    const h = lifecycleHarness("memory", "dev", {
      tasks: [
        {
          ...parent,
          status: "pause",
          realStarted: startedAt,
          consumed: 1.25,
          left: 2,
        },
        {
          ...parent,
          id: 12,
          status: "cancel",
          realStarted: null,
          consumed: 0,
          left: 0,
        },
        {
          ...parent,
          id: 13,
          status: "done",
          realStarted: startedAt,
          consumed: 2,
          left: 0,
        },
      ],
      capabilities: ordinaryTaskAbilities,
    });
    const service = new TaskLifecycleService({
      ...h,
      role: "RD",
      channel: "gui",
    });
    for (const input of [
      { taskId: 11, action: "restart", realStarted: startedAt },
      { taskId: 12, action: "activate", activateTo: "doing", left: 1 },
      { taskId: 13, action: "activate" },
    ])
      await expect(service.transition(input)).rejects.toMatchObject(
        error(input.taskId === 12 ? "RULE_VIOLATION" : "INVALID_INPUT"),
      );
    expect(await service.inspect({ taskId: 12 })).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          transition: "activate",
          enabled: true,
          activateStatuses: ["wait"],
          fields: ["activateTo", "left"],
          requiredFields: ["left"],
        }),
      ]),
    });
    expect(await service.inspect({ taskId: 13 })).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          transition: "activate",
          enabled: true,
          activateStatuses: ["doing"],
        }),
      ]),
    });
    for (const input of [
      { taskId: 11, action: "restart" },
      { taskId: 12, action: "activate", activateTo: "wait", left: 1 },
      { taskId: 13, action: "activate", activateTo: "doing", left: 1.5 },
    ]) {
      const { opId } = await service.transition(input);
      h.advance();
      await expect(
        service.confirm({ opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
    }
    expect(await h.provider.getTaskDetail(11)).toMatchObject({
      status: "doing",
      consumed: 1.25,
      realStarted: startedMs,
      left: 2,
    });
    expect(await h.provider.getTaskDetail(12)).toMatchObject({
      status: "wait",
      consumed: 0,
      realStarted: null,
      left: 1,
    });
    expect(await h.provider.getTaskDetail(13)).toMatchObject({
      status: "doing",
      consumed: 2,
      realStarted: startedMs,
      left: 1.5,
    });
  });

  it("父任务、多人任务和会联动父级的子任务显示禁用原因", async () => {
    const h = lifecycleHarness("memory", "dev", {
      tasks: [
        { ...parent, isParent: true, left: 2 },
        {
          ...parent,
          id: 12,
          parent: 11,
          status: "doing",
          consumed: 1,
          left: 2,
        },
        { ...parent, id: 13, mode: "multi", left: 2 },
      ],
      capabilities: ordinaryTaskAbilities,
    });
    const service = new TaskLifecycleService({
      ...h,
      role: "RD",
      channel: "gui",
    });
    for (const [taskId, action] of [
      [11, "start"],
      [12, "cancel"],
      [13, "start"],
    ] as const) {
      const info = await service.inspect({ taskId });
      expect(info.actions).toContainEqual(
        expect.objectContaining({
          action: "transition",
          transition: action,
          enabled: false,
          code: "RULE_VIOLATION",
          reason: expect.stringMatching(/父|多人/u),
        }),
      );
      await expect(
        service.transition({ taskId, action }),
      ).rejects.toMatchObject(error("RULE_VIOLATION"));
    }
    const { opId } = await service.transition({ taskId: 12, action: "pause" });
    h.advance();
    await expect(
      service.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
  });

  it.each(["memory", "zentao"] as const)(
    "人工工时只在进行中按专用明细回读 (%s)",
    async (backend) => {
      if (backend === "zentao") enableNativeTaskFixtures("task.recordEffort");
      const h = lifecycleHarness(backend, "dev", {
        tasks: [
          {
            ...parent,
            status: "doing",
            realStarted: startedAt,
            consumed: 1.25,
            left: 2,
          },
        ],
        capabilities: ordinaryTaskAbilities,
      });
      const cli = new TaskLifecycleService({
        ...h,
        role: "RD",
        channel: "cli",
      });
      const gui = new TaskLifecycleService({
        ...h,
        role: "RD",
        channel: "gui",
      });
      const input = {
        taskId: 11,
        date: "2026-11-24",
        consumed: 0.75,
        left: 1.25,
        work: "处理联调问题",
      };
      await expect(
        cli.recordEffort({ ...input, left: 0 }),
      ).rejects.toMatchObject(error("INVALID_INPUT"));
      await expect(
        cli.recordEffort({ ...input, consumed: 0.005 }),
      ).rejects.toMatchObject(error("INVALID_INPUT"));
      await expect(
        cli.recordEffort({ ...input, date: "2026-11-23" }),
      ).rejects.toMatchObject(error("INVALID_INPUT"));
      await expect(gui.recordEffort(input)).rejects.toMatchObject(
        error("CAPABILITY_CLI_ONLY"),
      );
      const preview = await cli.recordEffort(input);
      expect(preview.level).toBe("W3");
      expect(h.writes()).toBe(0);
      h.advance();
      await expect(
        cli.confirm({ opId: preview.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      const detail = await cli.getTaskDetail({ taskId: 11 });
      expect(detail).toMatchObject({
        status: "doing",
        realStarted: startedMs,
        effort: {
          consumed: 2,
          left: 1.25,
          records: [
            expect.objectContaining({
              date: input.date,
              consumed: 0.75,
              left: 1.25,
              work: input.work,
              untrusted: true,
            }),
          ],
        },
      });
      expect(h.writes()).toBe(1);
      if (backend === "zentao") {
        expect(h.nativeTaskWrites()).toEqual([
          {
            path: "/api.php/v1/tasks/11/estimate",
            body: {
              date: [input.date],
              consumed: [0.75],
              left: [1.25],
              work: [input.work],
            },
          },
        ]);
      }
    },
  );

  it("原生任务的已存实际开始在确认前发生变化，旧预览零派发", async () => {
    enableNativeTaskFixtures("task.restart");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [
        {
          ...parent,
          status: "pause",
          realStarted: startedAt,
          consumed: 1.25,
          left: 2,
        },
      ],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const preview = await gui.transition({ taskId: 11, action: "restart" });
    h.updateNativeTask({ realStarted: "2026-11-24 10:45:00" });
    h.advance();
    await expect(
      gui.confirm({ opId: preview.opId, previewAck: true }),
    ).rejects.toMatchObject(error("PLAN_STALE"));
    expect(h.nativeTaskWrites()).toEqual([]);
    const current = await gui.transition({ taskId: 11, action: "restart" });
    h.advance();
    await expect(
      gui.confirm({ opId: current.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(h.nativeTaskWrites()).toEqual([
      {
        path: "/api.php/v1/tasks/11/restart",
        body: {
          assignedTo: "dev",
          consumed: 1.25,
          left: 2,
          realStarted: "2026-11-24 10:45:00",
        },
      },
    ]);
  });

  it("开始在上级仍待开始时禁用，预览后上级漂移也零派发", async () => {
    enableNativeTaskFixtures("task.start");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [{ ...parent, consumed: 0, left: 2 }],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const input = { taskId: 11, action: "start", realStarted: startedAt };
    for (const scope of [
      { executionStatus: "wait" },
      { projectStatus: "wait" },
      { programStatus: "wait" },
    ]) {
      h.updateNativeTaskScope(scope);
      await expect(gui.transition(input)).rejects.toMatchObject(
        error("RULE_VIOLATION"),
      );
    }
    expect(await gui.inspect({ taskId: 11 })).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          transition: "start",
          enabled: false,
          reason: expect.stringMatching(/上级/u),
        }),
      ]),
    });
    h.updateNativeTaskScope({ programStatus: "doing" });
    const { opId } = await gui.transition(input);
    h.updateNativeTaskScope({ programStatus: "wait" });
    h.advance();
    await expect(
      gui.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "failed" });
    expect(h.nativeTaskWrites()).toEqual([]);
  });

  it("普通 PUT 不覆盖已存实际事实，回读仅命中编辑字段仍不足以确认", async () => {
    enableNativeTaskFixtures("task.edit");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [
        {
          ...parent,
          status: "doing",
          realStarted: startedAt,
          consumed: 0,
          left: 2,
        },
      ],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const input = { taskId: 11, name: "新任务标题" };
    const details = await gui.inspect({ taskId: 11 });
    expect(details.actions).toContainEqual(
      expect.objectContaining({
        action: "edit",
        enabled: false,
        code: "RULE_VIOLATION",
        reason: expect.stringMatching(/实际/u),
      }),
    );
    await expect(gui.edit(input)).rejects.toMatchObject(
      error("RULE_VIOLATION"),
    );
    expect(h.nativeTaskWrites()).toEqual([]);

    h.updateNativeTask({ status: "wait", realStarted: null, estimate: 2 });
    const { opId } = await gui.edit(input);
    h.corruptNativeEditFacts();
    h.advance();
    await expect(
      gui.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "unknown" });
    expect(h.nativeTaskWrites()).toHaveLength(1);
  });

  it("看板执行不能拆分，准入、候选和直接预检都返回原因", async () => {
    const h = lifecycleHarness("memory", "dev", {
      tasks: [{ ...parent, consumed: 0, left: 2 }],
      executions: [
        {
          id: 7,
          project: 8,
          name: "看板",
          type: "kanban",
          status: "doing",
          begin: "2026-11-01",
          end: "2026-11-30",
          teamMembers: ["dev"],
        },
      ],
      capabilities: [{ id: "task.create.subtask", state: "verified" }],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    expect((await gui.inspect({ taskId: 11 })).actions).toContainEqual(
      expect.objectContaining({
        action: "create-subtasks",
        enabled: false,
        reason: expect.stringMatching(/看板/u),
      }),
    );
    await expect(
      gui.candidates({ taskId: 11, kind: "person" }, "subtasks"),
    ).rejects.toMatchObject(error("RULE_VIOLATION"));
    await expect(
      gui.createSubtasks({ parentId: 11, subtasks: [child] }),
    ).rejects.toMatchObject(error("RULE_VIOLATION"));
    expect(h.writes()).toBe(0);
  });

  it.each([
    ["关闭人", { closedBy: "other" }],
    ["关闭原因", { closedReason: "cancel" }],
    ["完成账号", { finishedBy: null }],
    ["完成日期", { finishedDate: null }],
    ["所属模块", { module: 4 }],
  ] as const)(
    "独立关单回读的%s与预览不一致时保持 unknown",
    async (_field, patch) => {
      const h = lifecycleHarness("zentao", "dev");
      h.updateNativeTask({
        finishedBy: "dev",
        finishedDate: "2026-11-24 11:30:00",
      });
      h.patchNativeTaskWrite(patch);
      const gui = new TaskLifecycleService({
        ...h,
        role: "RD",
        channel: "gui",
      });
      const { opId } = await gui.transition({ taskId: 11, action: "close" });
      h.advance();
      const query = { opId, previewAck: true };
      const receipt = await gui.confirm(query);
      expect(receipt).toMatchObject({
        status: "unknown",
        steps: [
          {
            state: "unknown",
            zentaoId: 11,
            url: expect.stringContaining("task-view-11.html"),
          },
        ],
      });
      await expect(gui.confirm({ ...query, resume: true })).resolves.toEqual(
        receipt,
      );
      expect(h.nativeTaskWrites()).toEqual([
        {
          path: "/api.php/v2/task/close?taskID=11",
          body: { comment: "" },
        },
      ]);
    },
  );

  it.each([
    ["A", {}, {}, "confirmed", ["close"], 42],
    ["A", {}, {}, "confirmed", ["close"], null],
    ["A", { closedBy: "other" }, {}, "unknown", ["close"], 42],
    ["B", {}, {}, "confirmed", ["cancel", "close"], 42],
    ["B", { closedReason: "done" }, {}, "unknown", ["cancel", "close"], 42],
    ["B", {}, { execution: 9 }, "unknown", ["cancel"], 42],
    ["B", {}, { product: 43 }, "unknown", ["cancel"], 42],
  ] as const)(
    "AC-52 批量关单按原归属和当前事实核对 %s %j %j",
    async (category, closePatch, cancelPatch, status, sends, listedProduct) => {
      const h = lifecycleHarness("zentao", "dev");
      h.updateNativeStory({ status: "closed" });
      // 22.6 执行任务列表可带产品编号，同一任务详情可能省略该字段。
      h.setListedTaskProduct(listedProduct);
      h.updateNativeTask({
        product: listedProduct === null ? 42 : undefined,
        status: category === "A" ? "done" : "doing",
        openedDate: "2026-08-01 09:00:00",
        ...(category === "A" && {
          finishedBy: "other",
          finishedDate: "2026-08-02 09:00:00",
        }),
      });
      h.patchNativeTaskWrite(closePatch);
      h.patchNativeTaskCancel(cancelPatch);
      const gateway = h.provider.createOperationGateway({
        account: "dev",
        instanceVersion: "22.6",
        storyRoles: h.store.storyRoles,
      });
      const executor = new OperationExecutor({
        ...h,
        baseUrl: h.provider.baseUrl,
        gateway,
        instanceVersion: "22.6",
      });
      const flow = new FlowService({
        provider: h.provider,
        config: h.config,
        clock: h.clock,
        baseUrl: h.provider.baseUrl,
        executor,
        directory: { resolveContext: vi.fn() },
      });
      const { opId } = await flow.closeStories({
        mode: "cleanup",
        cleanup: {
          scope: { beforeMonth: "2026-10" },
          classes: [category],
          reason: "需求已关闭",
        },
      });
      expect(opId).not.toBe("");
      h.advance();
      const query = { opId, previewAck: true };
      await expect(executor.confirm(query)).resolves.toMatchObject({ status });
      await expect(
        executor.confirm({ ...query, resume: true }),
      ).resolves.toMatchObject({ status });
      expect(h.nativeTaskWrites().map(({ path }) => path)).toEqual(
        sends.map((action) => "/api.php/v2/task/" + action + "?taskID=11"),
      );
    },
  );

  it("任务开始后的回读不能把同产品另一执行当作原归属", async () => {
    enableNativeTaskFixtures("task.start");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [{ ...parent, consumed: 0, left: 2 }],
    });
    h.updateNativeStory({
      executions: [
        { id: 7, name: "原迭代" },
        { id: 9, name: "同产品迭代" },
      ],
    });
    h.patchNativeTaskWrite({ execution: 9 });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const { opId } = await gui.transition({
      taskId: 11,
      action: "start",
      realStarted: startedAt,
    });
    h.advance();
    const query = { opId, previewAck: true };
    await expect(gui.confirm(query)).resolves.toMatchObject({
      status: "unknown",
    });
    await expect(
      gui.confirm({ ...query, resume: true }),
    ).resolves.toMatchObject({ status: "unknown" });
    expect(h.nativeTaskWrites()).toHaveLength(1);
  });

  it("原生普通开始和激活发送真实字段与显式状态", async () => {
    enableNativeTaskFixtures("task.start", "task.activate");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [{ ...parent, consumed: 0, left: 2 }],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const start = await gui.transition({
      taskId: 11,
      action: "start",
      realStarted: startedAt,
    });
    h.advance();
    await expect(
      gui.confirm({ opId: start.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    h.updateNativeTask({ status: "done", left: 0, consumed: 2 });
    const activate = await gui.transition({
      taskId: 11,
      action: "activate",
      activateTo: "doing",
      left: 1.5,
    });
    h.advance();
    await expect(
      gui.confirm({ opId: activate.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(h.nativeTaskWrites()).toEqual([
      {
        path: "/api.php/v1/tasks/11/start",
        body: {
          assignedTo: "dev",
          consumed: 0,
          left: 2,
          realStarted: startedAt,
        },
      },
      {
        path: "/api.php/v2/task/activate",
        body: { assignedTo: "dev", left: 1.5, status: "doing" },
      },
    ]);
  });

  it("重开已关闭任务仅从原生关闭历史恢复前负责人", async () => {
    enableNativeTaskFixtures("task.activate");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [
        {
          ...parent,
          status: "closed",
          realStarted: startedAt,
          consumed: 2,
          left: 0,
          assignedTo: null,
        },
      ],
    });
    const gui = new TaskLifecycleService({ ...h, role: "RD", channel: "gui" });
    const input = { taskId: 11, action: "activate", left: 1.25 };
    await expect(gui.transition(input)).rejects.toMatchObject(
      error("PERMISSION_DENIED"),
    );
    const closure = {
      id: 150,
      action: "closed",
      actor: "lead",
      date: "2026-11-24 11:50:00",
    };
    h.updateNativeTask({
      actions: [
        {
          ...closure,
          history: [
            { field: "status", old: "done", new: "closed" },
            { field: "assignedTo", old: "other", new: "closed" },
          ],
        },
      ],
    });
    await expect(gui.transition(input)).rejects.toMatchObject(
      error("PERMISSION_DENIED"),
    );
    h.updateNativeTask({
      actions: [
        {
          ...closure,
          history: [
            { field: "status", old: "done", new: "closed" },
            { field: "assignedTo", old: "dev", new: "closed" },
          ],
        },
      ],
    });
    expect(await gui.inspect({ taskId: 11 })).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({
          transition: "activate",
          enabled: true,
          activateStatuses: ["doing"],
        }),
      ]),
    });
    const { opId } = await gui.transition(input);
    h.advance();
    await expect(
      gui.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(h.nativeTaskWrites()).toEqual([
      {
        path: "/api.php/v2/task/activate",
        body: { assignedTo: "dev", left: 1.25, status: "doing" },
      },
    ]);
  });

  it("工时明细漂移停止发送，专用读回不明可恢复且不重发", async () => {
    enableNativeTaskFixtures("task.recordEffort");
    const h = lifecycleHarness("zentao", "dev", {
      tasks: [
        {
          ...parent,
          status: "doing",
          realStarted: startedAt,
          consumed: 1.25,
          left: 2,
        },
      ],
    });
    const cli = new TaskLifecycleService({ ...h, role: "RD", channel: "cli" });
    const input = {
      taskId: 11,
      date: "2026-11-24",
      consumed: 0.75,
      left: 1.25,
      work: "处理联调问题",
    };
    const stale = await cli.recordEffort(input);
    h.addNativeEffort({
      id: 99,
      date: input.date,
      consumed: 0,
      left: 2,
      work: "同步既有记录",
    });
    h.advance();
    await expect(
      cli.confirm({ opId: stale.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "failed" });
    expect(h.nativeTaskWrites()).toEqual([]);

    const plan = await cli.recordEffort(input);
    h.updateNativeEffortVisibility(false);
    h.advance();
    await expect(
      cli.confirm({ opId: plan.opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "unknown" });
    expect(await cli.getTaskDetail({ taskId: 11 })).toMatchObject({
      effort: { records: null },
      gaps: [expect.objectContaining({ source: "task:11:effort" })],
      completeness: "partial",
    });
    await expect(cli.recordEffort(input)).rejects.toBeDefined();
    h.updateNativeEffortVisibility(true);
    await expect(
      cli.confirm({ opId: plan.opId, previewAck: true, resume: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
    expect(h.nativeTaskWrites()).toHaveLength(1);
  });
});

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
  const effort = {
    taskId: 11,
    date: "2026-11-24",
    consumed: 1.25,
    left: 1,
    work: "处理联调问题",
  };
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

it("模拟候选能力支持 L4 实际回读，不重复创建且只允许本人父任务", async () => {
  const h = lifecycleHarness("memory", "dev", {
    tasks: [parent],
    capabilities: ["task.create.subtask", "task.edit", "task.comment"].map(
      (id) => ({ id, state: "verified" as const }),
    ),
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
  await apply(service.comment({ taskId: 11, comment: "普通评论" }));
  expect(await service.getTaskDetail({ taskId: 11 })).toMatchObject({
    children: [{ name: child.name }, { name: "【研发】分支二" }],
    effort: { consumed: 0, estimate: 2.5, left: 2.5 },
    history: expect.arrayContaining([
      expect.objectContaining({ comment: "普通评论", untrusted: true }),
    ]),
  });
  expect(h.writes()).toBe(4);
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

it("B-02 QA_LEAD 映射为 QA，仅能维护本人原生测试任务", async () => {
  const h = lifecycleHarness("memory", "dev", {
    tasks: [
      { ...parent, id: 11, type: "test", name: "测试任务" },
      {
        ...parent,
        id: 12,
        type: "devel",
        name: "【测试】开发任务",
        desc: "<!-- bzt:stage=test -->",
      },
      { ...parent, id: 13, type: "test", assignedTo: "other" },
    ],
    capabilities: [{ id: "task.edit", state: "verified" }],
  });
  h.config.roles.QA_LEAD = ["dev"];
  const service = new TaskLifecycleService({
    ...h,
    role: "QA",
    channel: "gui",
  });
  await expect(service.getTaskDetail({ taskId: 11 })).resolves.toMatchObject({
    id: 11,
  });
  const { opId } = await service.edit({ taskId: 11, deadline: "2026-11-29" });
  await expect(
    service.edit({ taskId: 12, deadline: "2026-11-29" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  await expect(service.getTaskDetail({ taskId: 13 })).rejects.toMatchObject(
    error("PERMISSION_DENIED"),
  );
  h.advance();
  await expect(
    service.confirm({ opId, previewAck: true }),
  ).resolves.toMatchObject({ status: "confirmed" });
  expect(h.writes()).toBe(1);
});

it("B-02 缺失真实执行归属的任务不进入生命周期详情或预检", async () => {
  const h = lifecycleHarness("memory", "dev", {
    tasks: [{ ...parent, execution: 8 }],
    capabilities: [{ id: "task.edit", state: "verified" }],
  });
  const service = new TaskLifecycleService({
    ...h,
    role: "RD",
    channel: "gui",
  });
  await expect(service.getTaskDetail({ taskId: 11 })).rejects.toMatchObject(
    error("NOT_FOUND"),
  );
  await expect(
    service.edit({ taskId: 11, deadline: "2026-11-29" }),
  ).rejects.toMatchObject(error("NOT_FOUND"));
  expect(h.writes()).toBe(0);
});

it("B-02 人员候选按既有团队范围筛选，确认复核候选与对象", async () => {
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
  const executionTeam = vi.spyOn(h.provider, "getExecutionTeam");
  await expect(service.inspect({ taskId: 11 })).resolves.toMatchObject({
    id: 11,
    actions: expect.arrayContaining([
      expect.objectContaining({
        action: "assign",
        enabled: true,
        fields: ["assignedTo"],
      }),
    ]),
  });
  expect(executionTeam).toHaveBeenCalledTimes(1);
  await expect(
    service.candidates({ taskId: 11, kind: "person", query: "other" }),
  ).resolves.toMatchObject({
    ok: true,
    completeness: "complete",
    items: [],
  });
  await expect(
    service.candidates({ taskId: 11, kind: "person", query: "同事2" }),
  ).resolves.toMatchObject({
    ok: true,
    completeness: "complete",
    items: [expect.objectContaining({ account: "lead" })],
  });
  expect(
    h.store.operations.listRecent("lead", h.provider.instanceHash, 10),
  ).toEqual([]);
  const { opId } = await service.assign({ taskId: 11, assignedTo: "lead" });
  const team = h.config.teams.dev!;
  team.lead = "other";
  h.advance();
  await expect(
    service.confirm({ opId, previewAck: true }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(0);
});
