import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The packaged portal is a native browser module.
import { renderStoryMaintenance } from "../../web/lifecycle-views.js";
// @ts-expect-error The packaged portal is a native browser module.
import { renderTaskDetail } from "../../web/lifecycle-views.js";
// @ts-expect-error The packaged portal is a native browser module.
import { renderStoryDrawer } from "../../web/daily-pages.js";
// @ts-expect-error The packaged portal is a native browser module.
import { taskAction } from "../../web/meridian-home-controls.js";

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
    for (const listener of this.events.get(type) ?? []) {
      await listener({ preventDefault: () => {} });
    }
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

function prepared(level = "W2", steps: unknown[] = []) {
  return {
    opId: "op-life-1",
    level,
    expiresAt: "2026-11-30T08:15:00Z",
    requiresPreviewAck: level === "W2",
    preview: {
      summary: "预检生命周期操作",
      affects: ["设计主管"],
      steps: steps.length
        ? steps
        : [
            {
              seq: 1,
              action: "story.comment",
              target: "story#72",
              fields: {
                comment: { value: "补充说明", origin: "user" },
              },
            },
          ],
    },
    warnings: [],
  };
}

const receipt = (opId = "op-life-1") => ({
  ok: true,
  opId,
  status: "confirmed",
  steps: [],
  created: [],
});

function context({
  lifecycle,
  candidates,
  actions = ["get_story_progress"],
}: {
  lifecycle: (kind: string, action: string, input: unknown) => Promise<unknown>;
  candidates?: (
    kind: string,
    input: Record<string, unknown>,
  ) => Promise<unknown>;
  actions?: string[];
}) {
  return {
    role: { id: "DM", label: "设计主管", actions },
    account: "design",
    instanceId: "inst-1",
    current: () => true,
    call: vi.fn(async () => receipt()),
    lifecycle: vi.fn(lifecycle),
    lifecycleCandidates: candidates
      ? vi.fn(candidates)
      : vi.fn(async (kind: string) => ({
          ok: true,
          kind,
          items: [],
          completeness: "complete",
          gaps: [],
        })),
    bindForm: vi.fn(),
    unbindForm: vi.fn(),
    openCreateTask: vi.fn(),
    toast: vi.fn(),
    close: vi.fn(),
    openStory: vi.fn(),
  };
}

const story = {
  id: 72,
  product: 4,
  module: 81,
  title: "<img src=x> 部门筛选",
  pri: 2,
  nativeStatus: "draft",
  stage: "design",
  progress: "未就绪",
  version: 3,
  versionTag: "R2.0",
  plan: [771],
  spec: "<p>角色列表难定位</p>",
  verify: "选择部门后只返回本部门",
  completeness: "partial",
  gaps: [{ source: "tasks:4", reason: "执行任务列表被截断。" }],
  history: [
    {
      id: 5,
      actor: "design",
      action: "commented",
      date: "2026-11-25T09:00:00Z",
      comment: "<script>alert(1)</script>",
      untrusted: true,
    },
    {
      id: 6,
      actor: "design",
      action: "edited",
      date: Date.parse("2026-11-26T03:04:00Z"),
      untrusted: true,
    },
  ],
  links: [{ type: "story", id: 88, title: "关联需求", untrusted: true }],
  actions: [
    {
      action: "edit",
      enabled: false,
      code: "CAPABILITY_UNVERIFIED",
      reason: "标题与优先级字段尚未验证。",
      fields: ["title", "pri"],
    },
    { action: "comment", enabled: true, fields: ["comment"] },
    {
      action: "submit-review",
      enabled: false,
      code: "CAPABILITY_UNVERIFIED",
      reason: "送审能力尚未通过实测。",
    },
    { action: "unlink", enabled: true, kind: "story" },
  ],
};

