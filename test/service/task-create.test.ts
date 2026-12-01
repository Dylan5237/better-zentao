import { afterEach, describe, expect, it, vi } from "vitest";
import { preparedOperationSchema } from "../../src/contracts/operation.ts";
import type {
  MemoryBusinessProvider,
  MemoryProviderSeed,
} from "../../src/services/providers/memory-business-provider.ts";
import {
  createPortalLifecycle,
  isLifecyclePreview,
  portalLifecycleRoute,
} from "../../src/services/portal-lifecycle.ts";
import { TaskCreateService } from "../../src/services/task-create.ts";
import { lifecycleHarness } from "./lifecycle-harness.ts";

afterEach(() => vi.unstubAllGlobals());

const error = (code: string) => expect.objectContaining({ code });
const products = [
  {
    id: 42,
    name: "示例",
    modules: [{ id: 2, name: "查询" }],
    projects: [8],
  },
];
const seed = (extra: Partial<MemoryProviderSeed> = {}) => ({
  products,
  ...extra,
});
const input = {
  storyId: 32,
  execution: 7,
  stage: "dev" as const,
  name: "手工补建任务",
  assignedTo: "dev",
  estStarted: "2026-11-24",
  deadline: "2026-11-28",
  estimate: 5,
};
const tag = '<p style="color:#999;font-size:12px">[bzt:stage=';

function memory(h: ReturnType<typeof lifecycleHarness>) {
  return h.provider as MemoryBusinessProvider;
}

