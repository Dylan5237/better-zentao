import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The packaged portal is a native browser module.
import { renderTaskCreate } from "../../web/task-create-view.js";

type Listener = (event: { preventDefault: () => void }) => void | Promise<void>;

class ElementStub {
  readonly children: ElementStub[] = [];
  readonly attributes = new Map<string, string>();
  readonly ownerDocument = {
    createElement: (tag: string) => new ElementStub(tag),
  };
  private readonly events = new Map<string, Listener[]>();
  private content = "";
  parent: ElementStub | undefined;
  value = "";
  name = "";
  checked = false;
  disabled = false;
  hidden = false;
  className = "";
  type = "";
  min = "";
  step = "";
  placeholder = "";

  constructor(readonly tagName: string) {}

  get isConnected(): boolean {
    return this.tagName === "main" || this.parent?.isConnected === true;
  }

  get textContent(): string {
    return (
      this.content + this.children.map((child) => child.textContent).join(" ")
    );
  }

  set textContent(value: string) {
    this.replaceChildren();
    this.content = value;
  }

  set innerHTML(_: string) {
    throw new Error("业务内容必须渲染为文本。");
  }

  append(...children: ElementStub[]): void {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }

  prepend(...children: ElementStub[]): void {
    for (const child of children) {
      child.parent = this;
      this.children.unshift(child);
    }
  }

