import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The packaged portal is a native browser module.
import { renderIntake } from "../../web/daily-pages.js";

type Call = (tool: string, input: Record<string, unknown>) => Promise<unknown>;
type Listener = (event: Event) => void | Promise<void>;

class ElementStub {
  readonly children: ElementStub[] = [];
  readonly attributes = new Map<string, string>();
  readonly ownerDocument = {
    createElement: (tag: string) => new ElementStub(tag),
  };
  private readonly events = new Map<string, Listener[]>();
  private content = "";
  parent?: ElementStub;
  value = "";
  hidden = false;
  className = "";

  constructor(readonly tagName: string) {}

  get isConnected(): boolean {
    return this.tagName === "main" || this.parent?.isConnected === true;
  }

  get textContent(): string {
    return [this.content, ...this.children.map((c) => c.textContent)].join(" ");
  }

  set textContent(value: string) {
    this.replaceChildren();
    this.content = value;
  }

  set innerHTML(_: string) {
    throw new Error("禅道内容必须作为文本展示。");
  }

  append(...children: ElementStub[]): void {
    for (const child of children) child.parent = this;
    this.children.push(...children);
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
      await listener(new Event(type));
    await this.parent?.emit(type);
  }
}

const emptyStories = {
  ok: true,
  data: { items: [], countsByProgress: {} },
  scope: { asOf: "2026-11-30T08:00:00Z", filters: {} },
  completeness: "complete",
  gaps: [],
};

function writer(draft: object, step: number, switchable = true) {
  return {
    readDraft: () => draft,
    prefill: vi.fn(),
    canSwitchDraft: () => switchable,
    draftBridge: undefined,
    wizard: {
      getStep: () => step,
      getMeta: () => ({ step, stepTitle: "", intakeMode: "standard" }),
      goToStep: vi.fn(),
    },
  };
}

const draft = {
  product: "4",
  module: "81",
  title: "按部门筛选",
  spec: { scope: "增加部门筛选" },
  verify: "选择后只返回本部门",
};

type DraftState = {
  writer?: ReturnType<typeof writer>;
  onLeave?: () => void;
};

function context(state: DraftState, overrides: Record<string, unknown> = {}) {
  const call = vi.fn<Call>(async () => emptyStories);
  return {
    role: {
      id: "DM",
      label: "设计主管",
      actions: ["create_story", "query_stories"],
    },
    account: "design",
    instanceId: "inst-1",
    readOnly: false,
    aiEnabled: false,
    call,
    current: () => true,
    navigate: vi.fn(),
    openTool: vi.fn(),
    openStory: vi.fn(),
    close: vi.fn(),
    setBadge: vi.fn(),
    toast: vi.fn(),
    unbindForm: vi.fn(),
    bindForm: vi.fn(),
    renderWrite: vi.fn((...args: unknown[]) => {
      void args;
      return state.writer;
    }),
    onLeave: (fn: () => void) => {
      state.onLeave = fn;
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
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

describe("Issue #12 Track D 提需草稿跨正式导航恢复", () => {
  it("从工作台往返时恢复同一草稿与当前步骤", async () => {
    const state: DraftState = {};
    state.writer = writer(draft, 3);
    const firstCtx = context(state);
    const firstRoot = new ElementStub("main");
    await renderIntake(firstRoot, firstCtx);
    await vi.advanceTimersByTimeAsync(120);
    expect(state.onLeave).toBeTypeOf("function");

    state.onLeave?.();

    const second = writer({}, 1);
    const secondState = { writer: second };
    const secondCtx = context(secondState);
    const secondRoot = new ElementStub("main");
    await renderIntake(secondRoot, secondCtx);
    await vi.advanceTimersByTimeAsync(120);
    expect(secondCtx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      expect.objectContaining({
        product: "4",
        module: "81",
        title: "按部门筛选",
        verify: "选择后只返回本部门",
      }),
      expect.objectContaining({ intakeMode: "standard" }),
    );
    expect(second.wizard.goToStep).toHaveBeenCalledWith(3, {
      skipAutoPreview: true,
      focus: false,
    });
  });

  it("账号或实例不同不读取他人草稿，显式带入新上下文会清空旧草稿", async () => {
    const state: DraftState = {};
    state.writer = writer(draft, 3);
    const firstCtx = context(state);
    await renderIntake(new ElementStub("main"), firstCtx);
    await vi.advanceTimersByTimeAsync(120);
    state.onLeave?.();

    const other = writer({}, 1);
    const otherCtx = context({ writer: other }, { account: "other" });
    await renderIntake(new ElementStub("main"), otherCtx);
    await vi.advanceTimersByTimeAsync(120);
    expect(otherCtx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      {},
      expect.anything(),
    );
    expect(other.wizard.goToStep).not.toHaveBeenCalled();

    const explicit = writer({}, 1);
    const explicitState = { writer: explicit };
    const explicitCtx = context(explicitState);
    await renderIntake(new ElementStub("main"), explicitCtx, {
      requirementId: 72,
      title: "带入的新诉求",
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(explicitCtx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      expect.objectContaining({ requirementId: 72, title: "带入的新诉求" }),
      expect.anything(),
    );

    const back = writer({}, 1);
    const backCtx = context({ writer: back });
    await renderIntake(new ElementStub("main"), backCtx);
    await vi.advanceTimersByTimeAsync(120);
    expect(backCtx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      {},
      expect.anything(),
    );
  });

  it("确认后的草稿清空，未完成回执恢复时不覆盖回执步骤", async () => {
    const state: DraftState = {};
    state.writer = writer(draft, 3);
    const firstCtx = context(state);
    const firstRoot = new ElementStub("main");
    await renderIntake(firstRoot, firstCtx);
    await vi.advanceTimersByTimeAsync(120);
    const options = firstCtx.renderWrite.mock.calls[0]?.[3] as
      { onReceipt?: (receipt: { status: string }) => void } | undefined;
    options?.onReceipt?.({ status: "confirmed" });
    await vi.advanceTimersByTimeAsync(120);
    if (state.writer) state.writer.canSwitchDraft = () => false;
    state.onLeave?.();

    const after = writer({}, 1);
    const afterCtx = context({ writer: after });
    await renderIntake(new ElementStub("main"), afterCtx);
    await vi.advanceTimersByTimeAsync(120);
    expect(afterCtx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      {},
      expect.anything(),
    );

    const receiptState: DraftState = {};
    const receiptWriter = writer(draft, 4, false);
    receiptState.writer = receiptWriter;
    const receiptCtx = context(receiptState);
    await renderIntake(new ElementStub("main"), receiptCtx);
    await vi.advanceTimersByTimeAsync(120);
    receiptState.onLeave?.();
    expect(
      sessionStorage.getItem(
        `bzt.portal.intake-draft.${JSON.stringify(["inst-1", "design", "DM"])}`,
      ),
    ).toBeNull();
  });
});
