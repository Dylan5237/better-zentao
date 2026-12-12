import { afterEach, describe, expect, it, vi } from "vitest";
import { allTools } from "../../src/contracts/tools/index.ts";
// @ts-expect-error The packaged portal is a native browser module.
import * as dailyPages from "../../web/daily-pages.js";

const { renderIntake, renderStories, renderStoryDrawer } = dailyPages;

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
    return [
      this.content,
      ...this.children.map((child) => child.textContent),
    ].join(" ");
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

  replaceChildren(...children: ElementStub[]): void {
    for (const child of this.children) delete child.parent;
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

  async emit(
    type: string,
    event = new Event(type, { bubbles: true }),
  ): Promise<void> {
    for (const listener of this.events.get(type) ?? []) await listener(event);
    if (!event.cancelBubble) await this.parent?.emit(type, event);
  }

  find(predicate: (node: ElementStub) => boolean): ElementStub {
    const nodes: ElementStub[] = [...this.children];
    for (const node of nodes) {
      if (predicate(node)) return node;
      nodes.push(...node.children);
    }
    throw new Error("测试找不到对应控件。");
  }
}

const date = "2026-11-26T01:02:03Z";
const story = {
  id: 72,
  title: "<img src=x> 部门筛选",
  url: "https://zentao.example/story-view-72.html",
  category: "design",
  status: "draft",
  product: { id: 4, name: "业务平台", untrusted: true },
  module: { id: 81, path: "组织管理", untrusted: true },
  progress: { value: "未就绪", level: "recorded" },
  maintainer: { account: "design", realname: "设计人员", untrusted: true },
  currentOwner: { account: "review", realname: "评审人员", untrusted: true },
  riskCodes: [],
  untrusted: true,
};

function result(data: object, partial = false) {
  return {
    ok: true,
    data,
    scope: { asOf: date, filters: {} },
    completeness: partial ? "partial" : "complete",
    gaps: partial ? [{ source: "story:82", reason: "读取超时" }] : [],
    inferences: [],
  };
}

function context(call: Call, actions: readonly string[] = []) {
  const prefill = vi.fn();
  return {
    role: { id: "DM", label: "设计主管", actions },
    account: "design",
    call,
    current: () => true,
    navigate: vi.fn(),
    openTool: vi.fn(),
    openStory: vi.fn(),
    close: vi.fn(),
    prefill,
    renderWrite: vi.fn(() => ({ prefill })),
  };
}

function button(root: ElementStub, text: string) {
  return root.find(
    (node) => node.tagName === "button" && node.textContent === text,
  );
}

