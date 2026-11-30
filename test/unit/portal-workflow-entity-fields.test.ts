import { expect, it, vi } from "vitest";
// @ts-expect-error Browser-native JavaScript module.
import { buildLegacyWorkflowFields } from "../../web/workflow-entity-fields.js";

class TestNode {
  name = "";
  type = "";
  value = "";
  hidden = false;
  disabled = false;
  title = "";
  maxLength = 0;
  readonly children: TestNode[] = [];
  private readonly listeners = new Map<string, Array<() => unknown>>();
  constructor(public textContent = "") {}
  append(...items: TestNode[]) {
    this.children.push(...items);
  }
  replaceChildren(...items: TestNode[]) {
    this.children.splice(0, this.children.length, ...items);
  }
  setAttribute() {}
  getAttribute() {
    return null;
  }
  addEventListener(name: string, action: () => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), action]);
  }
  click() {
    for (const action of this.listeners.get("click") ?? []) action();
  }
  dispatchEvent() {}
}
const make = (_tag: string, text?: string) => new TestNode(text);
const inputs = (items: object[] = [], extra: Record<string, unknown> = {}) => ({
  ok: true,
  items,
  completeness: "complete",
  ...extra,
});

it("移交按需求与目标归属加载接收人，搜索输入不提交为身份", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) =>
      request.kind === "person"
        ? inputs([{ account: "lead", realname: "研发主管" }])
        : inputs(),
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  const product = fields.control({
    name: "feature.product",
    label: "目标产品",
  });
  const module = fields.control({ name: "feature.module", label: "目标模块" });
  expect(receiver.control.type).toBe("hidden");
  await receiver.load("主管");
  expect(lifecycleCandidates).not.toHaveBeenCalled();
  story.control.value = "101";
  product.control.value = "29";
  module.control.value = "3";
  await receiver.load("主管");
  expect(lifecycleCandidates).toHaveBeenCalledWith("story", {
    operation: "handoff_story",
    mode: "from_design",
    kind: "person",
    storyId: 101,
    product: 29,
    module: 3,
    query: "主管",
    limit: 40,
  });
  expect(receiver.control.value).toBe("");
});

it("批量拆解按所选执行校验阶段人员，L4 选择绑定已有父任务", async () => {
  const lifecycleCandidates = vi.fn(async () => inputs());
  const openWorkflowParent = vi.fn();
  let template = "design";
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "decompose_stories",
    role: "RM",
    initial: { taskId: 117 },
    template: () => template,
    options: { lifecycleCandidates, openWorkflowParent },
  });
  const stories = fields.control({
    name: "storyIds",
    label: "待拆解需求",
    required: true,
  });
  const execution = fields.control({ name: "execution", label: "所属执行" });
  const assignee = fields.control({
    name: "assignees.design",
    label: "设计负责人",
  });
  stories.control.value = "101, 102";
  await execution.load("");
  expect(lifecycleCandidates).toHaveBeenLastCalledWith("story", {
    operation: "decompose_stories",
    template: "design",
    kind: "execution",
    storyIds: [101, 102],
    query: "",
    limit: 40,
  });
  execution.control.value = "7";
  await assignee.load("小王");
  expect(lifecycleCandidates).toHaveBeenLastCalledWith("story", {
    operation: "decompose_stories",
    template: "design",
    kind: "person",
    storyIds: [101, 102],
    execution: 7,
    query: "小王",
    limit: 40,
  });
  template = "subtasks";
  const parent = fields.control({ name: "taskId", label: "父任务编号" });
  const button = parent.wrapper.children.find(
    (node: TestNode) => node.type === "button",
  );
  button?.click();
  expect(openWorkflowParent).toHaveBeenCalledWith(117);
  expect(fields.issue()).toMatchObject({ fieldName: "taskId" });
});

it("没有授权目录时不退回任意文本并阻止预检", async () => {
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: { storyId: 101, receiver: "lead" },
    mode: () => "from_design",
    options: {},
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  expect(story.control.type).toBe("hidden");
  expect(receiver.control.type).toBe("hidden");
  story.control.value = "101";
  receiver.control.value = "lead";
  await story.load("");
  const issue = fields.issue();
  expect(issue?.fieldName).toBe("storyId");
  expect(issue?.message).toContain("当前入口无法读取授权目录");
  expect(issue?.message).toContain("重新打开表单");
});