  replaceChildren(...children: ElementStub[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children.length = 0;
    this.content = "";
    this.append(...children);
  }

  contains(child: ElementStub): boolean {
    return this === child || this.children.some((item) => item.contains(child));
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  remove(): void {
    const parent = this.parent;
    if (parent)
      parent.replaceChildren(
        ...parent.children.filter((child) => child !== this),
      );
  }

  addEventListener(type: string, listener: Listener): void {
    this.events.set(type, [...(this.events.get(type) ?? []), listener]);
  }

  async emit(type: string): Promise<void> {
    for (const listener of this.events.get(type) ?? [])
      await listener({ preventDefault: () => {} });
    await this.parent?.emit(type);
  }

  dispatchEvent(event: { type: string }): void {
    for (const listener of this.events.get(event.type) ?? [])
      void listener({ preventDefault: () => {} });
  }

  find(predicate: (element: ElementStub) => boolean): ElementStub {
    const found = this.findAll(predicate)[0];
    if (!found) throw new Error("测试找不到对应控件。");
    return found;
  }

  findAll(predicate: (element: ElementStub) => boolean): ElementStub[] {
    return this.children.flatMap((child) => [
      ...(predicate(child) ? [child] : []),
      ...child.findAll(predicate),
    ]);
  }
}

const now = Date.parse("2026-11-30T08:00:00Z");
const storage = new Map<string, string>();

const options = {
  ok: true,
  story: {
    id: 32,
    product: 42,
    module: 2,
    title: "<img src=x> 手工任务",
    category: "feature",
    status: "active",
    pri: 3,
  },
  module: 2,
  pri: 3,
  stages: [
    { id: "design", name: "设计", prefix: "【设计】" },
    { id: "dev", name: "研发", prefix: "【研发】" },
    { id: "test", name: "测试", prefix: "【测试】" },
  ],
  executions: [
    {
      id: 7,
      name: "11月迭代",
      begin: "2026-11-01",
      end: "2026-11-30",
      status: "doing",
    },
    {
      id: 8,
      name: "跨月迭代",
      begin: "2026-11-10",
      end: "2026-12-05",
      status: "doing",
    },
    {
      id: 9,
      name: "短迭代",
      begin: "2026-11-01",
      end: "2026-11-20",
      status: "doing",
    },
  ],
  actions: [
    {
      action: "create",
      enabled: true,
      fields: [
        "execution",
        "stage",
        "name",
        "assignedTo",
        "estStarted",
        "deadline",
        "estimate",
      ],
    },
  ],
  completeness: "complete",
  gaps: [],
  untrusted: true,
};

const people = {
  ok: true,
  kind: "person",
  items: [
    { account: "dev", realname: "研发一" },
    { account: "lead", realname: "研发主管" },
  ],
  truncated: false,
  completeness: "complete",
  gaps: [],
};

const plan = {
  ok: true,
  opId: "op-create-1",
  level: "W2",
  expiresAt: "2026-11-30T08:15:00Z",
  requiresPreviewAck: true,
  preview: {
    summary: "为需求 #32 在迭代 #7 创建一条常规任务。",
    affects: ["dev 研发一"],
    steps: [
      {
        seq: 1,
        action: "task.create",
        target: "产品 #42 的任务",
        fields: {
          name: { value: "【研发】手工补建任务", origin: "derived" },
          execution: { value: 7, origin: "user" },
          assignedTo: { value: "dev", origin: "user" },
          estStarted: { value: "2026-11-01", origin: "user" },
          deadline: { value: "2026-11-30", origin: "user" },
          estimate: { value: 5, origin: "user" },
        },
      },
    ],
  },
  warnings: [],
};

const receipt = {
  ok: true,
  opId: "op-create-1",
  status: "confirmed",
  steps: [
    {
      seq: 1,
      action: "task.create",
      state: "done",
      zentaoId: 118,
      url: "https://zentao.invalid/task-view-118.html",
    },
  ],
  created: [
    {
      type: "task",
      id: 118,
      url: "https://zentao.invalid/task-view-118.html",
    },
  ],
};

function context({
  lifecycle,
  candidates,
  role = "RM",
}: {
  lifecycle: (kind: string, action: string, input: unknown) => Promise<unknown>;
  candidates?: (
    kind: string,
    input: Record<string, unknown>,
  ) => Promise<unknown>;
  role?: string;
}) {
  return {
    role: { id: role, label: role, actions: [] },
    account: "lead",
    instanceId: "inst-1",
    current: () => true,
    signal: undefined,
    call: vi.fn(async () => receipt),
    lifecycle: vi.fn(
      async (kind: string, action: string, input: Record<string, unknown>) => {
        if (action === "create-candidates")
          return candidates ? candidates(kind, input) : people;
        return lifecycle(kind, action, input);
      },
    ),
    bindForm: vi.fn(),
    unbindForm: vi.fn(),
    toast: vi.fn(),
    close: vi.fn(),
    openStory: vi.fn(),
    openTask: vi.fn(),
  };
}

async function flush() {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

function control(root: ElementStub, name: string) {
  return root.find((element) => element.name === name);
}

function button(root: ElementStub, label: string) {
  return root.find(
    (element) =>
      element.tagName === "button" && element.textContent.trim() === label,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  storage.clear();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("普通任务创建生产表单", () => {
  it("读取需求目录、依赖执行加载负责人，人工填写后预检、确认并回读", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    expect(lifecycle).toHaveBeenCalledWith("task", "create-options", {
      storyId: 32,
    });
    expect(root.textContent).toContain("<img src=x> 手工任务");
    expect(root.textContent).toContain("产品 #42");
    expect(root.textContent).toContain("研发需求");
    expect(() => control(root, "storyId.search")).toThrow();
    expect(ctx.lifecycle).not.toHaveBeenCalledWith(
      "task",
      "create-candidates",
      expect.objectContaining({ kind: "story" }),
    );

    const execution = control(root, "execution");
    execution.value = "7";
    await execution.emit("change");
    await flush();
    expect(control(root, "estStarted").value).toBe("2026-11-01");
    expect(control(root, "deadline").value).toBe("2026-11-30");
    expect(ctx.lifecycle).toHaveBeenCalledWith("task", "create-candidates", {
      storyId: 32,
      kind: "person",
      execution: 7,
      limit: 50,
    });
    const person = control(root, "assignedTo");
    expect(
      person.children
        .filter((item) => item.tagName === "option")
        .map((item) => item.value),
    ).toEqual(["", "dev", "lead"]);

    const stage = control(root, "stage");
    stage.value = "dev";
    await stage.emit("change");
    const name = control(root, "name");
    name.value = "手工补建任务";
    await name.emit("input");
    person.value = "dev";
    await person.emit("change");
    const estimate = control(root, "estimate");
    estimate.value = "5";
    await estimate.emit("input");
    expect(root.textContent).toContain("将创建：【研发】手工补建任务");

    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 7,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
      estimate: 5,
    });
    expect(root.textContent).toContain("操作预览");
    expect(root.textContent).toContain("W2");
    expect(root.textContent).toContain("预计开始");
    expect(root.textContent).toContain("预估工时");
    expect(root.textContent).toContain("2026-11-01");

    const ack = control(root, "previewAck");
    ack.checked = true;
    await ack.emit("change");
    await vi.advanceTimersByTimeAsync(3000);
    const confirm = button(root, "确认执行");
    expect(confirm.disabled).toBe(false);
    await confirm.emit("click");
    await flush();
    expect(ctx.call).toHaveBeenCalledWith("confirm_operation", {
      opId: "op-create-1",
      previewAck: true,
    });
    expect(root.textContent).toContain("已确认");

    await button(root, "打开任务详情").emit("click");
    expect(ctx.openTask).toHaveBeenCalledWith(118);
    await button(root, "返回需求维护").emit("click");
    expect(ctx.openStory).toHaveBeenCalledWith(32, "maint");
  });

  async function fillRequired(root: ElementStub, executionId = "7") {
    const execution = control(root, "execution");
    execution.value = executionId;
    await execution.emit("change");
    await flush();
    const stage = control(root, "stage");
    stage.value = "dev";
    await stage.emit("change");
    const name = control(root, "name");
    name.value = "手工补建任务";
    await name.emit("input");
    const person = control(root, "assignedTo");
    person.value = "dev";
    await person.emit("change");
  }

  it("自动日期随执行更新且从提交省略，手改日期换执行保留", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    await fillRequired(root, "7");
    expect(control(root, "estStarted").value).toBe("2026-11-01");
    expect(control(root, "deadline").value).toBe("2026-11-30");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 7,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
    });

    const estStarted = control(root, "estStarted");
    estStarted.value = "2026-11-20";
    await estStarted.emit("input");
    const deadline = control(root, "deadline");
    deadline.value = "2026-11-25";
    await deadline.emit("input");
    const execution = control(root, "execution");
    execution.value = "8";
    await execution.emit("change");
    await flush();
    expect(control(root, "estStarted").value).toBe("2026-11-20");
    expect(control(root, "deadline").value).toBe("2026-11-25");
    const person = control(root, "assignedTo");
    person.value = "dev";
    await person.emit("change");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 8,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
      estStarted: "2026-11-20",
      deadline: "2026-11-25",
    });
  });

  it("手选与默认相同的日期仍按人工来源提交，其余默认日期省略", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    await fillRequired(root, "7");
    const estStarted = control(root, "estStarted");
    estStarted.value = "2026-11-01";
    await estStarted.emit("input");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 7,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
      estStarted: "2026-11-01",
    });
  });

  it("换执行后人工日期不合法时明确提示并阻断，恢复默认后可提交", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    await fillRequired(root, "7");
    const estStarted = control(root, "estStarted");
    estStarted.value = "2026-11-25";
    await estStarted.emit("input");
    const deadline = control(root, "deadline");
    deadline.value = "2026-11-28";
    await deadline.emit("input");
    const execution = control(root, "execution");
    execution.value = "9";
    await execution.emit("change");
    await flush();
    expect(control(root, "estStarted").value).toBe("2026-11-25");
    expect(control(root, "deadline").value).toBe("2026-11-28");
    expect(root.textContent).toContain("需落在执行 #9");
    const person = control(root, "assignedTo");
    person.value = "dev";
    await person.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).not.toHaveBeenCalledWith(
      "task",
      "create",
      expect.anything(),
    );
    expect(root.textContent).toContain("需落在执行 #9");

    await button(root, "恢复执行默认日期").emit("click");
    await flush();
    expect(control(root, "estStarted").value).toBe("2026-11-01");
    expect(control(root, "deadline").value).toBe("2026-11-20");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 9,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
    });
  });

  it("AI 已采纳的合法日期换执行保留并显式提交", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    await fillRequired(root, "7");
    const bridge = ctx.bindForm.mock.lastCall?.[0] as
      | {
          getDraftSnapshot(): {
            formId: string;
            tool: string;
            targetObjectId: number;
            revision: number;
          };
          prepareAiProposal(input: object): Promise<void>;
          applyAiPatch(input: object): {
            stale: boolean;
            conflicts: unknown[];
          };
          acceptAiSuggestion(name: string, value: string): boolean;
        }
      | undefined;
    if (!bridge) throw new Error("未绑定普通任务草稿");
    const snapshot = bridge.getDraftSnapshot();
    const proposal = {
      ...snapshot,
      baseRevision: snapshot.revision,
      patches: [{ field: "deadline", value: "2026-11-25", mode: "optimize" }],
    };
    await bridge.prepareAiProposal(proposal);
    const applied = bridge.applyAiPatch(proposal);
    expect(applied).toMatchObject({
      stale: false,
      conflicts: [expect.objectContaining({ field: "deadline" })],
    });
    expect(bridge.acceptAiSuggestion("deadline", "2026-11-25")).toBe(true);
    expect(control(root, "deadline").value).toBe("2026-11-25");

    const execution = control(root, "execution");
    execution.value = "8";
    await execution.emit("change");
    await flush();
    expect(control(root, "deadline").value).toBe("2026-11-25");
    expect(control(root, "estStarted").value).toBe("2026-11-10");
    const person = control(root, "assignedTo");
    person.value = "dev";
    await person.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create", {
      storyId: 32,
      execution: 8,
      stage: "dev",
      name: "手工补建任务",
      assignedTo: "dev",
      deadline: "2026-11-25",
    });
  });

  it("绑定目标草稿，建议只填空值，手写修改与跨对象旧建议均受保护", async () => {
    const ctx = context({ lifecycle: async () => options });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    const bridge = ctx.bindForm.mock.lastCall?.[0] as
      | {
          getDraftSnapshot(): {
            formId: string;
            tool: string;
            targetObjectId: number;
            revision: number;
          };
          prepareAiProposal(input: object): Promise<void>;
          applyAiPatch(input: object): {
            stale: boolean;
            applied: number;
            conflicts: unknown[];
          };
          acceptAiSuggestion(name: string, value: string): boolean;
          undoLastAiPatch(): boolean;
        }
      | undefined;
    expect(bridge).toBeDefined();
    if (!bridge) throw new Error("未绑定普通任务草稿");
    expect(bridge.getDraftSnapshot()).toMatchObject({
      tool: "task_create",
      targetObjectId: 32,
    });

    const draft = () => {
      const snapshot = bridge.getDraftSnapshot();
      return {
        ...snapshot,
        baseRevision: snapshot.revision,
        patches: [
          { field: "name", value: "AI 标题", mode: "fill_empty" },
          { field: "estimate", value: "2.5", mode: "fill_empty" },
          { field: "assignedTo", value: "outside", mode: "fill_empty" },
          { field: "deadline", value: "2026-12-01", mode: "fill_empty" },
        ],
      };
    };
    const late = draft();
    const execution = control(root, "execution");
    execution.value = "7";
    await execution.emit("change");
    await bridge.prepareAiProposal(late);
    expect(bridge.applyAiPatch(late).stale).toBe(true);

    const name = control(root, "name");
    name.value = "人工标题";
    await name.emit("input");
    const current = draft();
    await bridge.prepareAiProposal(current);
    expect(bridge.applyAiPatch(current)).toMatchObject({
      stale: false,
      applied: 1,
      conflicts: [expect.objectContaining({ field: "name" })],
    });
    expect(name.value).toBe("人工标题");
    expect(control(root, "estimate").value).toBe("2.5");
    expect(control(root, "assignedTo").value).toBe("");
    expect(control(root, "deadline").value).toBe("2026-11-30");
    expect(bridge.acceptAiSuggestion("name", "AI 标题")).toBe(true);
    expect(name.value).toBe("AI 标题");
    expect(bridge.undoLastAiPatch()).toBe(true);
    expect(name.value).toBe("人工标题");

    const estimate = control(root, "estimate");
    estimate.value = "5";
    await estimate.emit("input");
    bridge.undoLastAiPatch();
    expect(estimate.value).toBe("5");
    expect(bridge.acceptAiSuggestion("name", "其他陈旧建议")).toBe(false);
    await renderTaskCreate(root, ctx, 32);
    const reopened = ctx.bindForm.mock.lastCall?.[0] as
      typeof bridge | undefined;
    expect(reopened?.getDraftSnapshot().formId).not.toBe(current.formId);
    expect(reopened?.applyAiPatch(current).stale).toBe(true);
    expect(ctx.lifecycle.mock.calls.map(([, action]) => action)).toEqual([
      "create-options",
      "create-candidates",
      "create-options",
    ]);
    expect(ctx.call).not.toHaveBeenCalled();
  });

  const stories = {
    ok: true,
    kind: "story",
    items: [
      {
        id: 32,
        title: "同名需求",
        status: "active",
        category: "feature",
        product: 42,
        module: 2,
        pri: 3,
      },
      {
        id: 33,
        title: "同名需求",
        status: "active",
        category: "feature",
        product: 42,
        module: 2,
        pri: 2,
      },
      {
        id: 34,
        title: "另一需求",
        status: "active",
        category: "feature",
        product: 42,
        module: 2,
        pri: 3,
      },
    ],
    truncated: false,
    completeness: "complete",
    gaps: [],
  };
  const pickerContext = ({
    candidate,
    lifecycle,
  }: {
    candidate: (
      kind: string,
      input: Record<string, unknown>,
    ) => Promise<unknown>;
    lifecycle: (
      kind: string,
      action: string,
      input: unknown,
    ) => Promise<unknown>;
  }) => {
    const ctx = context({ lifecycle, candidates: candidate });
    return ctx;
  };

  it("未传需求编号时从授权需求候选按标题/编号选择，同名以 id 区分", async () => {
    const lifecycle = vi.fn(
      async (kind: string, action: string, input: unknown) =>
        action === "create-options"
          ? {
              ...options,
              story: {
                ...options.story,
                id: Number((input as { storyId?: number }).storyId),
              },
            }
          : plan,
    );
    const candidates = vi.fn(
      async (...args: [string, Record<string, unknown>]) => {
        const input = args[1];
        return input.kind === "story" ? stories : people;
      },
    );
    const ctx = pickerContext({ candidate: candidates, lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx);
    await flush();
    expect(ctx.lifecycle).toHaveBeenCalledWith("task", "create-candidates", {
      kind: "story",
      query: "",
      limit: 40,
    });
    const search = control(root, "storyId.search");
    expect(search.placeholder).toContain("标题或编号");
    expect(root.textContent).toContain("同名需求");
    expect(root.textContent).not.toContain("没有找到当前职责可创建任务");
    expect(root.textContent).toContain("#32");
    expect(root.textContent).toContain("#33");
    expect(root.textContent).toContain("产品 #42");
    expect(root.textContent).toContain("模块 #2");

    const second = root.find(
      (element) =>
        element.tagName === "button" && element.textContent.includes("#33"),
    );
    await second.emit("click");
    await flush();
    expect(ctx.lifecycle).toHaveBeenCalledWith("task", "create-options", {
      storyId: 33,
    });
    expect(control(root, "storyId").value).toBe("33");
    expect(control(root, "stage").value).toBe("");
    expect(() => control(root, "stage")).not.toThrow();
    expect(() => control(root, "storyId.search")).not.toThrow();
  });

  it("需求候选为空时只显示空态，不进入表单", async () => {
    const lifecycle = vi.fn(async () => options);
    const candidates = vi.fn(async () => ({
      ok: true,
      kind: "story",
      items: [],
      truncated: false,
      completeness: "complete",
      gaps: [],
    }));
    const ctx = pickerContext({ candidate: candidates, lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx);
    await flush();
    expect(root.textContent).toContain("没有找到当前职责可创建任务");
    expect(() => control(root, "stage")).toThrow();
    expect(lifecycle).not.toHaveBeenCalledWith(
      "task",
      "create-options",
      expect.anything(),
    );
  });

  it("需求候选读取失败可重试，重试成功后才能选择", async () => {
    let attempts = 0;
    const candidates = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("需求目录暂不可用");
      return stories;
    });
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = pickerContext({ candidate: candidates, lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx);
    await flush();
    expect(root.textContent).toContain("候选目录读取失败");
    expect(root.textContent).toContain("需求目录暂不可用");
    await button(root, "重试").emit("click");
    await flush();
    expect(root.textContent).toContain("#32");
    expect(root.textContent).toContain("#33");
    expect(attempts).toBe(2);
  });

  it("预置需求读取失败时在原目标上重试，成功后进入表单", async () => {
    let attempts = 0;
    const lifecycle = vi.fn(async (kind: string, action: string) => {
      if (action !== "create-options") return plan;
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error("上游暂不可用"), {
          code: "ZENTAO_UNAVAILABLE",
        });
      return options;
    });
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    expect(root.textContent).toContain("上游暂不可用");
    expect(root.textContent).toContain("ZENTAO_UNAVAILABLE");
    await button(root, "重试读取需求").emit("click");
    await flush();
    expect(lifecycle).toHaveBeenCalledTimes(2);
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create-options", {
      storyId: 32,
    });
    expect(() => control(root, "stage")).not.toThrow();
  });

  it("切换目标后旧加载失败不覆盖新表单", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    const first = new Promise((_, reject) => {
      rejectFirst = reject;
    });
    const lifecycle = vi.fn((kind: string, action: string, input: unknown) => {
      if (action !== "create-options") return Promise.resolve(plan);
      const storyId = (input as { storyId?: number }).storyId;
      return storyId === 33
        ? first
        : Promise.resolve({
            ...options,
            story: { ...options.story, id: storyId },
          });
    });
    const candidates = vi.fn(async () => stories);
    const ctx = context({ lifecycle, candidates });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx);
    await flush();
    const firstStory = root.find(
      (element) =>
        element.tagName === "button" && element.textContent.includes("#33"),
    );
    await firstStory.emit("click");
    await flush();
    const secondStory = root.find(
      (element) =>
        element.tagName === "button" && element.textContent.includes("#34"),
    );
    await secondStory.emit("click");
    await flush();
    expect(root.textContent).toContain("需求 #34");
    rejectFirst(new Error("late failure"));
    await flush();
    expect(root.textContent).not.toContain("late failure");
    expect(root.textContent).toContain("需求 #34");
    expect(() => control(root, "stage")).not.toThrow();
  });

  it("非 DM/DS/RM 或服务端禁用时不渲染表单，并给出真实原因", async () => {
    const forbidden = context({
      lifecycle: vi.fn(async () => options),
      role: "RD",
    });
    const denied = new ElementStub("main");
    await renderTaskCreate(denied, forbidden, 32);
    expect(denied.textContent).toContain("当前职责不能创建常规任务");
    expect(forbidden.lifecycle).not.toHaveBeenCalled();

    const disabled = context({
      lifecycle: vi.fn(async () => ({
        ...options,
        actions: [
          {
            action: "create",
            enabled: false,
            code: "RULE_VIOLATION",
            reason: "需求尚未激活，不能创建常规任务。",
          },
        ],
      })),
    });
    const rejected = new ElementStub("main");
    await renderTaskCreate(rejected, disabled, 32);
    expect(rejected.textContent).toContain("需求尚未激活");
    expect(rejected.textContent).toContain("RULE_VIOLATION");
    expect(rejected.textContent).toContain("禅道执行页");
    expect(() =>
      rejected.find(
        (element) =>
          element.tagName === "button" &&
          element.textContent.trim() === "预览并提交",
      ),
    ).toThrow();
  });

  it("负责人目录不完整或未选执行时不提交创建", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const candidates = vi.fn(async () => ({
      ok: true,
      kind: "person",
      items: [],
      truncated: false,
      completeness: "partial",
      gaps: [{ source: "users", reason: "人员目录已截断。" }],
    }));
    const ctx = context({ lifecycle, candidates });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx, 32);
    const stage = control(root, "stage");
    stage.value = "dev";
    await stage.emit("change");
    const name = control(root, "name");
    name.value = "手工补建任务";
    await name.emit("input");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(root.textContent).toContain("请选择执行迭代。");
    expect(lifecycle).not.toHaveBeenCalledWith(
      "task",
      "create",
      expect.anything(),
    );

    const execution = control(root, "execution");
    execution.value = "7";
    await execution.emit("change");
    await flush();
    expect(root.textContent).toContain("候选人目录不完整");
    await form.emit("submit");
    await flush();
    expect(root.textContent).toContain("请选择负责人");
    expect(lifecycle).not.toHaveBeenCalledWith(
      "task",
      "create",
      expect.anything(),
    );
  });
});