const task = {
  id: 301,
  name: "接口联调",
  status: "doing",
  assignedTo: "dev1",
  execution: { id: 12, name: "Sprint 12" },
  story: { id: 72 },
  storyTitle: "部门筛选",
  module: 81,
  pri: 2,
  estStarted: "2026-11-25",
  deadline: "2026-12-02",
  effort: {
    estimate: 8,
    consumed: 2,
    left: 6,
    basis: "禅道可见投入（不含禅道外工作）",
    records: [
      {
        id: 1,
        account: "dev1",
        date: "2026-11-24",
        consumed: 2,
        left: 6,
        work: "<b>联调</b>",
        untrusted: true,
      },
    ],
  },
  children: [
    {
      id: 302,
      name: "L4 子任务",
      status: "wait",
      assignedTo: "dev2",
      deadline: "2026-12-01",
      untrusted: true,
    },
  ],
  history: [
    {
      id: 9,
      actor: "dev1",
      action: "started",
      date: "2026-11-24T09:00:00Z",
      untrusted: true,
    },
  ],
  completeness: "complete",
  gaps: [],
  actions: [
    { action: "assign", enabled: true },
    { action: "transition", enabled: true, transition: "pause" },
    {
      action: "record-effort",
      enabled: false,
      code: "CAPABILITY_CLI_ONLY",
      reason: "实际工时仅限人工 CLI 登记。",
    },
  ],
};

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function button(root: ElementStub, label: string) {
  return root.find(
    (element) =>
      element.tagName === "button" && element.textContent.trim() === label,
  );
}

function control(root: ElementStub, name: string) {
  return root.find((element) => element.name === name);
}

