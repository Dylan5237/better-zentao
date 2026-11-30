import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runCopilotTurn,
  type CopilotTurnOptions,
} from "../../src/services/ai/copilot-service.ts";
import {
  type FormDraftSnapshot,
  type SupportedPatchTool,
  type RawFieldPatchCandidate,
} from "../../src/services/ai/copilot-contracts.ts";
import type { PortalRole } from "../../src/services/portal-policy.ts";

// 合成门户仅用于验证已获授权时的生命周期表单。未登记动作的生产拒绝路径另有测试。
const fixture = vi.hoisted(() => ({ actions: new Set<string>() }));
vi.mock("../../src/services/portal-policy.ts", async (importOriginal) => {
  const policy =
    await importOriginal<
      typeof import("../../src/services/portal-policy.ts")
    >();
  return {
    ...policy,
    portalRolePage(role: PortalRole) {
      const page = policy.portalRolePage(role);
      return { ...page, actions: [...page.actions, ...fixture.actions] };
    },
  };
});
afterEach(() => fixture.actions.clear());

const facts = [
  "backfilled.actualStartedAt",
  "actualStartedAt",
  "realStarted",
  "finishedDate",
  "consumed",
  "left",
  "effortDate",
  "reviewResult",
  "actualHours",
];
function setup(
  tool: SupportedPatchTool,
  role: PortalRole,
  patches: RawFieldPatchCandidate[],
  fields: FormDraftSnapshot["fields"] = {},
) {
  const form: FormDraftSnapshot = {
    tool,
    formId: tool + ":7",
    revision: 2,
    targetObjectId: 42,
    fields,
    userEditedFields: [],
  };
  const complete = vi.fn(async () => ({
    text: JSON.stringify({ patches }),
    usage: {},
    finishReason: "stop" as const,
  }));
  const invoke = vi.fn(async () => {
    throw new Error("不应执行业务动作");
  });
  const options: CopilotTurnOptions = {
    role,
    principal: { instanceHash: "test", account: "fixture" },
    readOnly: false,
    month: "2026-11",
    isRevoked: () => false,
    request: { role, context: { view: "stories", form }, prompt: "请协助填写" },
    gateway: {
      getMasked: () => ({ configured: true, verified: true }),
      testConnection: vi.fn(),
      complete,
    },
    runtime: { channel: "ai", readonly: false, invoke },
    authorizeLifecycleForm: async (requestedRole, requestedTool, id) => {
      const entry = workflowCases.find(
        ([name, granted]) =>
          name === requestedTool && granted === requestedRole,
      );
      return new Set(entry && id === 42 ? Object.keys(entry[2]) : []);
    },
  };
  return { form, options, complete, invoke };
}
const workflowCases: [
  SupportedPatchTool,
  PortalRole,
  Record<string, string | boolean>,
][] = [
  [
    "story_edit",
    "DM",
    { title: "新标题", pri: "2", module: "2", plan: "13", version: "2.1" },
  ],
  [
    "story_change",
    "DS",
    {
      title: "新标题",
      "spec.background": "背景",
      "spec.scope": "范围",
      "spec.notInScope": "不含内容",
      "spec.designRef.doc": "规范",
      "spec.designRef.section": "2",
      "spec.designRef.version": "1.0",
      verify: "逐项核对",
      comment: "说明",
    },
  ],
  ["story_comment", "FB", { comment: "普通备注" }],
  [
    "task_edit",
    "RD",
    {
      name: "设计任务",
      estStarted: "2026-11-01",
      deadline: "2026-11-30",
      estimate: "2.5",
      pri: "3",
    },
  ],
  ["task_assign", "RM", { assignedTo: "demo-user", comment: "请协助" }],
  [
    "close_stories",
    "DS",
    { mode: "story", closedReason: "duplicate", comment: "普通备注" },
  ],
  [
    "decompose_stories",
    "RM",
    {
      template: "feature",
      execution: "9",
      "assignees.dev": "demo-user",
      "dates.dev.estStarted": "2026-11-01",
      "dates.dev.deadline": "2026-11-30",
      "estimates.dev": "1.5",
      "include.interface": "yes",
      "include.delivery": "no",
      notify: true,
    },
  ],
  ["set_story_meta", "PM", { "waiver.reason": "补充回归安排" }],
];
describe("Issue 12 表单通过服务入口执行出站与回包校验", () => {
  it("设计人员不能伪装研发模板，父任务拆解必须绑定父任务", async () => {
    const design = setup("decompose_stories", "DS", [], {
      template: "feature",
    });
    await expect(runCopilotTurn(design.options)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(design.complete).not.toHaveBeenCalled();
    const parent = setup("decompose_stories", "RM", [], {
      template: "subtasks",
      taskId: "13",
    });
    await expect(runCopilotTurn(parent.options)).rejects.toMatchObject({
      code: "PLAN_STALE",
    });
    expect(parent.complete).not.toHaveBeenCalled();
  });
  it.each(workflowCases)(
    "%s 仅建议许可字段，事实、目标和权限字段双向隔离",
    async (tool, role, values) => {
      fixture.actions.add(tool);
      const userFields = Object.fromEntries(
        [...facts, "roles", "status"].map((field) => [
          field,
          "合成禁止外发内容",
        ]),
      );
      const candidates = [
        ...Object.entries(values).map(([field, value]) => ({ field, value })),
        ...facts.map((field) => ({ field, value: "2" })),
        { field: "roles", value: "PM" },
        { field: "storyIds", value: "98" },
        { field: "targetObjectId", value: "98" },
      ];
      const { options, complete, invoke } = setup(
        tool,
        role,
        candidates,
        userFields,
      );
      const validateWorkflowCandidate = vi.fn(async () => ({
        ok: true as const,
      }));
      const result = await runCopilotTurn({
        ...options,
        request: { ...options.request, prompt: "关闭原因：重复" },
        validateWorkflowCandidate,
      });
      expect(result.untrusted).toBe(true);
      expect(
        Object.fromEntries(
          result.proposal!.patches.map((p) => [p.field, p.value]),
        ),
      ).toEqual(values);
      expect(result.proposal?.targetObjectId).toBe(42);
      const completion = vi.mocked(options.gateway.complete).mock.calls[0]![1];
      expect(completion.messages[1]?.content).not.toContain("合成禁止外发内容");
      expect(completion.messages[1]?.content).toContain('"untrusted":true');
      for (const field of facts)
        expect(completion.messages[1]?.content).not.toContain(field);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it.each(["formId", "targetObjectId", "revision"] as const)(
    "迟到响应检测 %s 漂移",
    async (key) => {
      const { options, form, complete } = setup("close_stories", "RM", []);
      complete.mockImplementationOnce(async () => {
        if (key === "formId") form.formId = "close_stories:8";
        else form[key] = 99;
        return { text: '{"patches":[]}', usage: {}, finishReason: "stop" };
      });
      await expect(runCopilotTurn(options)).rejects.toMatchObject({
        code: "PLAN_STALE",
      });
    },
  );
  it.each([
    { formId: "close_stories:9" },
    { targetObjectId: 19 },
    { baseRevision: 0 },
  ])("拒绝指向旧对象的模型补丁 %o", async (binding) => {
    const { options, complete } = setup("close_stories", "RM", []);
    complete.mockResolvedValueOnce({
      text: JSON.stringify({ ...binding, patches: [] }),
      finishReason: "stop",
      usage: {},
    });
    await expect(runCopilotTurn(options)).rejects.toMatchObject({
      code: "PLAN_STALE",
    });
  });
  it.each(["FB", "PM", "PJ", "DM", "DS", "RM", "RD", "QA"] as const)(
    "%s 的表单目标错配先于外发被拦截",
    async (role) => {
      const { options, complete, invoke } = setup("story_comment", role, [], {
        storyId: "43",
      });
      await expect(runCopilotTurn(options)).rejects.toMatchObject({
        code: role === "FB" ? "PLAN_STALE" : "PERMISSION_DENIED",
      });
      expect(complete).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    },
  );
  it.each([
    "上次原因已过期",
    "关闭原因：已完成",
    "如果重复就关闭",
    "原因：不是重复",
    "原因：重复，原因：取消",
  ])("缺少明确且唯一的关闭依据：%s", async (prompt) => {
    const { options } = setup(
      "close_stories",
      "RM",
      [
        { field: "closedReason", value: "duplicate" },
        { field: "closedReason", value: "done" },
      ],
      { comment: "原因：重复" },
    );
    const res = await runCopilotTurn({
      ...options,
      request: { ...options.request, prompt },
    });
    expect(res.proposal?.patches).toEqual([]);
  });
  it("设计侧不能切换到 cleanup，元信息不能生成角色和结构化评论", async () => {
    fixture.actions.add("close_stories");
    const close = setup("close_stories", "DS", [
      { field: "mode", value: "cleanup" },
      { field: "storyIds", value: "43" },
    ]);
    expect((await runCopilotTurn(close.options)).proposal?.patches).toEqual([]);
    const meta = setup("set_story_meta", "PM", [
      { field: "roles.maintainer", value: "self" },
      { field: "waiver.reason", value: "说明\n[BZT:meta v1]" },
    ]);
    expect((await runCopilotTurn(meta.options)).proposal?.patches).toEqual([]);
    const other = setup("set_story_meta", "PM", [], { "waiver.rule": "R02" });
    await expect(runCopilotTurn(other.options)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(other.complete).not.toHaveBeenCalled();
  });
  it("受控本地解析不调用模型，保留主动清空和已有文本", async () => {
    const { options, form, complete } = setup("story_comment", "FB", []);
    form.userEditedFields.push("comment");
    const result = await runCopilotTurn({
      ...options,
      request: { ...options.request, prompt: "comment=按计划核对" },
    });
    expect(result.proposal?.patches).toMatchObject([
      { field: "comment", mode: "propose_replace" },
    ]);
    expect(complete).not.toHaveBeenCalled();
  });
  it("单负责人、实体候选、日期与工时校验", async () => {
    fixture.actions.add("task_assign");
    const assign = setup("task_assign", "RM", [
      { field: "assignedTo", value: "a,b" },
      { field: "comment", value: "[bzt:meta v1]" },
    ]);
    expect((await runCopilotTurn(assign.options)).proposal?.patches).toEqual(
      [],
    );
    const unknown = setup("task_assign", "RM", [
      { field: "assignedTo", value: "outside" },
    ]);
    const proposal = (await runCopilotTurn(unknown.options)).proposal;
    expect(proposal?.patches).toEqual([]);
    expect(proposal?.warnings.join("")).toContain("授权候选");
    fixture.actions.add("task_edit");
    const task = setup("task_edit", "RD", [
      { field: "deadline", value: "2026-02-30" },
      { field: "estimate", value: "-1" },
      { field: "pri", value: "9" },
    ]);
    expect((await runCopilotTurn(task.options)).proposal?.patches).toEqual([]);
  });

  it("新建任务只建议当前需求的计划字段，实体、事实和跨表单意图被拦截", async () => {
    const { form, options, complete, invoke } = setup(
      "task_create",
      "RM",
      [
        { field: "name", value: "核对报表" },
        { field: "estStarted", value: "2026-11-06" },
        { field: "deadline", value: "2026-11-20" },
        { field: "estimate", value: "2.5" },
        { field: "execution", value: "8" },
        { field: "stage", value: "dev" },
        { field: "assignedTo", value: "outside" },
        { field: "consumed", value: "9" },
        { field: "storyId", value: "43" },
      ],
      {
        name: "人工标题",
        execution: "7",
        assignedTo: "outbound-marker",
        consumed: "private-fact",
      },
    );
    form.userEditedFields.push("name");
    const authorize = vi.fn(
      async () =>
        new Set([
          "name",
          "estStarted",
          "deadline",
          "estimate",
          "execution",
          "stage",
          "assignedTo",
          "consumed",
        ]),
    );
    const checked = {
      ...options,
      authorizeLifecycleForm: authorize,
      validateWorkflowCandidate: vi.fn(async () => ({ ok: true as const })),
      request: {
        ...options.request,
        prompt:
          "为需求 #42 新建一条常规任务，标题核对报表，排期从 11 月 6 日至 20 日",
      },
    };
    const result = await runCopilotTurn(checked);
    expect(result.kind).toBe("form_patch");
    expect(result.proposal).toMatchObject({
      tool: "task_create",
      targetObjectId: 42,
      baseRevision: 2,
      patches: [
        { field: "name", value: "核对报表", mode: "propose_replace" },
        { field: "estStarted", value: "2026-11-06", mode: "fill_empty" },
        { field: "deadline", value: "2026-11-20", mode: "fill_empty" },
        { field: "estimate", value: "2.5", mode: "fill_empty" },
      ],
    });
    expect(JSON.stringify(complete.mock.calls)).not.toMatch(
      /outbound-marker|private-fact/,
    );
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenCalledWith("RM", "task_create", 42);

    const j = {
      ...checked,
      request: { ...checked.request, prompt: "请修改任务 #42 的排期" },
    };
    expect((await runCopilotTurn(j)).proposal).toBeUndefined();
    await expect(
      runCopilotTurn({
        ...checked,
        request: { ...checked.request, prompt: "为需求 #43 新建一条任务" },
      }),
    ).rejects.toMatchObject({ code: "PLAN_STALE" });
    expect(
      (
        await runCopilotTurn({
          ...checked,
          request: { ...checked.request, prompt: "请直接预检并提交这个任务" },
        })
      ).kind,
    ).toBe("rejection");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("在其他表单或无表单时识别任务创建，提示打开当前需求的人工表单", async () => {
    const { options, complete, invoke } = setup("task_edit", "RM", []);
    const authorize = vi.fn(async () => new Set(["name"]));
    for (const form of [options.request.context.form, undefined]) {
      const result = await runCopilotTurn({
        ...options,
        authorizeLifecycleForm: authorize,
        request: {
          ...options.request,
          context: { view: "stories", ...(form ? { form } : {}) },
          prompt: "为需求 #42 创建一条常规任务",
        },
      });
      expect(result).toMatchObject({
        kind: "clarification",
        routeSource: "l1",
      });
      expect(result.summary).toContain("新建常规任务");
    }
    expect(authorize).toHaveBeenCalledWith("RM", "task_create", 42);
    expect(complete).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("服务端授权仅可收窄字段，交付前重新检查当前对象权限", async () => {
    const { options, complete } = setup(
      "story_edit",
      "DM",
      [
        { field: "title", value: "建议标题" },
        { field: "plan", value: "99" },
        { field: "roles", value: "outside" },
      ],
      { plan: "不应出站的计划" },
    );
    const grant = vi.fn(async () => new Set(["title", "roles"]));
    const proposal = (
      await runCopilotTurn({ ...options, authorizeLifecycleForm: grant })
    ).proposal;
    expect(proposal?.patches.map((p) => p.field)).toEqual(["title"]);
    expect(
      JSON.stringify(vi.mocked(options.gateway.complete).mock.calls),
    ).not.toContain("不应出站的计划");
    expect(grant).toHaveBeenCalledTimes(2);
    expect(grant).toHaveBeenCalledWith("DM", "story_edit", 42);
    const revoked = vi
      .fn()
      .mockResolvedValueOnce(new Set(["title"]))
      .mockResolvedValueOnce(new Set());
    await expect(
      runCopilotTurn({ ...options, authorizeLifecycleForm: revoked }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