describe("手工创建单条常规任务", () => {
  it("统一生命周期路由识别创建入口，目录读取不按写入预检", () => {
    expect(portalLifecycleRoute("/api/lifecycle/task/create")).toEqual({
      kind: "task",
      action: "create",
    });
    expect(portalLifecycleRoute("/api/lifecycle/task/create-options")).toEqual({
      kind: "task",
      action: "create-options",
    });
    expect(
      portalLifecycleRoute("/api/lifecycle/task/create-candidates"),
    ).toEqual({ kind: "task", action: "create-candidates" });
    expect(isLifecyclePreview({ kind: "task", action: "create" })).toBe(true);
    expect(isLifecyclePreview({ kind: "task", action: "create-options" })).toBe(
      false,
    );
    expect(
      isLifecyclePreview({ kind: "task", action: "create-candidates" }),
    ).toBe(false);
  });

  it("RM 在已激活需求与指定执行上预览、确认并回读一条普通单级任务", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const service = new TaskCreateService({ ...h, role: "RM", channel: "gui" });
    const options = await service.createOptions({ storyId: 32 });
    expect(options).toMatchObject({
      ok: true,
      story: {
        id: 32,
        product: 42,
        module: 2,
        status: "active",
      },
      module: 2,
      stages: expect.arrayContaining([
        expect.objectContaining({ id: "dev", name: "研发" }),
        expect.objectContaining({ id: "test", name: "测试" }),
      ]),
      executions: [
        expect.objectContaining({
          id: 7,
          status: "doing",
          begin: "2026-11-01",
          end: "2026-11-30",
        }),
      ],
      actions: [expect.objectContaining({ action: "create", enabled: true })],
    });
    const people = await service.candidates({
      storyId: 32,
      execution: 7,
      kind: "person",
      query: "dev",
    });
    expect(people).toMatchObject({
      ok: true,
      kind: "person",
      items: [expect.objectContaining({ account: "dev" })],
    });
    const preview = await service.create(input);
    expect(preview).toMatchObject({
      kind: "task_create",
      level: "W2",
      requiresPreviewAck: true,
    });
    expect(preview.preview.steps).toHaveLength(1);
    expect(preview.preview.steps[0]).toMatchObject({
      action: "task.create",
      fields: expect.objectContaining({
        name: { value: "【研发】手工补建任务", origin: "derived" },
        title: { value: "【研发】手工补建任务", origin: "derived" },
        execution: { value: 7, origin: "user" },
        story: { value: 32, origin: "user" },
        module: { value: 2, origin: "derived" },
        assignedTo: { value: "dev", origin: "user" },
        estStarted: { value: "2026-11-24", origin: "user" },
        deadline: { value: "2026-11-28", origin: "user" },
        type: { value: "devel", origin: "derived" },
        estimate: { value: 5, origin: "user" },
        desc: { value: `${tag}dev]</p>`, origin: "derived" },
      }),
    });
    expect(h.writes()).toBe(0);
    h.advance();
    const receipt = await service.confirm({
      opId: preview.opId,
      previewAck: true,
    });
    expect(receipt).toMatchObject({ status: "confirmed" });
    expect(h.writes()).toBe(1);
    expect(receipt.created).toHaveLength(1);
    const created = receipt.created[0];
    expect(created).toMatchObject({ type: "task" });
    if (!created) throw new Error("回执缺少创建的 task 编号。");
    const task = await h.provider.getTaskDetail(created.id);
    expect(task).toMatchObject({
      name: "【研发】手工补建任务",
      execution: 7,
      story: 32,
      module: 2,
      assignedTo: "dev",
      estStarted: "2026-11-24",
      deadline: "2026-11-28",
      type: "devel",
      estimate: 5,
      desc: `${tag}dev]</p>`,
    });
  });

  it("统一生命周期入口串起创建目录、预检与人工确认", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const runtime = createPortalLifecycle({
      ...h,
      role: "RM",
      channel: "gui",
    });
    const options = await runtime.invoke(
      { kind: "task", action: "create-options" },
      { storyId: 32 },
    );
    expect(options).toMatchObject({
      ok: true,
      actions: [expect.objectContaining({ action: "create", enabled: true })],
    });
    const stages = await runtime.invoke(
      { kind: "task", action: "create-candidates" },
      { storyId: 32, kind: "stage" },
    );
    expect(stages).toMatchObject({
      ok: true,
      kind: "stage",
      items: expect.arrayContaining([
        expect.objectContaining({ id: "dev", name: "研发", kind: "stage" }),
      ]),
    });
    const preview = preparedOperationSchema.parse(
      await runtime.invoke({ kind: "task", action: "create" }, input),
    );
    expect(preview).toMatchObject({
      ok: true,
      kind: "task_create",
      level: "W2",
      preview: {
        steps: [
          expect.objectContaining({
            action: "task.create",
            fields: expect.objectContaining({
              name: expect.objectContaining({
                value: "【研发】手工补建任务",
              }),
            }),
          }),
        ],
      },
    });
    h.advance();
    const receipt = await runtime.confirm(
      "task",
      { opId: preview.opId, previewAck: true },
      async () => {},
    );
    expect(receipt).toMatchObject({ status: "confirmed" });
    expect(h.writes()).toBe(1);
  });

  it("zentao 底座按已验证 task.create 实发一次并回读", async () => {
    const h = lifecycleHarness("zentao", "lead");
    const service = new TaskCreateService({
      ...h,
      role: "RM",
      channel: "gui",
    });
    const preview = await service.create(input);
    expect(preview).toMatchObject({ kind: "task_create", level: "W2" });
    expect(h.writes()).toBe(0);
    h.advance();
    const receipt = await service.confirm({
      opId: preview.opId,
      previewAck: true,
    });
    expect(receipt).toMatchObject({
      status: "confirmed",
      created: [expect.objectContaining({ type: "task", id: 21 })],
    });
    expect(h.writes()).toBe(1);
    await expect(h.provider.getTaskDetail(21)).resolves.toMatchObject({
      name: "【研发】手工补建任务",
      execution: 7,
      story: 32,
      assignedTo: "dev",
      estStarted: "2026-11-24",
      deadline: "2026-11-28",
      type: "devel",
      module: 2,
      pri: 3,
      estimate: 5,
      openedBy: "lead",
    });
  });

  it.each([
    ["type", "misc"],
    ["module", 99],
    ["estStarted", "2026-11-01"],
    ["pri", 1],
    ["estimate", 0],
  ])(
    "zentao 上游未保存 %s 时不得给整单确认成功，unknown 不补建且保留回执",
    async (field, ignored) => {
      const h = lifecycleHarness("zentao", "lead");
      const service = new TaskCreateService({
        ...h,
        role: "RM",
        channel: "gui",
      });
      const preview = await service.create(input);
      h.patchTaskCreate((body) => ({ ...body, [field]: ignored }));
      h.advance();
      const receipt = await service.confirm({
        opId: preview.opId,
        previewAck: true,
      });
      expect(receipt).toMatchObject({
        status: "unknown",
        steps: [expect.objectContaining({ state: "unknown" })],
      });
      expect(receipt.status).not.toBe("confirmed");
      expect(h.writes()).toBe(1);
      expect(h.store.operations.get(preview.opId)).toMatchObject({
        status: "unknown",
      });
      expect(h.store.operationSteps.list(preview.opId)).toEqual([
        expect.objectContaining({ state: "unknown" }),
      ]);

      h.advance();
      const resumed = await service.confirm({
        opId: preview.opId,
        previewAck: true,
        resume: true,
      });
      expect(resumed).toMatchObject({ status: "unknown" });
      expect(h.writes()).toBe(1);
    },
  );

  it("草稿需求的 options 返回禁用动作与空执行，不进入表单", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const service = new TaskCreateService({ ...h, role: "RM", channel: "gui" });
    await expect(service.createOptions({ storyId: 31 })).resolves.toMatchObject(
      {
        ok: true,
        actions: [
          expect.objectContaining({
            action: "create",
            enabled: false,
            code: "RULE_VIOLATION",
          }),
        ],
        executions: [],
      },
    );
  });

  it("需求缺少模块时负责人候选返回模块原因，而不是执行不可用", async () => {
    const h = lifecycleHarness(
      "memory",
      "lead",
      seed({
        stories: [
          {
            id: 32,
            product: 42,
            module: null,
            title: "缺模块需求",
            status: "active",
            category: "feature",
            executions: [7],
          },
        ],
      }),
    );
    const config = {
      ...h.config,
      moduleDefaults: { ...h.config.moduleDefaults, 42: { devLead: "lead" } },
    };
    const service = new TaskCreateService({
      ...h,
      config,
      role: "RM",
      channel: "gui",
    });
    await expect(
      service.candidates({
        storyId: 32,
        kind: "person",
        execution: 7,
      }),
    ).rejects.toMatchObject({
      code: "RULE_VIOLATION",
      message: expect.stringContaining("模块"),
    });
  });

  it("未手改的日期由后端取执行起止并标 default，单边/显式日期保留 user", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const service = new TaskCreateService({ ...h, role: "RM", channel: "gui" });
    const base = {
      storyId: 32,
      execution: 7,
      stage: "dev" as const,
      name: "自动排期任务",
      assignedTo: "dev",
    };
    const fieldsOf = (
      prepared: Awaited<ReturnType<TaskCreateService["create"]>>,
    ) => {
      const step = prepared.preview.steps[0];
      if (!step) throw new Error("缺少预览步骤。");
      return step.fields;
    };
    const auto = await service.create(base);
    const autoFields = fieldsOf(auto);
    expect(autoFields.estStarted).toEqual({
      value: "2026-11-01",
      origin: "default",
    });
    expect(autoFields.deadline).toEqual({
      value: "2026-11-30",
      origin: "default",
    });
    const one = await service.create({ ...base, estStarted: "2026-11-20" });
    expect(fieldsOf(one).estStarted).toEqual({
      value: "2026-11-20",
      origin: "user",
    });
    expect(fieldsOf(one).deadline).toEqual({
      value: "2026-11-30",
      origin: "default",
    });
    const explicit = await service.create({
      ...base,
      estStarted: "2026-11-24",
      deadline: "2026-11-28",
    });
    expect(fieldsOf(explicit).estStarted).toEqual({
      value: "2026-11-24",
      origin: "user",
    });
    expect(fieldsOf(explicit).deadline).toEqual({
      value: "2026-11-28",
      origin: "user",
    });
    const same = await service.create({
      ...base,
      estStarted: "2026-11-01",
      deadline: "2026-11-30",
    });
    expect(fieldsOf(same).estStarted).toEqual({
      value: "2026-11-01",
      origin: "user",
    });
    expect(fieldsOf(same).deadline).toEqual({
      value: "2026-11-30",
      origin: "user",
    });
    await expect(
      service.create({ ...base, estStarted: "2026-10-01" }),
    ).rejects.toMatchObject(error("RULE_VIOLATION"));
    expect(h.writes()).toBe(0);
    h.advance();
    const receipt = await service.confirm({
      opId: auto.opId,
      previewAck: true,
    });
    expect(receipt).toMatchObject({ status: "confirmed" });
    expect(h.writes()).toBe(1);
    const created = receipt.created[0];
    if (!created) throw new Error("回执缺少创建的 task 编号。");
    await expect(h.provider.getTaskDetail(created.id)).resolves.toMatchObject({
      estStarted: "2026-11-01",
      deadline: "2026-11-30",
    });
  });

  it("需求候选只返回当前职责可创建的同名/编号检索结果，越权不可见", async () => {
    const h = lifecycleHarness("memory", "lead", {
      products: [
        {
          id: 42,
          name: "示例",
          modules: [
            { id: 2, name: "查询" },
            { id: 4, name: "其他" },
          ],
          projects: [8],
        },
      ],
      stories: [
        {
          id: 32,
          product: 42,
          module: 2,
          title: "同名需求",
          status: "active",
          category: "feature",
          executions: [7],
        },
        {
          id: 33,
          product: 42,
          module: 2,
          title: "同名需求",
          status: "active",
          category: "feature",
          executions: [7],
        },
        {
          id: 34,
          product: 42,
          module: 4,
          title: "同名需求",
          status: "active",
          category: "feature",
          executions: [7],
        },
        {
          id: 35,
          product: 42,
          module: 2,
          title: "草稿需求",
          status: "draft",
          category: "feature",
          executions: [7],
        },
        {
          id: 36,
          product: 42,
          module: null,
          title: "缺模块需求",
          status: "active",
          category: "feature",
          executions: [7],
        },
      ],
    });
    const service = new TaskCreateService({ ...h, role: "RM", channel: "gui" });
    const all = await service.candidates({ kind: "story", query: "" });
    expect(all).toMatchObject({
      ok: true,
      kind: "story",
      completeness: "complete",
    });
    expect(all.items).toHaveLength(2);
    expect(all.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 32,
          title: "同名需求",
          product: 42,
          module: 2,
          status: "active",
          untrusted: true,
        }),
        expect.objectContaining({ id: 33, title: "同名需求" }),
      ]),
    );
    const byId = await service.candidates({ kind: "story", query: "#33" });
    expect(byId.items).toMatchObject([{ id: 33 }]);
    const byName = await service.candidates({
      kind: "story",
      query: "同名",
    });
    expect(byName.items).toEqual(all.items);
    const rd = new TaskCreateService({ ...h, role: "RD", channel: "gui" });
    await expect(
      rd.candidates({ kind: "story", query: "" }),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));
    await expect(
      service.candidates({ kind: "story", storyId: 32, query: "" }),
    ).rejects.toMatchObject(error("INVALID_INPUT"));
  });

  it("需求在预检后变化时确认报 PLAN_STALE 且零写入", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const service = new TaskCreateService({ ...h, role: "RM", channel: "gui" });
    const preview = await service.create(input);
    memory(h).mutateStory(32, { status: "closed" });
    h.advance();
    await expect(
      service.confirm({ opId: preview.opId, previewAck: true }),
    ).rejects.toMatchObject(error("PLAN_STALE"));
    expect(h.writes()).toBe(0);
  });

  it("草稿需求、未关联执行、非团队负责人与无关职责均在写入前拒绝", async () => {
    const draft = lifecycleHarness("memory", "lead", seed());
    const rm = new TaskCreateService({ ...draft, role: "RM", channel: "gui" });
    await expect(rm.create({ ...input, storyId: 31 })).rejects.toMatchObject(
      error("RULE_VIOLATION"),
    );

    const unlinked = lifecycleHarness(
      "memory",
      "lead",
      seed({
        stories: [
          {
            id: 32,
            product: 42,
            module: 2,
            title: "未关联执行",
            status: "active",
            category: "feature",
            executions: [],
          },
        ],
      }),
    );
    await expect(
      new TaskCreateService({
        ...unlinked,
        role: "RM",
        channel: "gui",
      }).create(input),
    ).rejects.toMatchObject(error("RULE_VIOLATION"));

    await expect(
      rm.create({ ...input, assignedTo: "pm" }),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));

    const rd = new TaskCreateService({
      ...draft,
      role: "RD",
      channel: "gui",
    });
    await expect(rd.create(input)).rejects.toMatchObject(
      error("PERMISSION_DENIED"),
    );
    expect(draft.writes()).toBe(0);
    expect(unlinked.writes()).toBe(0);
  });

  it("同执行下已有同名任务时预览给出警告但不是静默创建", async () => {
    const h = lifecycleHarness(
      "memory",
      "lead",
      seed({
        tasks: [
          {
            id: 12,
            execution: 7,
            product: 42,
            module: 2,
            story: 32,
            parent: null,
            isParent: false,
            name: "【研发】手工补建任务",
            status: "wait",
            assignedTo: "dev",
            openedBy: "lead",
            type: "devel",
            mode: "single",
            pri: 3,
            estStarted: "2026-11-24",
            deadline: "2026-11-28",
            desc: `${tag}dev]</p>`,
          },
        ],
      }),
    );
    const preview = await new TaskCreateService({
      ...h,
      role: "RM",
      channel: "gui",
    }).create(input);
    expect(preview.warnings).toEqual([
      expect.objectContaining({ code: "EXISTING_TASK" }),
    ]);
    expect(h.writes()).toBe(0);
  });

  it("DM 与 DS 仅在管理模式或本人维护范围创建设计类阶段任务", async () => {
    const execution = {
      id: 7,
      project: 8,
      name: "设计迭代",
      begin: "2026-11-01",
      end: "2026-11-30",
      status: "doing",
      type: "sprint",
      teamMembers: ["manager", "design", "lead"],
    };
    const story = {
      id: 32,
      product: 42,
      module: 2,
      title: "设计需求",
      status: "active",
      category: "design" as const,
      executions: [7],
    };
    const dm = lifecycleHarness(
      "memory",
      "manager",
      seed({ executions: [execution], stories: [story] }),
    );
    const designInput = {
      ...input,
      stage: "design" as const,
      name: "设计任务",
      assignedTo: "design",
    };
    const dmPreview = await new TaskCreateService({
      ...dm,
      role: "DM",
      channel: "gui",
    }).create(designInput);
    expect(dmPreview.preview.steps[0]?.fields.name?.value).toBe(
      "【设计】设计任务",
    );
    expect(dmPreview.preview.steps[0]?.fields.type?.value).toBe("design");

    const ds = lifecycleHarness(
      "memory",
      "design",
      seed({ executions: [execution], stories: [story] }),
    );
    await expect(
      new TaskCreateService({ ...ds, role: "DS", channel: "gui" }).create({
        ...designInput,
        assignedTo: "design",
      }),
    ).resolves.toMatchObject({ kind: "task_create" });
    await expect(
      new TaskCreateService({ ...dm, role: "DM", channel: "gui" }).create({
        ...input,
        stage: "dev",
        assignedTo: "design",
      }),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  });

  it("能力被团队配置禁用或渠道为 AI 时不能进入预览", async () => {
    const h = lifecycleHarness("memory", "lead", seed());
    const disabled = {
      ...h.config,
      write: { ...h.config.write, disableCapabilities: ["task.create"] },
    };
    await expect(
      new TaskCreateService({
        ...h,
        config: disabled,
        role: "RM",
        channel: "gui",
      }).create(input),
    ).rejects.toMatchObject(error("CAPABILITY_DISABLED"));

    const runtime = createPortalLifecycle({
      ...h,
      role: "RM",
      channel: "ai",
    });
    await expect(
      runtime.invoke({ kind: "task", action: "create" }, input),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));
    expect(h.writes()).toBe(0);
  });
});