function first(
  root: ElementStub,
  predicate: (element: ElementStub) => boolean,
): ElementStub {
  const found = root.findAll(predicate)[0];
  if (!found) throw new Error("测试找不到对应控件。");
  return found;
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

describe("Issue #12 Track D 需求与任务生命周期入口", () => {
  it("按服务端 actions[] 渲染需求状态、历史、缺口与禁用原因", async () => {
    const lifecycle = vi.fn(async () => story);
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);

    expect(root.textContent).toContain("部分数据未读取");
    expect(root.textContent).toContain("执行任务列表被截断");
    expect(root.textContent).toContain("<img src=x> 部门筛选");
    expect(root.textContent).toContain("<script>alert(1)</script>");
    expect(root.textContent).toContain("草稿");
    expect(root.textContent).toContain("L3 计划 #771");
    expect(root.textContent).not.toContain("1795590");
    expect(root.textContent).toContain("2026");

    const edit = button(root, "编辑字段");
    expect(edit.disabled).toBe(true);
    expect(root.textContent).toContain("CAPABILITY_UNVERIFIED");
    expect(root.textContent).toContain("标题与优先级字段尚未验证");
    await edit.emit("click");
    expect(lifecycle).toHaveBeenCalledTimes(1);

    expect(root.textContent).toContain("送审能力尚未通过实测");
    expect(root.textContent).toContain("禅道网页");
    expect(() =>
      root.find(
        (element) =>
          element.tagName === "button" &&
          element.textContent.trim() === "提交送审",
      ),
    ).toBeTruthy();
    expect(button(root, "提交送审").disabled).toBe(true);
  });

  it("备注动作复用预检、W2 人工确认与回执，不伪造已完成", async () => {
    const plan = prepared("W2");
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "history" ? story : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);

    await button(root, "添加备注").emit("click");
    await flush();
    const comment = control(root, "comment");
    comment.value = "补充说明";
    await comment.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();

    expect(lifecycle).toHaveBeenLastCalledWith("story", "comment", {
      storyId: 72,
      comment: "补充说明",
    });
    expect(root.textContent).toContain("操作预览");
    expect(root.textContent).toContain("W2");

    const ack = control(root, "previewAck");
    ack.checked = true;
    await ack.emit("change");
    await vi.advanceTimersByTimeAsync(3000);
    const confirm = button(root, "确认执行");
    expect(confirm.disabled).toBe(false);
    await confirm.emit("click");
    await flush();

    expect(ctx.call).toHaveBeenCalledWith("confirm_operation", {
      opId: "op-life-1",
      previewAck: true,
    });
    expect(root.textContent).toContain("已确认");
  });

  it("送审与解除只提交契约字段，解除目标仅来自当前已存在关联", async () => {
    const plan = prepared("W2");
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "history" ? story : plan,
    );
    const candidates = vi.fn(async (kind: string) => ({
      ok: true,
      kind,
      items: [],
      completeness: "complete",
      gaps: [],
    }));
    const ctx = context({ lifecycle, candidates });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);

    await button(root, "解除研发需求关联").emit("click");
    await flush();
    const target = control(root, "target");
    expect(target.value).toBe("");
    const options = target.children.filter(
      (element) => element.tagName === "option",
    );
    expect(options.map((option) => option.value)).toEqual(["", "story:88"]);
    target.value = "story:88";
    await target.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("story", "unlink", {
      storyId: 72,
      kind: "story",
      targetId: 88,
    });
    expect(candidates).not.toHaveBeenCalled();
  });

  it("任务详情展示工时与 L4 事实，指派走授权人员目录", async () => {
    const plan = prepared("W2", [
      {
        seq: 1,
        action: "task.assign",
        target: "task#301",
        fields: { assignedTo: { value: "dev2", origin: "user" } },
      },
    ]);
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "detail" ? task : plan,
    );
    const candidates = vi.fn(async (kind: string, input: object) => ({
      ok: true,
      kind,
      completeness: "complete",
      gaps: [],
      items: [
        { account: "dev1", realname: "研发一" },
        { account: "dev2", realname: "研发二" },
      ],
      input,
    }));
    const ctx = context({ lifecycle, candidates });
    const root = new ElementStub("main");
    await renderTaskDetail(root, ctx, 301);
    await flush();

    expect(root.textContent).toContain("接口联调");
    expect(root.textContent).toContain("8h");
    expect(root.textContent).toContain("2h");
    expect(root.textContent).toContain("<b>联调</b>");
    expect(root.textContent).toContain("L4 子任务");
    expect(root.textContent).toContain("仅限人工 CLI");
    expect(root.textContent).toContain("bzt CLI");
    expect(() => control(root, "consumed")).toThrow();

    await button(root, "指派任务").emit("click");
    await flush();
    expect(candidates).toHaveBeenCalledWith("task", {
      taskId: 301,
      kind: "person",
      limit: 50,
    });
    const person = control(root, "assignedTo");
    person.value = "dev2";
    await person.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "assign", {
      taskId: 301,
      assignedTo: "dev2",
    });
    expect(root.textContent).toContain("操作预览");
  });

  it("确认关闭后原表单不再保留旧“已完成”状态提示", async () => {
    const closable = {
      ...task,
      status: "done",
      actions: [{ action: "transition", enabled: true, transition: "close" }],
    };
    const plan = prepared("W2", [
      {
        seq: 1,
        action: "task.close",
        target: "task#301",
        fields: {},
      },
    ]);
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "detail" ? closable : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskDetail(root, ctx, 301);
    await flush();
    await button(root, "状态流转 · 关闭").emit("click");
    await flush();
    expect(root.textContent).toContain("当前状态：已完成");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    const ack = control(root, "previewAck");
    ack.checked = true;
    await ack.emit("change");
    await vi.advanceTimersByTimeAsync(3000);
    await button(root, "确认执行").emit("click");
    await flush();
    expect(root.textContent).not.toContain("当前状态：已完成");
    expect(root.textContent).toContain("上方需求/任务详情已刷新");
  });

  it("任务开始只提交本人填写的实际时间，激活选项来自准入描述", async () => {
    const startEntry = {
      action: "transition",
      transition: "start",
      enabled: true,
      fields: ["realStarted", "left"],
      requiredFields: ["realStarted"],
      timezone: "Asia/Shanghai",
    };
    const startView = { ...task, status: "wait", actions: [startEntry] };
    const lifecycle = vi.fn(async (_kind: string, action: string) =>
      action === "detail" ? startView : prepared("W2"),
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderTaskDetail(root, ctx, 301);
    await button(root, "状态流转 · 开始").emit("click");
    await flush();
    const start = control(root, "realStarted");
    expect(start.value).toBe("");
    expect(control(root, "left").value).toBe("");
    expect(ctx.bindForm).not.toHaveBeenCalled();
    start.value = "2026-11-24 10:12:30";
    await start.emit("input");
    await root.find((element) => element.tagName === "form").emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenCalledWith("task", "transition", {
      taskId: 301,
      action: "start",
      realStarted: "2026-11-24 10:12:30",
    });

    const activateView = {
      ...task,
      status: "cancel",
      effort: { ...task.effort, left: 0 },
      actions: [
        {
          action: "transition",
          transition: "activate",
          enabled: true,
          fields: ["activateTo", "left"],
          requiredFields: ["left"],
          activateStatuses: ["wait"],
        },
      ],
    };
    const activate = vi.fn(async (_kind: string, action: string) =>
      action === "detail" ? activateView : prepared("W2"),
    );
    const second = new ElementStub("main");
    await renderTaskDetail(second, context({ lifecycle: activate }), 301);
    await button(second, "状态流转 · 激活").emit("click");
    await flush();
    const choices = control(second, "activateTo");
    expect(
      choices
        .findAll((element) => element.tagName === "option")
        .map(({ value }) => value),
    ).toEqual(["wait"]);
    const remaining = control(second, "left");
    remaining.value = "1.25";
    await remaining.emit("input");
    await second.find((element) => element.tagName === "form").emit("submit");
    await flush();
    expect(activate).toHaveBeenCalledWith("task", "transition", {
      taskId: 301,
      action: "activate",
      activateTo: "wait",
      left: 1.25,
    });
  });

  it("L4 子任务候选带 purpose=subtasks，提交 parentId 与逐行事实", async () => {
    const plan = prepared("W2");
    const subtaskTask = {
      ...task,
      actions: [{ action: "create-subtasks", enabled: true }],
    };
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "detail" ? subtaskTask : plan,
    );
    const candidates = vi.fn(async (kind: string) => ({
      ok: true,
      kind,
      completeness: "complete",
      gaps: [],
      items: [{ account: "dev2", realname: "研发二" }],
    }));
    const ctx = context({ lifecycle, candidates });
    const root = new ElementStub("main");
    await renderTaskDetail(root, ctx, 301);
    await flush();

    await button(root, "创建 L4 子任务").emit("click");
    await flush();
    expect(candidates).toHaveBeenCalledWith("task", {
      taskId: 301,
      kind: "person",
      limit: 50,
      purpose: "subtasks",
    });
    const names = root.findAll((element) => element.name === "name");
    const name = first(root, (element) => element.name === "name");
    name.value = "补充接口用例";
    await name.emit("change");
    expect(names.length).toBeGreaterThan(0);
    const person = first(root, (element) => element.name === "assignedTo");
    person.value = "dev2";
    await person.emit("change");
    const started = first(root, (element) => element.name === "estStarted");
    started.value = "2026-12-01";
    await started.emit("change");
    const deadline = first(root, (element) => element.name === "deadline");
    deadline.value = "2026-12-03";
    await deadline.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("task", "create-subtasks", {
      parentId: 301,
      subtasks: [
        {
          name: "补充接口用例",
          assignedTo: "dev2",
          estStarted: "2026-12-01",
          deadline: "2026-12-03",
        },
      ],
    });
  });

  it.each([
    ["cancel", "已取消"],
    ["duplicate", "重复"],
    ["postponed", "延期"],
    ["willnotdo", "不做"],
  ])("详情展示具体关闭原因 %s", async (closedReason, label) => {
    const root = new ElementStub("main");
    const ctx = context({
      lifecycle: vi.fn(async () => ({
        ...story,
        nativeStatus: "closed",
        progress: "已取消",
        closedReason,
      })),
    });
    await renderStoryMaintenance(root, ctx, 72);
    expect(root.textContent).toContain("关闭原因：" + label);
  });

  it("创建回执只读投影只显示实际 L3，不渲染正文/动作/历史", async () => {
    const created = {
      id: 72,
      title: "创建回执核对",
      nativeStatus: "draft",
      plan: [129],
      actions: [],
      completeness: "partial",
      gaps: [{ source: "story:72:spec", reason: "创建回执未返回正文。" }],
      untrusted: true,
      access: "created",
    };
    const lifecycle = vi.fn(async () => created);
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);
    expect(root.textContent).toContain("实际挂接计划 #129");
    expect(root.textContent).toContain("创建回执核对所需的最小字段");
    expect(root.textContent).not.toContain("可执行动作");
    expect(root.textContent).not.toContain("动作历史");
    expect(root.textContent).not.toContain("建立关联");
    expect(root.textContent).toContain("创建回执未返回正文");

    const empty = { ...created, plan: [] };
    const emptyCtx = context({ lifecycle: vi.fn(async () => empty) });
    const emptyRoot = new ElementStub("main");
    await renderStoryMaintenance(emptyRoot, emptyCtx, 72);
    expect(emptyRoot.textContent).toContain("当前未挂接计划");

    const unknown = { ...created, plan: null };
    const unknownCtx = context({ lifecycle: vi.fn(async () => unknown) });
    const unknownRoot = new ElementStub("main");
    await renderStoryMaintenance(unknownRoot, unknownCtx, 72);
    expect(unknownRoot.textContent).toContain("未读到计划字段");
  });

  it("送审与解除未验证时都显示真实原因和禅道手工回退", async () => {
    const blocked = {
      ...story,
      actions: [
        {
          action: "submit-review",
          enabled: false,
          code: "CAPABILITY_UNVERIFIED",
          reason: "送审能力尚未验证。",
        },
        {
          action: "unlink",
          enabled: false,
          kind: "story",
          code: "CAPABILITY_UNVERIFIED",
          reason: "解除关联能力尚未验证。",
        },
      ],
    };
    const lifecycle = vi.fn(async () => blocked);
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);
    expect(button(root, "提交送审").disabled).toBe(true);
    expect(button(root, "解除研发需求关联").disabled).toBe(true);
    expect(root.textContent).toContain("送审能力尚未验证");
    expect(root.textContent).toContain("解除关联能力尚未验证");
    expect(
      root.findAll(
        (element) =>
          element.tagName === "small" &&
          element.textContent.includes("禅道网页按原业务流程手工处理"),
      ),
    ).toHaveLength(2);
  });

  it("送审从授权目录选择审核人，预检提交选中的账号", async () => {
    const submitStory = {
      ...story,
      actions: [{ action: "submit-review", enabled: true }],
    };
    const plan = prepared("W2");
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "history" ? submitStory : plan,
    );
    const ctx = context({
      lifecycle,
      candidates: async () => ({
        ok: true,
        kind: "reviewer",
        items: [
          { account: "design-lead", realname: "测试审核人" },
          { account: "pm", realname: "产品经理" },
        ],
        completeness: "complete",
      }),
    });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);
    await button(root, "提交送审").emit("click");
    await flush();
    expect(ctx.lifecycleCandidates).toHaveBeenCalledWith(
      "story",
      expect.objectContaining({ kind: "reviewer", storyId: 72 }),
    );
    const reviewer = control(root, "reviewer");
    expect(reviewer.value).toBe("");
    reviewer.value = "design-lead";
    await reviewer.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("story", "submit-review", {
      storyId: 72,
      reviewer: "design-lead",
    });
  });

  it("审核结论按事实性字段人工录入，不绑定 AI 草稿", async () => {
    const reviewStory = {
      ...story,
      nativeStatus: "reviewing",
      actions: [{ action: "review", enabled: true, results: ["pass"] }],
    };
    const plan = prepared("W2", [
      {
        seq: 1,
        action: "story.review",
        target: "story#72",
        fields: {
          result: { value: "pass", origin: "user" },
          comment: { value: "范围清晰", origin: "user" },
        },
      },
    ]);
    const lifecycle = vi.fn(async (kind: string, action: string) =>
      action === "history" ? reviewStory : plan,
    );
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);

    await button(root, "登记审核结论").emit("click");
    await flush();
    expect(root.textContent).toContain("AI 不参与填写、建议或确认");
    expect(ctx.bindForm).not.toHaveBeenCalled();
    const result = control(root, "result");
    result.value = "pass";
    await result.emit("change");
    const comment = control(root, "comment");
    comment.value = "范围清晰";
    await comment.emit("change");
    const form = root.find((element) => element.tagName === "form");
    await form.emit("submit");
    await flush();
    expect(lifecycle).toHaveBeenLastCalledWith("story", "review", {
      storyId: 72,
      result: "pass",
      comment: "范围清晰",
    });
  });

  it("DM/DS/RM 在故事维护页显示新建常规任务入口并交给专用 GUI", async () => {
    const lifecycle = vi.fn(async () => story);
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryMaintenance(root, ctx, 72);
    await button(root, "新建常规任务").emit("click");
    expect(ctx.openCreateTask).toHaveBeenCalledWith(72);

    const rd = context({ lifecycle });
    rd.role.id = "RD";
    const rdRoot = new ElementStub("main");
    await renderStoryMaintenance(rdRoot, rd, 72);
    expect(() => button(rdRoot, "新建常规任务")).toThrow();
    expect(rd.openCreateTask).not.toHaveBeenCalled();
  });

  it("需求抽屉的维护页直接读取生命周期快照，任务入口按职责暴露", async () => {
    const lifecycle = vi.fn(async () => story);
    const ctx = context({ lifecycle });
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72, "maint");
    expect(lifecycle).toHaveBeenCalledWith("story", "history", { storyId: 72 });
    expect(root.textContent).toContain("可执行动作");

    const openTask = vi.fn();
    expect(taskAction({ role: { id: "DM" }, openTask }, 301)).toBeTypeOf(
      "function",
    );
    expect(taskAction({ role: { id: "FB" }, openTask }, 301)).toBeUndefined();
    expect(taskAction({ role: { id: "DM" } }, 301)).toBeUndefined();
  });
});