it("移交预置对象不在当前页时精确核验后才放行", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string; query: string }) => {
      if (request.kind === "story")
        return request.query === "101"
          ? inputs([{ id: 101, title: "按部门筛选" }])
          : inputs([{ id: 102, title: "另一需求" }]);
      return inputs([{ account: "lead", realname: "研发主管" }]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  receiver.control.value = "lead";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  await vi.waitFor(() => expect(receiver.verified()).toBe(true));
  expect(fields.issue()).toBeUndefined();
  expect(lifecycleCandidates).toHaveBeenCalledWith(
    "story",
    expect.objectContaining({ kind: "story", query: "101" }),
  );
});

it("拆解执行随需求变化失效时保留原值并阻止静默扩大", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string; storyIds?: number[] }) => {
      if (request.kind === "story")
        return inputs([
          { id: 101, title: "需求" },
          { id: 102, title: "另一需求" },
        ]);
      if (request.kind === "execution")
        return inputs(
          request.storyIds?.includes(102) ? [] : [{ id: 315, name: "执行 A" }],
        );
      return inputs([]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "decompose_stories",
    role: "RM",
    initial: {},
    template: () => "design",
    options: { lifecycleCandidates },
  });
  const stories = fields.control({
    name: "storyIds",
    label: "待拆解需求",
    required: true,
  });
  const execution = fields.control({ name: "execution", label: "所属执行" });
  stories.control.value = "101";
  await stories.load("");
  await vi.waitFor(() => expect(stories.verified()).toBe(true));
  execution.control.value = "315";
  await execution.load("");
  await vi.waitFor(() => expect(execution.verified()).toBe(true));
  expect(fields.issue()).toBeUndefined();

  stories.control.value = "101, 102";
  await execution.load("");
  await vi.waitFor(() => expect(execution.value()).toBe("315"));
  expect(fields.issue()).toMatchObject({ fieldName: "execution" });

  execution.control.value = "";
  expect(fields.issue()).toBeUndefined();
});

it("人员目录 partial 时即使接收人可选也不能进预检", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) =>
      request.kind === "person"
        ? {
            ...inputs([{ account: "lead", realname: "研发主管" }]),
            completeness: "partial",
            gaps: [{ source: "users", reason: "人员目录读取失败" }],
          }
        : inputs([{ id: 101, title: "需求" }]),
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  const issue = fields.issue();
  expect(issue).toMatchObject({ fieldName: "receiver" });
  expect(issue?.message).toContain("人员目录读取失败");
});

it("目录读取失败后可重试并恢复正式预检", async () => {
  let fail = true;
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) => {
      if (fail) throw new Error("目录暂不可用");
      if (request.kind === "person")
        return inputs([{ account: "lead", realname: "研发主管" }]);
      return inputs([{ id: 101, title: "需求" }]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  receiver.control.value = "lead";
  await story.load("");
  expect(fields.issue()?.message).toContain("目录暂不可用");

  fail = false;
  const retry = story.wrapper.children.find(
    (node: TestNode) => node.textContent === "重试",
  );
  retry?.click();
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  await vi.waitFor(() => expect(receiver.verified()).toBe(true));
  expect(fields.issue()).toBeUndefined();
});

it("唯一合法默认接收人显示账号姓名与来源，并可沿用默认预检", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) =>
      request.kind === "person"
        ? inputs([{ account: "lead", realname: "研发主管" }], {
            default: {
              account: "lead",
              realname: "研发主管",
              source: "sole-rm",
            },
          })
        : inputs([{ id: 101, title: "需求" }]),
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  await vi.waitFor(() => expect(receiver.issue()).toBeUndefined());
  const status = receiver.wrapper.children.find((node: TestNode) =>
    node.textContent.includes("默认接收人"),
  );
  expect(status?.textContent).toContain("默认接收人：研发主管（lead）");
  expect(status?.textContent).toContain("唯一授权研发主管");
  expect(receiver.control.value).toBe("");
  expect(fields.issue()).toBeUndefined();
});

