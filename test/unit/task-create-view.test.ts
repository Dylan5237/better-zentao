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
    lifecycle: vi.fn(lifecycle),
    lifecycleCandidates: candidates
      ? vi.fn(candidates)
      : vi.fn(async () => people),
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

    const execution = control(root, "execution");
    execution.value = "7";
    await execution.emit("change");
    await flush();
    expect(control(root, "estStarted").value).toBe("2026-11-01");
    expect(control(root, "deadline").value).toBe("2026-11-30");
    expect(ctx.lifecycleCandidates).toHaveBeenCalledWith("task", {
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
      estStarted: "2026-11-01",
      deadline: "2026-11-30",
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

  it("未传需求编号时先查找需求，读取成功后进入同一表单", async () => {
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "create-options" ? options : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskCreate(root, ctx);
    expect(root.textContent).toContain("选择需求");
    const storyId = control(root, "storyId");
    storyId.value = "32";
    await button(root, "读取需求").emit("click");
    await flush();
    expect(lifecycle).toHaveBeenCalledWith("task", "create-options", {
      storyId: 32,
    });
    expect(root.textContent).toContain("服务端会再核对需求状态");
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