function keydown(node: ElementStub, key: string) {
  return node.emit("keydown", Object.assign(new Event("keydown"), { key }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CR-002 WEB-03 原型需求工作流", () => {
  it("只在延迟读取的诉求列表显示卡片骨架，完成时进入空态", async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<unknown>();
    const call = vi.fn<Call>().mockReturnValue(response.promise);
    const ctx = context(call, ["query_stories", "create_story"]);
    const root = new ElementStub("main");
    const loading = renderIntake(root, ctx);
    const list = root.find((node) =>
      node.className.includes("intake-req-list"),
    );
    expect(root.textContent).toContain("待关联的用户需求");
    expect(list.attributes.get("aria-busy")).toBe("true");
    await vi.advanceTimersByTimeAsync(119);
    expect(list.children).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(
      list.find((node) => node.className === "req-intake-card"),
    ).toBeTruthy();
    expect(() => list.find((node) => node.tagName === "button")).toThrow();

    response.resolve(result({ items: [], countsByProgress: {} }));
    await loading;
    expect(list.attributes.has("aria-busy")).toBe(false);
    expect(list.textContent).toContain("当前范围内没有待关联的用户需求");
  });

  it("看板保留列头，切换台账后旧请求不会移除台账骨架或覆盖失败提示", async () => {
    vi.useFakeTimers();
    const board = Promise.withResolvers<unknown>();
    const ledger = Promise.withResolvers<unknown>();
    const call = vi
      .fn<Call>()
      .mockReturnValueOnce(board.promise)
      .mockReturnValueOnce(ledger.promise);
    const root = new ElementStub("main");
    const loading = renderStories(root, context(call, ["query_stories"]));
    const firstColumn = root.find(
      (node) => node.className === "board-col-card",
    );
    expect(firstColumn.textContent).toContain("设计中");
    await vi.advanceTimersByTimeAsync(120);
    expect(
      firstColumn.find((node) => node.className === "story-board-card"),
    ).toBeTruthy();

    const change = button(root, "全部需求台账").emit("click");
    const table = root.find(
      (node) => node.className === "table-wrap vp-table-scroll",
    );
    expect(table.textContent).toContain("需求标题与归属");
    expect(root.find((node) => node.tagName === "select")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(120);
    expect(table.find((node) => node.tagName === "td")).toBeTruthy();
    board.resolve(result({ items: [story], countsByProgress: { 未就绪: 1 } }));
    await loading;
    expect(table.find((node) => node.tagName === "td")).toBeTruthy();
    expect(root.textContent).not.toContain(story.title);
    ledger.reject(new Error("台账读取超时"));
    await change;
    expect(root.textContent).toContain("台账读取超时");
    expect(() => table.find((node) => node.tagName === "td")).toThrow();
    expect(table.attributes.has("aria-busy")).toBe(false);
  });

  it("详情抽屉按标签显示不同骨架，迟到的概览结果不覆盖研发范围", async () => {
    vi.useFakeTimers();
    const overview = Promise.withResolvers<unknown>();
    const dev = Promise.withResolvers<unknown>();
    const call = vi
      .fn<Call>()
      .mockReturnValueOnce(overview.promise)
      .mockReturnValueOnce(dev.promise);
    const root = new ElementStub("main");
    const loading = renderStoryDrawer(
      root,
      context(call, ["get_story_progress"]),
      72,
    );
    const content = root.find((node) =>
      node.className.includes("daily-drawer-content"),
    );
    await vi.advanceTimersByTimeAsync(120);
    expect(
      content.find((node) => node.className === "drawer-meta-card"),
    ).toBeTruthy();
    expect(button(root, "研发看范围")).toBeTruthy();

    const change = button(root, "研发看范围").emit("click");
    await vi.advanceTimersByTimeAsync(120);
    expect(
      content.find((node) => node.className.includes("daily-spec-card")),
    ).toBeTruthy();
    overview.resolve(result({ story }));
    await loading;
    expect(content.attributes.get("aria-busy")).toBe("true");
    expect(root.textContent).not.toContain(story.title);
    dev.resolve(result({ scope: "增加部门筛选", tasks: [] }));
    await change;
    expect(content.textContent).toContain("增加部门筛选");
    expect(content.attributes.has("aria-busy")).toBe(false);
  });

  it.each(["待接收", "已移交"])(
    "CR-018 反馈记录 %s 保留交接含义，不推断研发测试已经开始",
    async (value) => {
      const call = vi.fn<Call>(async (_, input) =>
        result({
          items:
            input.type === "requirement"
              ? []
              : [{ ...story, progress: { value, level: "inferred" } }],
          countsByProgress: {},
        }),
      );
      const ctx = {
        ...context(call, ["query_stories", "get_story_progress"]),
        readOnly: true,
      };
      ctx.role.id = "FB";
      const root = new ElementStub("main");
      await renderIntake(root, ctx);
      expect(root.textContent).toContain(value);
      expect(root.textContent).toContain("核对接收");
      expect(root.textContent).not.toContain("研发测试");
    },
  );

  it("按 v11 呈现业务反馈专用提需与本人进度", async () => {
    const call = vi
      .fn<Call>()
      .mockResolvedValue(result({ items: [], countsByProgress: {} }));
    const ctx = context(call, ["query_stories", "create_story"]);
    ctx.role.id = "FB";
    const root = new ElementStub("main");
    await renderIntake(root, ctx);
    expect(root.textContent).toContain("极简提诉求");
    expect(root.textContent).toContain("我反馈的诉求与进展");
    expect(
      root.find((node) => node.className === "intake-split vp-fill"),
    ).toBeTruthy();
    expect(call).toHaveBeenCalledWith(
      "query_stories",
      expect.objectContaining({
        type: "story",
        role: "raised",
        who: "design",
        limit: 100,
      }),
    );
  });

  it("P1-1 FB 提需求页超过 20 条记录时不静默缩减，全部可达", async () => {
    const manyStories = Array.from({ length: 25 }, (_, i) => ({
      ...story,
      id: 200 + i,
      title: `反馈需求 ${i + 1}`,
    }));
    const call = vi.fn<Call>().mockImplementation(async (_tool, input) => {
      if (input.type === "requirement")
        return result({ items: [], countsByProgress: {} });
      return result({
        items: manyStories,
        countsByProgress: { 未就绪: 25 },
        total: 25,
        hasMore: false,
      });
    });
    const ctx = context(call, ["query_stories", "create_story"]);
    ctx.role.id = "FB";
    const root = new ElementStub("main");
    await renderIntake(root, ctx);
    expect(call).toHaveBeenCalledWith("query_stories", {
      type: "requirement",
      unlinked: true,
      role: "raised",
      who: "design",
      limit: 100,
    });
    expect(call).toHaveBeenCalledWith("query_stories", {
      type: "story",
      status: ["all"],
      role: "raised",
      who: "design",
      limit: 100,
    });
    expect(root.textContent).toContain("反馈需求 1");
    expect(root.textContent).toContain("反馈需求 25");
  });

  it("按 v11 展示九步标准流转图并跳转实际业务入口", async () => {
    const call = vi.fn<Call>();
    const ctx = context(call, ["query_stories", "create_story"]);
    const root = new ElementStub("main");
    await renderStories(root, ctx, { tab: "flow" });
    expect(root.textContent).toContain("需求流转与阶段管线");
    expect(
      root.find((node) => node.className === "flow-grid").children,
    ).toHaveLength(9);
    await button(root, "前往对应视图").emit("click");
    expect(ctx.navigate).toHaveBeenCalledWith("intake");
    expect(call).not.toHaveBeenCalled();
  });

  it("从真实未关联清单带入当前提需表单并保留读取缺口", async () => {
    const requirement = { ...story, feedbackBy: "业务同事" };
    const call = vi
      .fn<Call>()
      .mockResolvedValue(
        result(
          { items: [requirement], countsByProgress: { 用户诉求: 1 } },
          true,
        ),
      );
    const ctx = context(call, ["query_stories", "create_story"]);
    const root = new ElementStub("main");
    await renderIntake(root, ctx, { mode: "backfilled" });

    expect(ctx.renderWrite).toHaveBeenCalledWith(
      expect.anything(),
      "create_story",
      {},
      expect.objectContaining({ intakeMode: "backfilled" }),
    );
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "query_stories",
      expect.objectContaining({ type: "requirement", unlinked: true }),
    );
    expect(root.textContent).toContain("读取超时");
    expect(root.textContent).toContain("<img src=x>");
    expect(() => root.find((node) => node.tagName === "img")).toThrow();
    await button(root, "一键带入并关联").emit("click");
    expect(ctx.prefill).toHaveBeenCalledWith({
      requirementId: 72,
      product: "4",
      module: "81",
      title: story.title,
      feedbackBy: "业务同事",
    });
  });

  it("用已有查询服务显示看板、台账筛选和按行开详情，快捷操作受角色权限约束", async () => {
    const call = vi
      .fn<Call>()
      .mockResolvedValue(
        result({ items: [story], countsByProgress: { 未就绪: 1 } }),
      );
    const ctx = context(call, [
      "query_stories",
      "get_story_progress",
      "decompose_stories",
    ]);
    const root = new ElementStub("main");
    await renderStories(root, ctx);
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "query_stories",
      expect.objectContaining({ category: "design", status: ["all"] }),
    );
    expect(root.textContent).toContain("评审与传递中");
    expect(root.textContent).toContain("已完待移交 / 已移交");
    // 禅道草稿还不能关联执行，实际拆解必须等激活后再做。
    expect(() => button(root, "生成三段任务")).toThrow();
    expect(root.textContent).toContain("先在禅道激活");
    expect(ctx.openStory).not.toHaveBeenCalled();
    await button(root, story.title).emit("click");
    expect(ctx.openStory).toHaveBeenCalledWith(72);

    await button(root, "全部需求台账").emit("click");
    expect(root.find((node) => node.tagName === "table")).toBeTruthy();
    const filter = root.find((node) => node.tagName === "select");
    filter.value = "未就绪";
    await filter.emit("change");
    expect(call).toHaveBeenLastCalledWith(
      "query_stories",
      expect.objectContaining({ progress: ["未就绪"], status: ["all"] }),
    );
    expect(() => button(root, "激活移交")).toThrow();
    for (const [, input] of call.mock.calls)
      expect(allTools.query_stories.input.safeParse(input).success).toBe(true);
  });

  it("从快捷入口直接打开全部研发需求及阶段筛选，并支持分页翻页", async () => {
    const call = vi.fn<Call>().mockResolvedValue(
      result({
        items: [story],
        countsByProgress: { 未就绪: 25 },
        page: 1,
        pageSize: 20,
        total: 25,
        hasMore: true,
      }),
    );
    const root = new ElementStub("main");
    await renderStories(root, context(call, ["query_stories"]), {
      tab: "all-stories",
    });
    expect(call).toHaveBeenCalledExactlyOnceWith("query_stories", {
      status: ["all"],
      page: 1,
      limit: 20,
    });
    expect(root.find((node) => node.tagName === "table")).toBeTruthy();
    expect(
      button(root, "全部需求台账 (25)").attributes.get("aria-pressed"),
    ).toBe("true");
    expect(
      root.find((node) => node.tagName === "select").parent?.parent?.hidden,
    ).toBe(false);
    await button(root, "下一页").emit("click");
    expect(call).toHaveBeenLastCalledWith("query_stories", {
      status: ["all"],
      page: 2,
      limit: 20,
    });

    // P1-2：关键词检索 260ms 防抖透传后端 query_stories.keyword 并重置到第 1 页（跨页命中）
    vi.useFakeTimers();
    const searchInput = root.find(
      (node) =>
        node.tagName === "input" &&
        node.attributes.get("aria-label") === "检索当前台账结果",
    );
    call.mockResolvedValueOnce(
      result({
        items: [{ ...story, id: 99, title: "第2页目标需求" }],
        countsByProgress: { 未就绪: 1 },
        page: 1,
        pageSize: 20,
        total: 1,
        hasMore: false,
      }),
    );
    searchInput.value = "#99";
    await searchInput.emit("input");
    await vi.advanceTimersByTimeAsync(260);
    expect(call).toHaveBeenLastCalledWith("query_stories", {
      status: ["all"],
      keyword: "#99",
      page: 1,
      limit: 20,
    });
    expect(root.textContent).toContain("第2页目标需求");

    // 无结果空态与 Enter 立即检索、清空恢复
    call.mockResolvedValueOnce(
      result({
        items: [],
        countsByProgress: {},
        page: 1,
        pageSize: 20,
        total: 0,
        hasMore: false,
      }),
    );
    searchInput.value = "不存在的关键词";
    await searchInput.emit("input");
    await keydown(searchInput, "Enter");
    expect(call).toHaveBeenLastCalledWith("query_stories", {
      status: ["all"],
      keyword: "不存在的关键词",
      page: 1,
      limit: 20,
    });

    const clearBtn = root.find((node) => node.className === "ledger-clear-btn");
    call.mockResolvedValueOnce(
      result({
        items: [story],
        countsByProgress: { 未就绪: 25 },
        page: 1,
        pageSize: 20,
        total: 25,
        hasMore: true,
      }),
    );
    await clearBtn.emit("click");
    expect(call).toHaveBeenLastCalledWith("query_stories", {
      status: ["all"],
      page: 1,
      limit: 20,
    });
  });

  it("设计人员（DS）打开提需求页时仅查询指派给自己的待关联用户需求", async () => {
    const call = vi
      .fn<Call>()
      .mockResolvedValue(result({ items: [], countsByProgress: {} }));
    const ctx = context(call, ["query_stories", "create_story"]);
    ctx.role.id = "DS";
    const root = new ElementStub("main");
    await renderIntake(root, ctx);
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "query_stories",
      expect.objectContaining({
        type: "requirement",
        unlinked: true,
        role: "assigned",
        page: 1,
        limit: 20,
      }),
    );
  });

  it("详情抽屉展示服务端进度、实现范围和可复制的真实卡片", async () => {
    const card = "【需求进度】部门筛选\n当前：准备中（记录）";
    const call = vi
      .fn<Call>()
      .mockResolvedValueOnce(
        result({
          story,
          progress: {
            value: "未就绪",
            level: "recorded",
            basis: "需求尚为草稿。",
          },
          people: { raisedBy: "business" },
          stages: [],
          related: { bugs: [] },
          risks: [],
          card,
        }),
      )
      .mockResolvedValueOnce(
        result({
          scope: "增加筛选 不做 / 已实现：不做批量导出",
          designRef: "业务说明第 4 节",
          verify: "选择部门后结果正确",
          tasks: [],
        }),
      );
    const copy = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const ctx = context(call, ["get_story_progress"]);
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    expect(root.textContent).toContain("需求尚为草稿");
    await button(root, "研发看范围").emit("click");
    expect(root.textContent).toContain("不做批量导出");
    expect(root.textContent).toContain("业务说明第 4 节");
    expect(call).toHaveBeenLastCalledWith("get_story_progress", {
      storyId: 72,
      view: "dev",
    });
    await button(root, "转发给业务").emit("click");
    await button(root, "一键复制企微进度卡").emit("click");
    expect(copy).toHaveBeenCalledExactlyOnceWith(card);
    expect(root.textContent).toContain("进度卡片已复制");
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, "get_story_progress", {
      storyId: 72,
      format: "card",
    });
  });

  it("CR-013 全部需求台账支持关系与原生状态组合筛选、持久化和全维度重置", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
    const call = vi.fn<Call>().mockResolvedValue(
      result({
        items: [{ ...story, status: "reviewing" }],
        countsByProgress: { 待评审: 1 },
        total: 1,
      }),
    );
    const root = new ElementStub("main");
    await renderStories(root, context(call, ["query_stories"]), {
      tab: "all-stories",
    });

    const roleSelect = root.find(
      (node) =>
        node.tagName === "select" &&
        node.attributes.get("aria-label") === "按归属关系筛选",
    );
    const statusSelect = root.find(
      (node) =>
        node.tagName === "select" &&
        node.attributes.get("aria-label") === "按原生状态筛选",
    );
    roleSelect.value = "assigned";
    await roleSelect.emit("change");
    statusSelect.value = "changing";
    await statusSelect.emit("change");

    expect(call).toHaveBeenLastCalledWith("query_stories", {
      role: "assigned",
      status: ["changing"],
      page: 1,
      limit: 20,
    });
    for (const [, input] of call.mock.calls)
      expect(allTools.query_stories.input.safeParse(input).success).toBe(true);

    // 清空筛选应还原所有筛选维度
    call.mockResolvedValueOnce(
      result({ items: [], countsByProgress: {}, total: 0 }),
    );
    const stageSelect = root.find((node) => node.tagName === "select");
    stageSelect.value = "未就绪";
    await stageSelect.emit("change");
    await button(root, "清空筛选").emit("click");
    expect(call).toHaveBeenLastCalledWith("query_stories", {
      status: ["all"],
      page: 1,
      limit: 20,
    });
  });

  const designDetail = {
    story: { ...story, status: "active" },
    progress: { value: "待传递", level: "recorded" },
    people: { raisedBy: "pm" },
    stages: [
      {
        stage: "review",
        required: true,
        state: "done",
        tasks: [],
        evidence: [],
      },
    ],
    related: { bugs: [], features: [] },
    risks: [],
    card: "已核实的进度卡",
  };

  it.each(["可接收", "只读", "其他人", "数据不全", "已拆解"])(
    "CR-020 主管从本人新接收的需求打开拆解表单，%s",
    async (mode) => {
      const incoming = {
        ...designDetail,
        story: {
          ...designDetail.story,
          category: "feature",
          currentOwner: { account: mode === "其他人" ? "other" : "lead" },
        },
        progress: {
          value: mode === "已拆解" ? "研发中" : "待接收",
          level: "recorded",
        },
        stages: [
          {
            stage: "dev",
            state: mode === "已拆解" ? "doing" : "missing",
            required: true,
            tasks: [],
            evidence: [],
          },
        ],
      };
      const call = vi
        .fn<Call>()
        .mockResolvedValue(result(incoming, mode === "数据不全"));
      const ctx = {
        ...context(call),
        account: "lead",
        role: {
          id: "RM",
          label: "研发主管",
          actions: ["get_story_progress", "decompose_stories"],
        },
        readOnly: mode === "只读",
      };
      const root = new ElementStub("main");
      await renderStoryDrawer(root, ctx, 72);
      if (mode === "可接收") {
        await button(root, "拆解任务并接收").emit("click");
        expect(ctx.openTool).toHaveBeenCalledWith(
          "decompose_stories",
          { storyIds: [72], template: "feature" },
          { preview: false },
        );
      } else expect(root.textContent).not.toContain("拆解任务并接收");
    },
  );

  it("CR-020 集中详情权限失效，立即撤掉标题和操作，切换卡片不能复活旧数据", async () => {
    const denied = Object.assign(new Error("无法核实当前权限"), {
      code: "PERMISSION_DENIED",
    });
    const call = vi
      .fn<Call>()
      .mockResolvedValueOnce(result(designDetail))
      .mockRejectedValue(denied);
    const root = new ElementStub("main");
    const ctx = {
      ...context(call, ["get_story_progress", "handoff_story"]),
      serverMode: true,
    };
    await renderStoryDrawer(root, ctx, 72);
    expect(root.textContent).toContain(story.title);
    await button(root, "同步详情").emit("click");
    expect(root.textContent).not.toContain(story.title);
    expect(root.textContent).not.toContain("待传递");
    expect(root.textContent).toContain("无法核实当前权限");
    await button(root, "转发给业务").emit("click");
    expect(root.textContent).not.toContain(designDetail.card);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("CR-020 评审已完成可准备移交并核对接收人，不能自动确认传递", async () => {
    const call = vi.fn<Call>().mockResolvedValue(result(designDetail));
    const ctx = context(call, ["get_story_progress", "handoff_story"]);
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    await button(root, "准备移交研发").emit("click");
    expect(ctx.openTool).toHaveBeenCalledWith(
      "handoff_story",
      { storyId: 72, mode: "from_design" },
      { preview: false },
    );
    expect(root.textContent).toContain("传递任务");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("CR-020 激活后无任务才可预览三段拆解", async () => {
    const call = vi.fn<Call>().mockResolvedValue(
      result({
        ...designDetail,
        progress: { value: "设计中", level: "recorded" },
        stages: [],
      }),
    );
    const ctx = context(call, ["get_story_progress", "decompose_stories"]);
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    await button(root, "生成【设计/评审/传递】三段任务").emit("click");
    expect(ctx.openTool).toHaveBeenCalledWith(
      "decompose_stories",
      { storyIds: [72], template: "design" },
      { preview: true },
    );
  });

  it("CR-020 研发中和测试中是需求业务阶段，不冒充任务已开工", async () => {
    for (const [stage, value, label] of [
      ["dev", "研发中", "研发"],
      ["test", "测试中", "测试"],
    ]) {
      const payload = {
        ...designDetail,
        story: { ...designDetail.story, category: "feature" },
        progress: { value, level: "recorded" },
        stages: [
          {
            stage,
            state: "not_started",
            required: true,
            tasks: [
              { id: 11, name: "核对需求", status: "wait", isParent: false },
            ],
          },
        ],
      };
      const call = vi.fn<Call>().mockResolvedValue(result(payload));
      const root = new ElementStub("main");
      await renderStoryDrawer(root, context(call, ["get_story_progress"]), 72);
      expect(root.textContent).toContain(label + "任务已建，尚未开始");
    }
  });

  it("CR-020 关联研发直接跟进，不能引导重复创建或从缺口生成进度卡", async () => {
    const call = vi.fn<Call>().mockResolvedValue(
      result(
        {
          ...designDetail,
          related: { bugs: [], features: [88] },
          progress: { value: "待移交", level: "recorded" },
        },
        true,
      ),
    );
    const ctx = context(call, ["get_story_progress", "handoff_story"]);
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    expect(root.textContent).toContain("关联研发需求");
    await button(root, "#88").emit("click");
    expect(ctx.openStory).toHaveBeenCalledWith(88);
    expect(root.textContent).not.toContain("移交研发");
    await button(root, "转发给业务").emit("click");
    expect(root.textContent).not.toContain("一键复制");
    expect(root.textContent).toContain("请先同步详情");
  });

  it("CR-020 只读工作台可带编号向本地 Agent 提问，不带入禅道原文或授权", async () => {
    const call = vi.fn<Call>().mockResolvedValue(result(designDetail));
    const copy = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    const ctx = { ...context(call, ["get_story_progress"]), readOnly: true };
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    await button(root, "复制给本地 Agent").emit("click");
    expect(copy).toHaveBeenCalledWith(
      expect.stringMatching(/#72.*预览.*等我确认/u),
    );
    expect(copy.mock.calls[0]?.[0]).not.toContain(story.title);
    expect(ctx.openTool).not.toHaveBeenCalled();
  });

  it("CR-013 详情抽屉同步失败保留已有内容、显示待审核/变更中状态且关联需求可点击跳转", async () => {
    const call = vi
      .fn<Call>()
      .mockResolvedValueOnce(
        result({
          story: { ...story, status: "reviewing" },
          progress: { value: "待评审", level: "recorded" },
          people: { raisedBy: "pm" },
          stages: [],
          related: { bugs: [], pair: 88, derivesFrom: 55 },
          risks: [],
          card: "卡片",
        }),
      )
      .mockRejectedValueOnce(new Error("同步超时"));
    const ctx = context(call, ["get_story_progress"]);
    const root = new ElementStub("main");
    await renderStoryDrawer(root, ctx, 72);
    expect(root.textContent).toContain("待审核");

    // 关联区配对与派生编号可点击跳转
    await button(root, "#88").emit("click");
    await button(root, "#55").emit("click");
    expect(ctx.openStory).toHaveBeenCalledWith(88);
    expect(ctx.openStory).toHaveBeenCalledWith(55);

    // 手动刷新失败保留已渲染详情并在顶部提醒
    await button(root, "同步详情").emit("click");
    expect(root.textContent).toContain("同步失败，仍显示上次已加载的详情");
    expect(root.textContent).toContain("#88");
  });

  it("CR-018 只读提需允许一句话起草、回看与手动复制，不调用写入、不保存原文", async () => {
    const call = vi.fn<Call>();
    const ctx = { ...context(call), readOnly: true };
    const root = new ElementStub("main");
    await renderIntake(root, ctx);
    const draft = root.find((n) => n.tagName === "textarea");
    const copy = button(root, "复制草稿");
    await copy.emit("click");
    expect(root.textContent).toContain("先写下");
    draft.value = "<b>列表筛选</b> 切换后希望保留";
    await draft.emit("input");
    await copy.emit("click");
    expect(root.textContent).toContain("<b>列表筛选</b>");
    expect(root.textContent).toContain("待确认");
    expect(root.textContent).toContain("未提交");
    expect(root.textContent).not.toContain("已受理");
    expect(ctx.renderWrite).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    await renderIntake(root, ctx);
    expect(root.find((n) => n.tagName === "textarea").value).toBe("");
    expect(root.textContent).not.toContain("列表筛选");
  });

  it("CR-013 集中只读模式下禁用提需求写入并隐藏流转写操作按钮", async () => {
    const call = vi.fn<Call>().mockResolvedValue(
      result({
        items: [{ ...story, status: "draft", progress: { value: "未就绪" } }],
        countsByProgress: { 未就绪: 1 },
      }),
    );
    const intakeCtx = {
      ...context(call, ["query_stories", "create_story"]),
      readOnly: true,
    };
    const intakeRoot = new ElementStub("main");
    await renderIntake(intakeRoot, intakeCtx);
    expect(intakeCtx.renderWrite).not.toHaveBeenCalled();
    expect(intakeRoot.textContent).toContain("集中只读模式");

    const storiesCtx = {
      ...context(call, [
        "query_stories",
        "get_story_progress",
        "decompose_stories",
        "handoff_story",
      ]),
      readOnly: true,
    };
    const storiesRoot = new ElementStub("main");
    await renderStories(storiesRoot, storiesCtx);
    expect(storiesRoot.textContent).toContain("只读查看");
    expect(() => button(storiesRoot, "生成三段任务")).toThrow();
  });
});