it("授权目录为空时提示团队/模块配置并阻断预检", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) =>
      request.kind === "person"
        ? inputs([])
        : inputs([{ id: 101, title: "需求" }]),
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  const issue = fields.issue();
  expect(issue).toMatchObject({ fieldName: "receiver" });
  expect(issue?.message).toContain("团队");
  expect(issue?.message).toContain("模块");
  expect(
    receiver.wrapper.children.some((node: TestNode) =>
      node.textContent.includes("没有合法的研发接收人"),
    ),
  ).toBe(true);
});

it("多候选无默认时要求人工选择，手动选人后放行", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) =>
      request.kind === "person"
        ? inputs([
            { account: "lead", realname: "研发主管" },
            { account: "lead2", realname: "研发乙" },
          ])
        : inputs([{ id: 101, title: "需求" }]),
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  expect(fields.issue()).toMatchObject({ fieldName: "receiver" });
  expect(fields.issue()?.message).toContain("多个合法");
  receiver.control.value = "lead2";
  expect(fields.issue()).toBeUndefined();
});

it("切换目标模块后重新读取接收人默认与来源", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string; module?: number }) => {
      if (request.kind === "person") {
        const first = request.module === 3;
        return inputs(
          [
            {
              account: first ? "leadA" : "leadB",
              realname: first ? "研发甲" : "研发乙",
            },
          ],
          {
            default: {
              account: first ? "leadA" : "leadB",
              realname: first ? "研发甲" : "研发乙",
              source: first ? "team" : "module-lead",
            },
          },
        );
      }
      if (request.kind === "module")
        return inputs([
          { id: 3, name: "模块三" },
          { id: 4, name: "模块四" },
        ]);
      return inputs([{ id: 101, title: "需求" }]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const module = fields.control({
    name: "feature.module",
    label: "目标模块",
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  module.control.value = "3";
  await receiver.load("");
  const first = receiver.wrapper.children.find((node: TestNode) =>
    node.textContent.includes("默认接收人"),
  );
  expect(first?.textContent).toContain("研发甲（leadA）");
  expect(first?.textContent).toContain("模块绑定的团队负责人");

  module.control.value = "4";
  await receiver.load("");
  const second = receiver.wrapper.children.find((node: TestNode) =>
    node.textContent.includes("默认接收人"),
  );
  expect(second?.textContent).toContain("研发乙（leadB）");
  expect(second?.textContent).toContain("模块研发负责人");
});

it("搜索无命中不等于授权目录为空，默认仍可沿用", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string; query: string }) => {
      if (request.kind === "person") {
        if (request.query === "zzz") return inputs([]);
        return inputs([{ account: "lead", realname: "研发主管" }], {
          default: {
            account: "lead",
            realname: "研发主管",
            source: "sole-rm",
          },
        });
      }
      return inputs([{ id: 101, title: "需求" }]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  await receiver.load("zzz");
  const status = receiver.wrapper.children.find((node: TestNode) =>
    node.textContent.includes("默认接收人"),
  );
  expect(status?.textContent).toContain("默认接收人：研发主管（lead）");
  expect(
    receiver.wrapper.children.some((node: TestNode) =>
      node.textContent.includes("没有合法的研发接收人"),
    ),
  ).toBe(false);
  expect(fields.issue()).toBeUndefined();
});

it("接收人目录 403 时不退回任意文本并阻止预检", async () => {
  const lifecycleCandidates = vi.fn(
    async (_kind: string, request: { kind: string }) => {
      if (request.kind === "person")
        throw Object.assign(new Error("当前职责无权执行该操作。"), {
          code: "PERMISSION_DENIED",
        });
      return inputs([{ id: 101, title: "需求" }]);
    },
  );
  const fields = buildLegacyWorkflowFields({
    make,
    tool: "handoff_story",
    role: "DM",
    initial: {},
    mode: () => "from_design",
    options: { lifecycleCandidates },
  });
  const story = fields.control({
    name: "storyId",
    label: "待移交需求",
    required: true,
  });
  const receiver = fields.control({ name: "receiver", label: "研发接收人" });
  expect(receiver.control.type).toBe("hidden");
  story.control.value = "101";
  await story.load("");
  await vi.waitFor(() => expect(story.verified()).toBe(true));
  await receiver.load("");
  expect(fields.issue()?.message).toContain("无权执行");
});
