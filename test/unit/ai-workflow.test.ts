import { describe, expect, it, vi } from "vitest";
import {
  supportedPatchToolSchema,
  projectOutboundFormFields,
  validateFormPatchProposal,
} from "../../src/services/ai/copilot-contracts.ts";
import { createIntentRouter } from "../../src/services/ai/intent-router.ts";
import { portalRolePage } from "../../src/services/portal-policy.ts";

const forms = [
  "decompose_stories",
  "close_stories",
  "set_story_meta",
  "story_edit",
  "story_change",
  "story_comment",
  "task_edit",
  "task_assign",
] as const;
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
const roles = ["FB", "PM", "PJ", "DM", "DS", "RM", "RD", "QA"] as const;
const context = {
  account: "synthetic",
  instanceHash: "demo",
  roles: ["RM"],
  currentMonth: "2026-11",
  summary: {},
};

describe("Issue 12 原位协作", () => {
  it.each(roles)("%s 不能向模型投影未在门户授权的动作", (role) => {
    for (const tool of forms) {
      if (!portalRolePage(role).actions.some((action) => action === tool))
        expect(() =>
          projectOutboundFormFields(tool, role, { comment: "合成数据" }, 42),
        ).toThrow(/无权/u);
    }
  });
  it.each(forms)("受控表单 %s", (tool) => {
    expect(supportedPatchToolSchema.safeParse(tool).success).toBe(true);
  });
  it.each(["task_record_effort", "story_review", "task.finish"])(
    "人工专属动作 %s",
    (tool) => {
      expect(supportedPatchToolSchema.safeParse(tool).success).toBe(false);
    },
  );
  it.each(roles)("%s 的提需投影剥离每项事实与未授权字段", (role) => {
    const fields = Object.fromEntries(
      [...facts, "roles", "status"].map((name) => [name, "private"]),
    );
    expect(projectOutboundFormFields("create_story", role, fields)).toEqual({});
  });
  it("设计侧只建议设计阶段，已有关闭的通知开关必须显式替换", () => {
    const p = validateFormPatchProposal({
      proposalId: "p",
      role: "DS",
      readOnly: false,
      targetFormId: "decompose_stories:1",
      targetTool: "decompose_stories",
      baseRevision: 1,
      targetObjectId: 42,
      currentForm: {
        formId: "decompose_stories:1",
        tool: "decompose_stories",
        revision: 1,
        targetObjectId: 42,
        fields: { notify: false },
        userEditedFields: [],
      },
      candidates: [
        { field: "template", value: "feature" },
        { field: "estimates.dev", value: "3" },
        { field: "notify", value: true },
        { field: "estimates.design", value: "2" },
        ...facts.map((field) => ({ field, value: "x" })),
      ],
    });
    expect(p.patches.map((x) => [x.field, x.mode])).toEqual([
      ["notify", "propose_replace"],
      ["estimates.design", "fill_empty"],
    ]);
    for (const field of facts)
      expect(p.warnings).toContainEqual(expect.stringContaining(field));
  });
});

describe("Issue 12 三层意图路由", () => {
  it("L2 将省略对象的同一短语分别绑定到当前需求或任务", async () => {
    const classify = vi.fn(async () => ({ kind: "ambiguous" as const }));
    const router = createIntentRouter({ classify });
    for (const [target, intent] of [
      [{ storyId: 42 }, "assign_story"],
      [{ taskId: 42 }, "manage_task"],
    ] as const) {
      expect(
        await router.route({ text: "换个接手人", ...target }, context),
      ).toMatchObject({ source: "l2", intent });
    }
    expect(classify).not.toHaveBeenCalled();
    expect(
      await router.route(
        { text: "换个接手人", storyId: 42, taskId: 3 },
        context,
      ),
    ).toMatchObject({ kind: "clarification" });
  });
  const cases = [
    ["指派需求 #42", "assign_story"],
    ["关闭需求 #42", "close_story"],
    ["拆解需求 #42", "decompose_story"],
    ["给需求 #42 写备注", "edit_story"],
    ["改派任务 #42", "manage_task"],
  ] as const;
  it.each(cases)("%s 命中 %s", async (text, intent) => {
    const classify = vi.fn();
    expect(
      await createIntentRouter({ classify }).route({ text }, context),
    ).toMatchObject({ kind: "routed", intent, source: "l1" });
    expect(classify).not.toHaveBeenCalled();
  });
  it.each(cases)("L3 可识别 %s 并追问缺少的对象", async (_text, intent) => {
    const router = createIntentRouter({
      classify: async () => ({ kind: "label", intent, confidence: "medium" }),
    });
    expect(await router.route({ text: "请协助办理" }, context)).toMatchObject({
      kind: "routed",
      intent,
      source: "l3",
      missing: expect.arrayContaining([
        expect.objectContaining({
          field: intent === "manage_task" ? "taskId" : "storyId",
        }),
      ]),
    });
  });
  it("并列动作即便模型返回单个标签也不得择一", async () => {
    const router = createIntentRouter({
      classify: async () => ({
        kind: "label",
        intent: "close_story",
        confidence: "high",
      }),
    });
    expect(
      (await router.route({ text: "关闭需求 #42，顺便改派任务 #51" }, context))
        .kind,
    ).not.toBe("routed");
    expect(
      (
        await router.decompose(
          { text: "关闭需求 #42，顺便改派任务 #51" },
          context,
        )
      ).map((i) => i.kind === "routed" && i.intent),
    ).toEqual(["close_story", "manage_task"]);
  });
});
