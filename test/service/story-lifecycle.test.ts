import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationExecutor } from "../../src/services/operation.ts";
import { StoryLifecycleService } from "../../src/services/story-lifecycle.ts";
import { createInMemoryOperationStore } from "../../src/services/ports/operation-store.ts";
import {
  readStoryRoleEvidence,
  writeStoryRoleEvidence,
} from "../../src/services/portal-story-scope.ts";
import { lifecycleHarness, spec } from "./lifecycle-harness.ts";

const error = (code: string) => expect.objectContaining({ code });
afterEach(() => vi.unstubAllGlobals());

it("已关闭需求详情回读具体原因，与归并后的业务进展分别返回", async () => {
  const h = lifecycleHarness("memory", "pm", {
    stories: [
      {
        id: 31,
        product: 42,
        module: 2,
        title: "旧版报表",
        status: "closed",
        category: "feature",
        closedReason: "duplicate",
      },
    ],
  });
  const service = new StoryLifecycleService({
    ...h,
    role: "PM",
    channel: "gui",
  });
  await expect(service.inspect({ storyId: 31 })).resolves.toMatchObject({
    nativeStatus: "closed",
    progress: "已取消",
    closedReason: "duplicate",
  });
});

describe.each(["memory", "zentao"] as const)(
  "B-03 需求生命周期 (%s)",
  (backend) => {
    it("已验证的版本编辑保留其他关键词，预览与人工确认后才写入", async () => {
      const h = lifecycleHarness(backend, "pm");
      const service = new StoryLifecycleService({
        ...h,
        role: "PM",
        channel: "gui",
      });
      const p = await service.edit({
        storyId: 31,
        version: "V2.1.0",
        plan: 22,
      });
      expect(p.preview.steps.map((step) => step.action)).toEqual([
        "story.edit",
      ]);
      expect(h.writes()).toBe(0);
      await expect(service.confirm({ opId: p.opId })).rejects.toMatchObject(
        error("PREVIEW_REQUIRED"),
      );
      h.advance();
      await expect(
        service.confirm({ opId: p.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      expect((await h.provider.getStoryDetail(31)).keywords).toBe(
        "客服,版本:V2.1.0",
      );
      await service.confirm({ opId: p.opId, previewAck: true });
      expect(h.writes()).toBe(1);
    });

    it("可激活草稿并同操作指派，不让通用状态字段或普通评论伪造结构", async () => {
      const h = lifecycleHarness(backend, "design");
      const service = new StoryLifecycleService({
        ...h,
        role: "DS",
        channel: "gui",
      });
      const p = await service.transition({ storyId: 31, action: "activate" });
      expect(p.preview.steps.map(({ action }) => action)).toEqual([
        "story.activate",
        "story.assign",
      ]);
      h.advance();
      await expect(
        service.confirm({ opId: p.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      await expect(
        service.comment({ storyId: 31, comment: " <p>[bzt:meta v1 {}]</p>" }),
      ).rejects.toMatchObject(error("INVALID_INPUT"));
      const note = await service.comment({ storyId: 31, comment: "普通评论" });
      h.advance();
      await expect(
        service.confirm({ opId: note.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      const history = await service.getHistory({ storyId: 31 });
      expect(history).toMatchObject({
        version: 1,
        nativeStatus: "active",
        untrusted: true,
        history: [{ comment: "普通评论", untrusted: true }],
      });
      expect(JSON.stringify(history)).not.toContain("do-not-export");
    });
    it("已验证 SR 关联两侧均回读，目标也纳入预检", async () => {
      const h = lifecycleHarness(backend, "design");
      const service = new StoryLifecycleService({
        ...h,
        role: "DS",
        channel: "gui",
      });
      const p = await service.link({
        storyId: 31,
        targetId: 32,
        kind: "story",
      });
      h.advance();
      await expect(
        service.confirm({ opId: p.opId, previewAck: true }),
      ).resolves.toMatchObject({ status: "confirmed" });
      expect((await service.getHistory({ storyId: 31 })).links).toContainEqual(
        expect.objectContaining({ id: 32, type: "story", untrusted: true }),
      );
    });
  },
);

it("预览后发现孪生需求，激活确认说明原因并且零写入", async () => {
  const h = lifecycleHarness("zentao", "design");
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  const preview = await service.transition({ storyId: 31, action: "activate" });
  expect(preview).toMatchObject({ level: "W2", requiresPreviewAck: true });
  h.setNativeStoryTwins(",32,");
  h.advance();
  await expect(
    service.confirm({ opId: preview.opId, previewAck: true }),
  ).resolves.toMatchObject({
    status: "failed",
    steps: [
      {
        action: "story.activate",
        state: "failed",
        error: expect.stringContaining("孪生需求"),
      },
      { action: "story.assign", state: "pending" },
    ],
  });
  expect(h.writes()).toBe(0);
  expect((await h.provider.getStoryDetail(31)).status).toBe("draft");
});

it("真实适配路径拒绝所有未验证需求动作；非人工渠道不能提交评审事实", async () => {
  const h = lifecycleHarness("zentao", "manager");
  const gui = new StoryLifecycleService({ ...h, role: "DM", channel: "gui" });
  const ai = new StoryLifecycleService({ ...h, role: "DM", channel: "ai" });
  for (const invoke of [
    () => gui.edit({ storyId: 31, title: "新标题" }),
    () => gui.change({ storyId: 31, spec: { scope: "变更" } }),
    () => gui.review({ storyId: 31, result: "pass", comment: "符合" }),
    () => gui.transition({ storyId: 31, action: "reopen" }),
    () => gui.link({ storyId: 31, kind: "requirement", targetId: 36 }),
  ])
    await expect(invoke()).rejects.toMatchObject(
      error("CAPABILITY_UNVERIFIED"),
    );
  await expect(
    ai.review({ storyId: 31, result: "pass", comment: "符合" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  const p = await ai.comment({ storyId: 31, comment: "建议" });
  await expect(
    ai.confirm({ opId: p.opId, previewAck: true }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(0);
});

it("内存支持正式变更、评审、重开和关联，按历史回读确认而非仅凭回执", async () => {
  const common = {
    product: 42,
    module: 2,
    title: "需求",
    spec,
    category: "feature" as const,
  };
  const h = lifecycleHarness("memory", "manager", {
    stories: [
      {
        ...common,
        id: 31,
        status: "active",
        version: 2,
        lastEditedDate: "2026-11-24 12:00:00",
      },
      {
        ...common,
        id: 35,
        status: "reviewing",
        version: 1,
        assignedTo: "design",
        reviewers: ["manager"],
        estimate: 0,
        pri: 3,
      },
      { ...common, id: 32, status: "closed" },
      { ...common, id: 33, status: "active" },
    ],
    requirements: [{ ...common, id: 34, status: "active" }],
    capabilities: [
      "story.change",
      "story.reopen",
      "story.review",
      "story.edit.fields",
      "requirement.linkStory",
    ].map((id) => ({ id, state: "verified" as const })),
  });
  const service = new StoryLifecycleService({
    ...h,
    role: "DM",
    channel: "gui",
  });
  const apply = async (p: Promise<{ opId: string }>) => {
    const { opId } = await p;
    h.advance();
    await expect(
      service.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status: "confirmed" });
  };
  await apply(service.edit({ storyId: 31, title: "新标题", pri: 2 }));
  await apply(
    service.change({
      storyId: 31,
      spec: { scope: "新范围" },
      verify: "新验收",
    }),
  );
  await expect(
    service.review({ storyId: 31, result: "pass", comment: "评审通过" }),
  ).rejects.toMatchObject(error("RULE_VIOLATION"));
  expect(await service.getHistory({ storyId: 31 })).toMatchObject({
    version: 3,
    nativeStatus: "changing",
  });
  await apply(
    service.review({ storyId: 35, result: "pass", comment: "评审通过" }),
  );
  await apply(service.transition({ storyId: 32, action: "reopen" }));
  await apply(service.link({ storyId: 31, kind: "story", targetId: 33 }));
  await apply(service.link({ storyId: 31, kind: "requirement", targetId: 34 }));
  expect((await h.provider.getStoryDetail(31)).spec).toContain(
    "[bzt:v1 maintainer=design;receiver=lead]",
  );
  expect(await service.getHistory({ storyId: 31 })).toMatchObject({
    version: 3,
    links: expect.arrayContaining([
      expect.objectContaining({ id: 33, type: "story" }),
      expect.objectContaining({ id: 34, type: "requirement" }),
    ]),
  });
  const reviewed = await service.getHistory({ storyId: 35 });
  expect(reviewed.nativeStatus).toBe("active");
  expect(reviewed.progress).toBe("未就绪");
  expect(reviewed).toMatchObject({
    completeness: "complete",
    history: [
      expect.objectContaining({ comment: "评审通过", untrusted: true }),
    ],
  });
});

it("服务拒绝伪造职责、越权对象或只读预检", async () => {
  const h = lifecycleHarness("memory", "feedback");
  await expect(
    new StoryLifecycleService({ ...h, role: "DS", channel: "gui" }).comment({
      storyId: 31,
      comment: "越权",
    }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  await expect(
    new StoryLifecycleService({
      ...h,
      role: "FB",
      channel: "gui",
      readOnly: true,
    }).comment({ storyId: 31, comment: "只读" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(0);
});

it("B-02 限制跨职责、跨工具确认与排除配套指派，且不更改预览", async () => {
  const h = lifecycleHarness("memory", "design");
  h.config.roles.DM = ["design"];
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  const p = await service.transition({ storyId: 31, action: "activate" });
  const legacy = new OperationExecutor({
    ...h,
    baseUrl: h.provider.baseUrl,
    gateway: h.provider.createOperationGateway({
      account: "design",
      storyRoles: h.store.storyRoles,
    }),
  });
  h.advance();
  const confirm = { opId: p.opId, previewAck: true };
  await expect(legacy.confirm(confirm)).rejects.toMatchObject(
    error("PERMISSION_DENIED"),
  );
  await expect(
    new StoryLifecycleService({ ...h, role: "DM", channel: "gui" }).confirm(
      confirm,
    ),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  await expect(
    service.confirm({ ...confirm, excludeSteps: [2] }),
  ).rejects.toMatchObject(error("INVALID_INPUT"));
  expect(h.store.operationSteps.list(p.opId).map(({ state }) => state)).toEqual(
    ["pending", "pending"],
  );
  expect(h.writes()).toBe(0);
  await expect(service.confirm(confirm)).resolves.toMatchObject({
    status: "confirmed",
  });
});

it("B-03 目标在预检和确认之间变化则拒绝，且不会复用旧文本覆盖新版本", async () => {
  const h = lifecycleHarness("memory", "design");
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  const prepared = await service.comment({ storyId: 31, comment: "需要核对" });
  await h.provider
    .createOperationGateway({
      account: "design",
      storyRoles: h.store.storyRoles,
    })
    .write({
      opId: "external",
      seq: 1,
      id: 31,
      step: {
        action: "story.edit",
        type: "story",
        product: 42,
        id: 31,
        fields: { keywords: { value: "同一秒更新", origin: "user" } },
      },
    });
  h.advance();
  await expect(
    service.confirm({ opId: prepared.opId, previewAck: true }),
  ).rejects.toMatchObject(error("PLAN_STALE"));
  expect(h.writes()).toBe(1);
});

it("B-03 历史缺执行任务证据时明确部分完成，不将原生 active 当作研发进展", async () => {
  const h = lifecycleHarness("memory", "design", {
    readFaults: { "tasks:7": { code: "offline" } },
  });
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  await expect(service.getHistory({ storyId: 31 })).resolves.toMatchObject({
    nativeStatus: "draft",
    progress: "未就绪",
    completeness: "partial",
    gaps: [{ source: "tasks:7" }],
  });
});

it.each(["memory", "zentao"] as const)(
  "B-02 正文和跟踪缓存不能授予本人维护权限（%s）",
  async (backend) => {
    const h = lifecycleHarness(backend, "design");
    h.store.cache.delete("story-role-evidence-v1:31");
    h.store.storyRoles.upsert({
      storyId: 31,
      maintainer: "design",
      receiver: "lead",
      updatedAt: h.clock(),
    });
    const service = new StoryLifecycleService({
      ...h,
      role: "DS",
      channel: "gui",
    });
    await expect(service.getHistory({ storyId: 31 })).rejects.toMatchObject(
      error("PERMISSION_DENIED"),
    );
    await expect(
      service.comment({ storyId: 31, comment: "无授权" }),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));
    expect(h.writes()).toBe(0);
  },
);

it("B-02 预览后接收人失去研发职责时不激活也不指派", async () => {
  const h = lifecycleHarness("memory", "design");
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  const { opId } = await service.transition({
    storyId: 31,
    action: "activate",
  });
  h.config.roles.RM = [];
  h.advance();
  await expect(
    service.confirm({ opId, previewAck: true }),
  ).rejects.toMatchObject(error("MISSING_REQUIRED"));
  expect(h.writes()).toBe(0);
  expect((await h.provider.getStoryDetail(31)).status).toBe("draft");
});

it("B-02 保留受管设计组授权但不继承其他模块的管理权", async () => {
  const h = lifecycleHarness("memory", "manager");
  h.config.teams.design = {
    name: "设计",
    lead: "manager",
    members: ["design"],
  };
  h.config.modules["42:2"]!.designLead = "design";
  const service = new StoryLifecycleService({
    ...h,
    role: "DM",
    channel: "gui",
  });
  const { opId } = await service.comment({ storyId: 31, comment: "请核对" });
  h.config.modules["42:2"]!.designLead = "other";
  h.advance();
  await expect(
    service.confirm({ opId, previewAck: true }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(0);
});

it("B-02 详情给出真实字段，可选计划按当前对象授权，读取不落操作记录", async () => {
  const h = lifecycleHarness("memory", "pm");
  const service = new StoryLifecycleService({
    ...h,
    role: "PM",
    channel: "gui",
  });
  await expect(service.inspect({ storyId: 31 })).resolves.toMatchObject({
    id: 31,
    title: "查询",
    spec,
    nativeStatus: "draft",
    actions: expect.arrayContaining([
      { action: "edit", enabled: true, fields: ["plan", "version"] },
      expect.objectContaining({ action: "change", enabled: false }),
    ]),
    untrusted: true,
  });
  await expect(
    service.candidates({ storyId: 31, kind: "plan" }),
  ).resolves.toMatchObject({
    ok: true,
    kind: "plan",
    completeness: "complete",
    items: [expect.objectContaining({ id: 22 })],
  });
  await expect(
    service.candidates({ storyId: 31, kind: "module" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(
    h.store.operations.listRecent("pm", h.provider.instanceHash, 10),
  ).toEqual([]);
  expect(h.writes()).toBe(0);
});

it("B-02 内存操作库仅在本账号与实例保留已确认角色证据", () => {
  const location = { account: "design", instanceHash: "fixture-a" };
  const clock = () => 1_000;
  const owner = createInMemoryOperationStore({ ...location, clock });
  const otherAccount = createInMemoryOperationStore({
    ...location,
    account: "other",
    clock,
  });
  const otherInstance = createInMemoryOperationStore({
    ...location,
    instanceHash: "fixture-b",
    clock,
  });
  const story = { id: 31, product: 42 };
  writeStoryRoleEvidence(owner.cache, story, { maintainer: "design" }, clock());
  expect(readStoryRoleEvidence(owner.cache, story)).toMatchObject({
    maintainer: "design",
  });
  expect(
    readStoryRoleEvidence(owner.cache, { ...story, product: 43 }),
  ).toBeUndefined();
  expect(readStoryRoleEvidence(otherAccount.cache, story)).toBeUndefined();
  expect(readStoryRoleEvidence(otherInstance.cache, story)).toBeUndefined();
  expect(owner.cache.delete("story-role-evidence-v1:31")).toBe(true);
  expect(readStoryRoleEvidence(owner.cache, story)).toBeUndefined();
});

it("B-02 预览使用可信接收人，确认不沿用已变化的合法候选", async () => {
  const h = lifecycleHarness("memory", "design", {
    stories: [
      {
        id: 31,
        product: 42,
        module: 2,
        title: "查询",
        status: "draft",
        spec: spec.replace("receiver=lead", "receiver=other"),
      },
    ],
  });
  h.config.roles.RM = ["lead", "other"];
  const service = new StoryLifecycleService({
    ...h,
    role: "DS",
    channel: "gui",
  });
  const { opId, preview } = await service.transition({
    storyId: 31,
    action: "activate",
  });
  expect(preview.steps[1]?.fields.assignedTo).toMatchObject({ value: "lead" });
  writeStoryRoleEvidence(
    h.store.cache,
    { id: 31, product: 42 },
    { receiver: "other" },
    h.clock() + 1,
  );
  h.advance();
  await expect(
    service.confirm({ opId, previewAck: true }),
  ).rejects.toMatchObject(error("PLAN_STALE"));
  expect(h.writes()).toBe(0);
});
