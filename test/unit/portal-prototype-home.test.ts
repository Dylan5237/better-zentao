import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The packaged portal is a native browser module.
import { renderWorkbench } from "../../web/workbench-page.js";
// @ts-expect-error The packaged portal is a native browser module.
import { renderPersonalHome } from "../../web/personal-home.js";

class ElementStub {
  readonly children: ElementStub[] = [];
  readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  private content = "";
  parent?: ElementStub;
  disabled = false;
  hidden = false;
  className = "";
  value = "";
  style = {
    setProperty: (name: string, value: string) =>
      this.attributes.set(name, value),
  };
  ownerDocument = { createElement: (tag: string) => new ElementStub(tag) };

  constructor(readonly tag: string) {}

  get isConnected(): boolean {
    return this.parent ? this.parent.isConnected : true;
  }

  get textContent(): string {
    return (
      this.content + this.children.map((child) => child.textContent).join("")
    );
  }

  set textContent(text: string) {
    this.content = text;
    this.children.length = 0;
  }

  set innerHTML(_: string) {
    throw new Error("必须以文本节点渲染禅道数据。");
  }

  append(...children: ElementStub[]) {
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }

  replaceChildren(...children: ElementStub[]) {
    for (const child of this.children) delete child.parent;
    this.textContent = "";
    this.append(...children);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(event: string, listener: (event: unknown) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  submit() {
    const list = this.listeners.get("submit");
    if (!list?.length) throw new Error("缺少提交入口");
    for (const listener of list)
      Reflect.apply(listener, this, [{ preventDefault() {} }]);
  }

  click() {
    const list = this.listeners.get("click");
    if (!list?.length) throw new Error("缺少点击入口");
    for (const listener of list)
      Reflect.apply(listener, this, [
        { preventDefault() {}, stopPropagation() {} },
      ]);
  }

  edit(value: string) {
    this.value = value;
    for (const event of ["input", "change"])
      for (const listener of this.listeners.get(event) ?? [])
        Reflect.apply(listener, this, [{ target: this }]);
  }

  keydown(key: string) {
    for (const listener of this.listeners.get("keydown") ?? [])
      Reflect.apply(listener, this, [{ key, preventDefault() {} }]);
  }

  descendants(match: (node: ElementStub) => boolean): ElementStub[] {
    return this.children.flatMap((child) => [
      ...(match(child) ? [child] : []),
      ...child.descendants(match),
    ]);
  }
}

const person = { account: "operator", realname: "本人" };
const story = {
  id: 37,
  title: "<b>权限筛选</b>",
  url: "https://zentao.example/story/37",
  category: "feature",
  status: "active",
  product: { id: 9, name: "工作台" },
  module: { id: 12, path: "权限管理" },
  maintainer: { account: "designer", realname: "状态维护人" },
  currentOwner: person,
  receiver: person,
  feedbackBy: "业务同事",
  progress: { value: "待测试", level: "inferred" },
};
const task = {
  id: 11,
  name: "校验部门筛选",
  url: "https://zentao.example/task/11",
  deadline: "2026-11-26",
  estStarted: "2026-11-24",
  timeState: "due_today",
  story: { id: story.id, title: story.title },
  isParent: false,
};

function data(value: unknown, extra = {}) {
  return {
    ok: true,
    data: value,
    scope: {
      asOf: "2026-11-26T05:20:00.000Z",
      filters: { month: "2026-11" },
    },
    completeness: "complete",
    gaps: [],
    inferences: [],
    ...extra,
  };
}

function page(
  id: string,
  label: string,
  actions: string[],
  responses: Record<string, unknown>,
  options: {
    mode?: "meridian" | "hybrid" | "zentao";
    readOnly?: boolean;
    designMaintainers?: { account: string; realname?: string; lead: boolean }[];
    displayName?: string;
    releaseCalendar?: { product: number; version: string; date: string }[];
  } = {},
) {
  const root = new ElementStub("div");
  const ctx = {
    role: { id, label, actions },
    account: person.account,
    mode: "meridian",
    ...options,
    setMode: vi.fn(),
    call: vi.fn<(tool: string, input: unknown) => Promise<unknown>>(
      async (tool) => {
        if (!actions.includes(tool)) throw new Error("调用了无权访问的工具");
        const response = responses[tool];
        if (response instanceof Error) throw response;
        return response;
      },
    ),
    current: vi.fn(() => true),
    navigate: vi.fn(),
    openTool: vi.fn(),
    openStory: vi.fn(),
  };
  return { root, ctx };
}

function find(root: ElementStub, tag: string, label?: string) {
  const node = root.descendants(
    (entry) => entry.tag === tag && (!label || entry.textContent === label),
  )[0];
  if (!node) throw new Error(`找不到 ${tag} ${label ?? ""}`);
  return node;
}

function metric(root: ElementStub, label: string) {
  const node = root.descendants(
    (entry) =>
      /(?:^|\s)kpi-card(?:\s|$)/u.test(entry.className) &&
      entry.children.some((child) => child.textContent === label),
  )[0];
  if (!node) throw new Error(`找不到指标 ${label}`);
  return node.descendants((entry) => entry.className.includes("kpi-num"))[0]
    ?.textContent;
}

function shows(root: ElementStub, ...labels: string[]) {
  for (const label of labels) expect(root.textContent).toContain(label);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("M2 集中模式个人待办", () => {
  it("CR-020 详情发现 Agent 移交、改派或本人任务改期才要求补读首页", async () => {
    const root = new ElementStub("div");
    const source = {
      ...story,
      category: "design",
      progress: { value: "待移交", level: "recorded" },
    };
    const ctx = {
      serverMode: true,
      role: { id: "DS" },
      account: person.account,
      navigation: [],
      onSync: vi.fn(),
      call: async () =>
        data({ raised: [source], action: { dueToday: [task] } }),
    };
    await renderPersonalHome(root, ctx);
    const check = ctx.onSync.mock.calls[0]![1] as (
      id: number,
      detail: unknown,
    ) => boolean;
    const detail = {
      story: source,
      progress: source.progress,
      stages: [{ tasks: [task] }],
    };
    expect(check(37, data(detail))).toBe(false);
    for (const update of [
      { maintainer: person },
      { receiver: story.maintainer },
      { nextStage: "acceptance" },
    ])
      expect(
        check(37, data({ ...detail, story: { ...source, ...update } })),
      ).toBe(true);
    expect(check(37, data({ ...detail, progress: { value: "已移交" } }))).toBe(
      true,
    );
    expect(
      check(
        37,
        data({
          ...detail,
          story: { ...source, currentOwner: story.maintainer },
        }),
      ),
    ).toBe(true);
    expect(
      check(
        37,
        data({
          ...detail,
          stages: [{ tasks: [{ ...task, deadline: "2026-11-28" }] }],
        }),
      ),
    ).toBe(true);
    expect(check(37, data(detail, { completeness: "partial" }))).toBe(true);
    expect(check(37, undefined)).toBe(true);
  });

  it("CR-020 直接搜索 Agent 新建的研发需求后重取本人待办，其他人的无关详情不触发", async () => {
    const ctx = {
      serverMode: true,
      role: { id: "DS" },
      account: person.account,
      navigation: [],
      onSync: vi.fn(),
      call: async () => data({ raised: [{ ...story, category: "design" }] }),
    };
    await renderPersonalHome(new ElementStub("div"), ctx);
    const check = ctx.onSync.mock.calls[0]![1] as (
      id: number,
      detail: unknown,
    ) => boolean;
    const feature = {
      ...story,
      id: 202,
      currentOwner: story.maintainer,
      receiver: story.maintainer,
    };
    const changed = (detail: object) =>
      check(202, data({ story: feature, stages: [], ...detail }));
    expect(changed({ related: { derivesFrom: 37 } })).toBe(true);
    expect(changed({ story: { ...feature, maintainer: person } })).toBe(true);
    expect(changed({ story: { ...feature, currentOwner: person } })).toBe(true);
    expect(changed({ people: { raisedBy: person.account } })).toBe(true);
    expect(
      changed({ stages: [{ tasks: [{ ...task, assignedTo: person }] }] }),
    ).toBe(true);
    expect(changed({ related: { derivesFrom: 55 } })).toBe(false);
    expect(changed({})).toBe(false);
  });

  it.each(["DS", "DM"])(
    "CR-020 %s 首屏按已核实的交接、等待与跟进展示，避免重复计数",
    async (id) => {
      const root = new ElementStub("div");
      const openStory = vi.fn();
      const transfer = {
        ...story,
        category: "design",
        title: "待移交的方案",
        progress: { value: "待移交", level: "recorded" },
      };
      const follow = {
        ...story,
        id: 38,
        title: "同事在跟进",
        currentOwner: { account: "qa", realname: "测试同事" },
        nextStage: "test",
        nextTimeState: "overdue",
        nextDeadline: "2026-11-25",
      };
      const waiting = {
        ...story,
        id: 39,
        title: "等补充材料",
        waitingFor: story.maintainer,
        status: "draft",
      };
      const call = vi.fn(async (_tool: string, input: { homeView: string }) =>
        input.homeView === "priorities"
          ? data({})
          : data(
              {
                new: [transfer, follow],
                raised: [
                  transfer,
                  follow,
                  waiting,
                  { ...follow, id: 40, title: "已关闭事项", status: "closed" },
                  {
                    ...transfer,
                    id: 41,
                    title: "他人负责的交接",
                    currentOwner: follow.currentOwner,
                  },
                  {
                    ...story,
                    id: 42,
                    title: "等研发接收",
                    currentOwner: follow.currentOwner,
                    progress: { value: "待接收", level: "recorded" },
                  },
                ],
                maintained: [transfer, follow],
                waiting_ready: [waiting],
              },
              {
                inferences: [
                  {
                    field: "story:38:followUp",
                    level: "recorded",
                    basis: "测试任务已建，待开测",
                  },
                ],
              },
            ),
      );
      await renderPersonalHome(root, {
        serverMode: true,
        readOnly: true,
        role: { id },
        account: person.account,
        navigation: [],
        call,
        openStory,
      });
      const side = root.descendants((n) => n.className === "ph-side-stack")[0]!;
      shows(
        side,
        "设计交接",
        "待移交的方案",
        "等补充材料",
        "等待 状态维护人",
        "我在跟进",
        "同事在跟进",
        "当前处理人 测试同事",
        "测试任务已建，待开测",
        "已逾期",
        "2026-11-25",
      );
      expect(side.textContent).not.toMatch(/已关闭事项|确认移交|测试中/u);
      expect(side.textContent.match(/同事在跟进/gu)).toHaveLength(1);
      expect(side.textContent.match(/待移交的方案/gu)).toHaveLength(1);
      const [mine, theirs] = side.descendants(
        (n) => n.className === "ph-collaboration",
      );
      expect(mine!.textContent).not.toContain("他人负责的交接");
      expect(theirs!.textContent).toContain("他人负责的交接");
      expect(theirs!.textContent).toMatch(
        /同事在跟进.*等研发接收.*他人负责的交接/su,
      );
      expect(theirs!.textContent).not.toContain("准备移交研发");
      find(side, "button", transfer.title).click();
      expect(openStory).toHaveBeenCalledWith(37);
      expect(call).toHaveBeenCalledTimes(2);
    },
  );

  it("CR-020 首页明确提示正文维护人覆盖范围，只提供本职责已授权的核对入口", async () => {
    const root = new ElementStub("div");
    const openRoleTool = vi.fn();
    const ctx = {
      serverMode: true,
      role: { id: "DS" },
      account: person.account,
      openRoleTool,
      call: async (_tool: string, input: { homeView: string }) =>
        input.homeView === "priorities"
          ? data({})
          : data(
              {},
              {
                hints: ["所选月有 12 条未关闭需求尚未核对正文角色标签。"],
                inferences: [
                  {
                    field: "maintained",
                    level: "inferred",
                    basis: "未核实正文标签",
                  },
                ],
              },
            ),
    };
    await renderPersonalHome(root, {
      ...ctx,
      navigation: [
        {
          tool: "query_stories",
          kind: "read",
          roleId: "DS",
          label: "需求查询",
        },
      ],
    });
    expect(root.textContent).toContain("12 条未关闭需求尚未核对正文角色标签");
    find(root, "button", "核对我维护的需求").click();
    expect(openRoleTool).toHaveBeenCalledWith("DS", "query_stories", {
      role: "maintainer",
    });
    await renderPersonalHome(root, {
      ...ctx,
      navigation: [
        {
          tool: "query_stories",
          kind: "read",
          roleId: "FB",
          label: "需求查询",
        },
      ],
    });
    expect(root.textContent).not.toContain("核对我维护的需求");
    await renderPersonalHome(root, {
      ...ctx,
      navigation: [],
      call: async () => data({}),
    });
    expect(root.textContent).not.toContain("正文角色标签");
  });

  it("CR-020 设计跟进仅使用本轮结果，不把部分数据或无证据阶段说成已移交", async () => {
    const root = new ElementStub("div");
    await renderPersonalHome(root, {
      serverMode: true,
      role: { id: "DS" },
      account: person.account,
      navigation: [],
      call: async (_tool: string, input: { homeView: string }) =>
        input.homeView === "priorities"
          ? data({ raised: [{ ...story, title: "已撤权" }] })
          : data(
              {
                raised: [
                  {
                    ...story,
                    category: "design",
                    progress: { value: "无法判断", level: "inferred" },
                  },
                ],
              },
              {
                completeness: "partial",
                gaps: [{ source: "story", reason: "无法核实原生关联" }],
              },
            ),
    });
    expect(root.textContent).not.toMatch(/已撤权|已移交|待移交|确认移交/u);
    shows(root, "无法核实原生关联", "仅显示已核实的事项");
  });

  it.each(["替换", "撤权", "部分"])(
    "AC-60c 集中首页先出已核实任务，完整查询%s后不残留旧内容",
    async (outcome) => {
      const root = new ElementStub("div");
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const call = vi.fn(
        async (_tool: string, input: { homeView?: string }) => {
          if (input.homeView === "priorities")
            return data({ action: { dueToday: [task] } });
          await gate;
          if (outcome === "撤权") throw new Error("没有权限");
          return data(
            { raised: [story] },
            outcome === "部分"
              ? {
                  completeness: "partial",
                  gaps: [{ source: "me", reason: "未能核对来源" }],
                }
              : {},
          );
        },
      );
      const pending = renderPersonalHome(root, {
        serverMode: true,
        navigation: [],
        call,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const first = root.textContent;
      const ready = root.children[0]?.attributes.get("data-home-ready");
      finish();
      await pending;
      expect(first).toContain(task.name);
      expect(first).toContain("正在核对交接");
      expect(ready).toBe("true");
      expect(call.mock.calls.map(([, input]) => input)).toEqual([
        { homeView: "priorities", markSeen: false },
        { homeView: "full", markSeen: false },
      ]);
      expect(root.textContent).not.toContain(task.name);
      if (outcome === "撤权") {
        expect(
          root.children[0]?.attributes.get("data-home-ready"),
        ).toBeUndefined();
        expect(root.textContent).toContain("已清除");
      } else {
        expect(root.textContent).toContain(story.title);
        expect(root.children[0]?.attributes.get("data-home-complete")).toBe(
          "true",
        );
        if (outcome === "部分")
          expect(root.textContent).toContain("未能核对来源");
      }
    },
  );

  it.each(["DS", "PM"])(
    "AC-60c %s 没有任务时可以直接打开已核实的待评审需求，复核失败立即移除",
    async (id) => {
      const root = new ElementStub("div");
      const openStory = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const call = vi.fn(async (_tool: string, input: { homeView: string }) => {
        if (input.homeView === "priorities")
          return data({ action: { toReview: [story] } });
        await gate;
        throw new Error("没有权限");
      });
      const pending = renderPersonalHome(root, {
        serverMode: true,
        role: { id },
        navigation: [],
        openStory,
        call,
      });
      await new Promise((r) => setTimeout(r, 0));
      try {
        shows(root, story.title, "待评审", "正在核对");
        expect(root.children[0]?.attributes.get("data-home-ready")).toBe(
          "true",
        );
        expect(
          root.children[0]?.attributes.get("data-home-complete"),
        ).toBeUndefined();
        find(root, "button", story.title).click();
        expect(openStory).toHaveBeenCalledWith(story.id);
      } finally {
        release();
        await pending;
      }
      expect(root.textContent).not.toContain(story.title);
      expect(
        root.children[0]?.attributes.get("data-home-ready"),
      ).toBeUndefined();
      expect(call.mock.calls.map(([, i]) => i.homeView)).toEqual([
        "priorities",
        "full",
      ]);
    },
  );

  it("AC-60c 首批没有任务不能把加载提示计为可行动结果", async () => {
    const root = new ElementStub("div");
    let early: string | undefined;
    let reads = 0;
    await renderPersonalHome(root, {
      serverMode: true,
      navigation: [],
      call: async () => {
        if (++reads === 1) return data({});
        early = root.children[0]?.attributes.get("data-home-ready");
        return data({ action: { toReview: [story] } });
      },
    });
    expect(early).toBeUndefined();
    expect(root.children[0]?.attributes.get("data-home-ready")).toBe("true");
    expect(root.textContent).toContain(story.title);
  });

  it("AC-60c 反馈职责只读本人提出，省去无意义的任务区和第二次读取", async () => {
    const root = new ElementStub("div");
    const call = vi.fn(async () => data({ raised: [story] }));
    await renderPersonalHome(root, {
      serverMode: true,
      role: { id: "FB" },
      navigation: [],
      call,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("get_my_work", {
      groups: ["raised"],
      markSeen: false,
    });
    expect(root.textContent).toContain(story.title);
    expect(root.textContent).not.toContain("待接收与评审");
    expect(root.children[0]?.attributes.get("data-home-complete")).toBe("true");
  });

  it("CR-018 同一任务只展示一次，同时保留时间与开测证据，可就地筛选和展开余下需求", async () => {
    const root = new ElementStub("div");
    const check = {
      ...task,
      name: "验证移动排期",
      status: "wait",
      timeState: "due_today",
    };
    const rows = Array.from({ length: 9 }, (_, i) => ({
      ...story,
      id: 200 + i,
      title: "跟进项" + i,
    }));
    const call = vi.fn(async () =>
      data({
        action: { dueToday: [check], toReview: [rows[0]] },
        can_start: { tests: [check] },
        raised: rows,
      }),
    );
    await renderPersonalHome(root, {
      call,
      current: () => true,
      navigation: [],
      openStory: vi.fn(),
    });
    const matches = () =>
      root.descendants(
        (n) => n.tag === "li" && n.textContent.includes("验证移动排期"),
      );
    expect(matches()).toHaveLength(1);
    shows(matches()[0]!, "可开测", "今日到期", "核对提测范围");
    expect(
      root.descendants(
        (n) => n.tag === "button" && n.textContent === "跟进项0",
      ),
    ).toHaveLength(1);
    expect(root.textContent).not.toContain("按服务端");
    find(root, "button", "测试与验收 (1)").click();
    expect(matches()).toHaveLength(1);
    find(root, "button", "展开其余 2 条需求").click();
    shows(root, "跟进项8");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("聚合全部有效职责，按优先级排序、明确任务-需求关系并去重工作入口", async () => {
    const root = new ElementStub("div");
    const overdueTask = {
      ...task,
      id: 10,
      name: "修复紧急权限越权",
      deadline: "2026-11-24",
      timeState: "overdue",
      overdueDays: 2,
      stage: "dev",
      stageLevel: "confirmed",
      execution: { id: 3, name: "11月迭代" },
      story: { id: 37, title: "<b>权限筛选</b>" },
    };
    const newTaskSameIdAsStory = {
      ...task,
      id: 53,
      name: "新分配同号任务",
      deadline: "2026-11-27",
      timeState: "due_soon",
      story: undefined,
    };
    const ctx = {
      displayName: "演示用户",
      navigation: [
        {
          tool: "get_my_work",
          label: "我的工作",
          kind: "read",
          roleId: "FB",
          roleLabel: "业务反馈者",
          shared: true,
        },
        {
          tool: "get_my_work",
          label: "我的工作",
          kind: "read",
          roleId: "RD",
          roleLabel: "研发人员",
          shared: true,
        },
        {
          tool: "query_stories",
          label: "需求查询",
          kind: "read",
          roleId: "FB",
          roleLabel: "业务反馈者",
          shared: true,
        },
        {
          tool: "query_stories",
          label: "需求查询",
          kind: "read",
          roleId: "RD",
          roleLabel: "研发人员",
          shared: true,
        },
        {
          tool: "get_plan_progress",
          label: "计划与交付",
          kind: "read",
          roleId: "PM",
          roleLabel: "产品管理",
          shared: false,
        },
      ],
      call: vi.fn(async () =>
        data({
          new: [
            newTaskSameIdAsStory,
            { ...story, id: 53, title: "新提出需求" },
          ],
          action: {
            overdue: [overdueTask],
            dueToday: [task],
            dueSoon: [],
            unscheduled: [],
            toReceive: [],
            toReview: [{ ...story, id: 54, title: "待评审需求" }],
          },
          waiting_ready: [],
          maintained: [story],
          raised: [{ ...story, id: 55, title: "我提出的需求" }],
          can_start: {
            tests: [{ ...task, id: 77, name: "可开测任务" }],
            upcomingTests: [],
            acceptDeliver: [],
          },
          parentRisks: [
            {
              task: {
                id: 61,
                name: "后端父任务阻塞",
                url: "https://zentao.example/task/61",
                story: { id: 37, title: "<b>权限筛选</b>" },
                isParent: true,
              },
              allChildrenFinished: false,
              reason: "子任务逾期",
            },
          ],
        }),
      ),
      openRoleTool: vi.fn(),
      openStory: vi.fn(),
      openDeadlineAdjust: vi.fn(),
    };
    await renderPersonalHome(root, ctx);
    expect(root.children[0]?.attributes.get("data-home-ready")).toBe("true");
    expect(root.children[0]?.attributes.get("data-home-complete")).toBe("true");

    shows(
      root,
      "个人待办",
      "已逾期 2 天",
      "修复紧急权限越权",
      "新分配同号任务",
      "新提出需求",
      "待评审需求",
      "我提出的需求",
      "后端父任务阻塞",
      "子任务逾期",
      "可开测任务",
      "调整截止日期",
      "所属需求",
      "#37 <b>权限筛选</b>",
      "未关联需求",
      // #10、#11 和只在可开测清单出现的 #77 均属于 #37。
      "关联我的 3 项任务",
    );

    // 不应暴露技术标识符或重复能力标题
    expect(root.textContent).not.toContain("get_my_work");
    expect(root.textContent).not.toContain("query_stories");
    expect(root.textContent).not.toContain("需求查询（业务反馈者）");
    expect(root.textContent).not.toContain("需求查询（研发人员）");
    expect(
      root.descendants(
        (node) => node.tag === "strong" && node.textContent === "需求查询",
      ),
    ).toHaveLength(1);

    // 验证逾期排在今日到期与新分配任务之前
    const rows = root.descendants((node) =>
      node.className.includes("ph-task-row"),
    );
    expect(rows[0]?.textContent).toContain("修复紧急权限越权");
    expect(rows[1]?.textContent).toContain("校验部门筛选");
    expect(rows[2]?.textContent).toContain("可开测任务");
    expect(rows[3]?.textContent).toContain("新分配同号任务");

    // 切换按所属需求分组
    find(root, "button", "按所属需求").click();
    shows(root, "未关联需求的任务", "查看需求");

    // 点击关联需求打开详情
    find(root, "button", "#37 <b>权限筛选</b>").click();
    expect(ctx.openStory).toHaveBeenCalledWith(37);

    // 多职责共享入口按钮按各自角色独立调用
    const rdQueryBtn = root.descendants(
      (node) =>
        node.tag === "button" &&
        node.attributes.get("aria-label") === "需求查询（研发人员）",
    )[0];
    rdQueryBtn?.click();
    expect(ctx.openRoleTool).toHaveBeenCalledWith("RD", "query_stories");

    find(root, "button", "计划与交付").click();
    expect(ctx.openRoleTool).toHaveBeenCalledWith("PM", "get_plan_progress");

    // 改期入口
    const row53 = root.descendants(
      (node) =>
        node.tag === "li" && node.textContent.includes("新分配同号任务"),
    )[0];
    const adjust = row53?.descendants(
      (node) => node.tag === "button" && node.textContent === "调整截止日期",
    )[0];
    adjust?.click();
    expect(ctx.openDeadlineAdjust).toHaveBeenCalledWith(53);
  });

  it("CR-018 交接、个人任务和跟进区分已建与已开始，缺证据不冒认", async () => {
    const root = new ElementStub("div");
    const call = vi.fn(async () =>
      data(
        {
          action: {
            toReceive: [{ ...story, id: 60 }],
            dueToday: [{ ...task, status: "wait", stage: "dev" }],
          },
          maintained: [
            { ...story, progress: { value: "测试中" }, nextStage: "test" },
          ],
          raised: [{ ...story, id: 39, progress: { value: "无法判断" } }],
        },
        {
          inferences: [
            {
              field: "story:37:followUp",
              level: "recorded",
              basis: "测试任务已建，待开测",
            },
            {
              field: "story:99:followUp",
              level: "recorded",
              basis: "其他需求证据",
            },
          ],
        },
      ),
    );
    await renderPersonalHome(root, {
      call,
      current: () => true,
      navigation: [],
    });
    shows(
      root,
      "拆解即接收",
      "核对前置条件",
      "测试任务已建，待开测",
      "下一步：功能测试",
      "核对需求详情",
    );
    expect(root.textContent).not.toContain("其他需求证据");
    expect(root.textContent).not.toContain("下一步：test");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("两屏渐进加载：首屏就绪即可交互，第二屏未完不闪 0", async () => {
    const root = new ElementStub("div");
    let resolveStage2!: (value: unknown) => void;
    const stage2Promise = new Promise((resolve) => {
      resolveStage2 = resolve;
    });
    const ctx = {
      displayName: "渐进用户",
      navigation: [],
      call: vi.fn((_tool, input: { groups: string[] }) => {
        if (input.groups.includes("maintained")) return stage2Promise;
        return Promise.resolve(
          data({
            new: [],
            action: {
              overdue: [],
              dueToday: [{ ...task, story: { id: story.id, title: "" } }],
              dueSoon: [],
              unscheduled: [],
              toReceive: [],
              toReview: [],
            },
            waiting_ready: [],
            maintained: [],
            raised: [],
            can_start: { tests: [], upcomingTests: [], acceptDeliver: [] },
            parentRisks: [],
          }),
        );
      }),
    };

    const pending = renderPersonalHome(root, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(root.children[0]?.attributes.get("data-home-ready")).toBe("true");
    expect(
      root.children[0]?.attributes.get("data-home-complete"),
    ).toBeUndefined();
    shows(root, "校验部门筛选", "正在读取需求…", "正在补充未就绪需求…");

    resolveStage2(
      data({
        new: [],
        action: {
          overdue: [],
          dueToday: [],
          dueSoon: [],
          unscheduled: [],
          toReceive: [],
          toReview: [],
        },
        waiting_ready: [],
        maintained: [story],
        raised: [],
        can_start: { tests: [], upcomingTests: [], acceptDeliver: [] },
        parentRisks: [],
      }),
    );
    await pending;
    expect(root.children[0]?.attributes.get("data-home-complete")).toBe("true");
    shows(root, "<b>权限筛选</b>");
    const taskRow = root.descendants((node) =>
      node.className.includes("ph-task-row"),
    )[0];
    expect(taskRow?.textContent).toContain("#37 <b>权限筛选</b>");
    find(root, "button", "按所属需求").click();
    expect(
      root.descendants((node) => node.className === "ph-story-group-head")[0]
        ?.textContent,
    ).toContain("<b>权限筛选</b>");
    expect(root.textContent).not.toContain("正在读取需求…");
  });

  it("部分数据展示缺口并支持阶段 2 独立重试而不丢失首屏任务", async () => {
    const root = new ElementStub("div");
    let failSecond = true;
    const ctx = {
      displayName: "部分数据用户",
      navigation: [],
      call: vi.fn(async (_tool, input: { groups: string[] }) => {
        if (input.groups.includes("maintained")) {
          if (failSecond) throw new Error("需求读取超时");
          return data(
            {
              new: [],
              action: {
                overdue: [],
                dueToday: [],
                dueSoon: [],
                unscheduled: [],
                toReceive: [],
                toReview: [],
              },
              waiting_ready: [],
              maintained: [story],
              raised: [],
              can_start: { tests: [], upcomingTests: [], acceptDeliver: [] },
              parentRisks: [],
            },
            { completeness: "partial", gaps: [{ source: "testing" }] },
          );
        }
        return data(
          {
            new: [],
            action: {
              overdue: [],
              dueToday: [task],
              dueSoon: [],
              unscheduled: [],
              toReceive: [],
              toReview: [],
            },
            waiting_ready: [],
            maintained: [],
            raised: [],
            can_start: { tests: [], upcomingTests: [], acceptDeliver: [] },
            parentRisks: [],
          },
          {
            completeness: "partial",
            gaps: [
              { source: "tasks:9", reason: "部分迭代接口限流，未完整读取" },
            ],
          },
        );
      }),
    };

    await renderPersonalHome(root, ctx);
    shows(
      root,
      "校验部门筛选",
      "部分数据未能完整读取",
      "部分迭代接口限流，未完整读取",
      "需求读取超时",
      "重试需求",
      "已读取范围内暂无父任务风险。",
    );
    expect(root.textContent).toContain("≥1");

    failSecond = false;
    find(root, "button", "重试需求").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.call).toHaveBeenCalledTimes(3);
    shows(
      root,
      "<b>权限筛选</b>",
      "已读取范围内暂无待接收或待评审事项。",
      "已读取范围内暂无可开测、即将开测或待验收交付的事项。",
    );
  });
});

describe("WEB-03 原型角色工作台", () => {
  it("设计主管全封装档的两个面板和底部 R04 提醒使用真实工作范围", async () => {
    const teammate = { account: "teammate", realname: "同组设计" };
    const personal = { ...story, maintainer: person, riskCodes: ["R04"] };
    const managed = {
      ...story,
      id: 52,
      title: "同组维护的需求",
      maintainer: teammate,
    };
    const outside = { ...story, id: 53, title: "其他团队需求" };
    const { root, ctx } = page(
      "DM",
      "设计主管",
      [
        "get_my_work",
        "query_stories",
        "scan_workflow_risks",
        "get_story_progress",
      ],
      {},
      {
        displayName: "登录姓名",
        designMaintainers: [
          { ...person, lead: true },
          { ...teammate, lead: false },
        ],
      },
    );
    ctx.call.mockImplementation(async (tool, input) => {
      if (tool === "get_my_work") return data({ maintained: [personal] });
      if (tool === "scan_workflow_risks") return data({ hits: [] });
      if (
        tool === "query_stories" &&
        (input as { type?: string }).type === "story"
      )
        return data({ items: [personal, managed, outside] });
      return data({ items: [] });
    });
    await renderWorkbench(root, ctx);
    shows(
      root,
      "登录姓名（设计主管）",
      "工作台视图",
      "现在需要您处理的事项",
      "团队与我维护的需求（按维护人筛选）",
      "全部设计团队",
      "本人（设计主管）",
      managed.title,
      "规范提示",
      "R04",
    );
    find(root, "button", "查看 R04").click();
    expect(ctx.openStory).toHaveBeenCalledWith(personal.id, "full");
    expect(
      root.descendants((node) => node.className.includes("vp-grid-2")),
    ).toHaveLength(1);
    expect(root.textContent).not.toContain(outside.title);
    find(root, "button", "同组设计").click();
    expect(root.textContent).not.toContain(personal.title);
    find(root, "button", "转发进度卡").click();
    expect(ctx.openStory).toHaveBeenCalledWith(managed.id, "card");
    find(root, "button", "融合视图").click();
    expect(ctx.setMode).toHaveBeenCalledWith("hybrid");
    expect(ctx.call).toHaveBeenCalledWith("scan_workflow_risks", {
      scope: { mine: true },
      rules: ["R04"],
    });
  });

  it("融合增强档用真实字段筛选待处理事项和团队维护列表", async () => {
    const requirement = { ...story, id: 54, title: "组织权限调整" };
    const personal = { ...story, maintainer: person };
    const { root, ctx } = page(
      "DM",
      "设计主管",
      ["get_my_work", "query_stories"],
      {
        get_my_work: data({ maintained: [personal] }),
        query_stories: data({ items: [requirement] }),
      },
      { mode: "hybrid" },
    );
    await renderWorkbench(root, ctx);
    const keywords = root.descendants(
      (node) => node.tag === "input" && node.className.includes("hybrid-input"),
    );
    expect(keywords).toHaveLength(2);
    shows(root, "全部事项类型", "全部产品", "全部模块", "全部版本");
    keywords[0]?.edit("没有匹配项");
    expect(root.textContent).not.toContain(requirement.title);
    keywords[1]?.edit("#37");
    shows(root, personal.title);
    expect(root.textContent).toContain("当前筛选条件下暂无待处理事项。");
  });

  it("禅道原生档用两张真实台账保留设计需求进度及来源关联", async () => {
    const requirement = { ...story, id: 54, title: "待关联的用户诉求" };
    const { root, ctx } = page(
      "DM",
      "设计主管",
      ["get_my_work", "query_stories", "create_story", "get_story_progress"],
      {},
      { mode: "zentao" },
    );
    ctx.call.mockImplementation(async (tool, input) => {
      if (tool === "get_my_work") return data({ maintained: [story] });
      return data({
        items: [
          (input as { type?: string }).type === "requirement"
            ? requirement
            : story,
        ],
      });
    });
    await renderWorkbench(root, ctx);
    shows(
      root,
      "经典表格",
      "研发需求列表",
      "用户需求池",
      "阶段进展",
      story.title,
    );
    expect(
      root.descendants((node) => node.className.includes("kpi-grid-3")),
    ).toHaveLength(0);
    const requirementsTab = root.descendants(
      (node) =>
        node.tag === "button" && node.textContent.startsWith("用户需求池"),
    )[0];
    requirementsTab?.click();
    shows(root, "来源反馈", requirement.title);
    find(root, "button", "一键生成研发需求").click();
    expect(ctx.navigate).toHaveBeenCalledWith(
      "intake",
      expect.objectContaining({ requirementId: requirement.id }),
    );
  });

  it("CR-018 反馈者看得懂下一步，已移交不点亮研发测试", async () => {
    const { root, ctx } = page(
      "FB",
      "业务反馈者",
      ["get_my_work", "get_story_progress"],
      {
        get_my_work: data({
          raised: [
            {
              ...story,
              nextStage: "dev",
              progress: { value: "已移交", level: "inferred" },
            },
          ],
        }),
      },
      { readOnly: true },
    );
    await renderWorkbench(root, ctx);
    shows(root, "已移交", "核对接收", "下一步：功能研发");
    expect(root.textContent).not.toContain("下一步：dev");
    expect(root.textContent).not.toContain("研发测试中");
  });

  it("业务反馈显示本人诉求的四步进度，带着原话进入预览流程", async () => {
    const { root, ctx } = page(
      "FB",
      "业务反馈者",
      ["get_my_work", "create_story", "get_story_progress"],
      { get_my_work: data({ raised: [story] }) },
    );
    await renderWorkbench(root, ctx);
    shows(
      root,
      "业务反馈者工作台",
      "一句话提出新诉求",
      "我反馈的需求进展",
      "已受理",
      "设计方案",
      "研发测试中",
      "验收上线",
      story.title,
      "推测",
    );
    expect(root.descendants((entry) => entry.tag === "b")).toHaveLength(0);
    find(root, "button", "查看进度卡片").click();
    expect(ctx.openStory).toHaveBeenCalledWith(story.id, "card");
    find(root, "input").value = "角色列表加部门筛选";
    find(root, "form").submit();
    expect(ctx.navigate).toHaveBeenCalledWith("intake", {
      title: "角色列表加部门筛选",
      spec: { background: "角色列表加部门筛选" },
    });
    expect(ctx.call).toHaveBeenCalledExactlyOnceWith("get_my_work", {
      groups: ["raised"],
      markSeen: false,
    });
  });

  it.each([
    ["DM", "设计主管"],
    ["DS", "设计人员"],
  ])("%s 显示设计移交、收尾、未关联来源和维护列表", async (id, label) => {
    const requirement = { ...story, id: 54, title: "关联这个来源" };
    const handoff = {
      ...story,
      category: "design",
      progress: { value: "待移交" },
    };
    const close = {
      ...story,
      id: 38,
      title: "可关闭的事项",
      progress: { value: "可关闭" },
    };
    const { root, ctx } = page(
      id,
      label,
      [
        "get_my_work",
        "query_stories",
        "handoff_story",
        "create_story",
        "get_story_progress",
      ],
      {
        query_stories: data({
          items: [requirement],
          countsByProgress: { 用户诉求: 1 },
        }),
        get_my_work: data({ maintained: [handoff, close], action: {} }),
      },
    );
    await renderWorkbench(root, ctx);
    if (id === "DS") {
      shows(
        root,
        `${label}工作台`,
        "我的研发需求",
        "次级入口 · 指派给我的待关联用户需求",
        "一键生成研发需求",
      );
      find(root, "button", "一键生成研发需求").click();
      expect(ctx.navigate).toHaveBeenCalledWith("intake", {
        requirementId: requirement.id,
        title: requirement.title,
        category: "feature",
        product: "9",
        module: "12",
        feedbackBy: story.feedbackBy,
      });
      return;
    }
    shows(
      root,
      `${label}工作台`,
      "待关联用户需求",
      "设计完成待移交",
      "待验收与可关闭",
      "现在需要您处理的事项",
      "团队与我维护的需求（按维护人筛选）",
    );
    expect(metric(root, "设计完成待移交")).toBe("1");
    find(root, "button", "一键生成研发需求").click();
    expect(ctx.navigate).toHaveBeenCalledWith("intake", {
      requirementId: requirement.id,
      title: requirement.title,
      category: "feature",
      product: "9",
      module: "12",
      feedbackBy: story.feedbackBy,
    });
    find(root, "button", "一键移交研发").click();
    expect(ctx.openTool).toHaveBeenCalledWith("handoff_story", {
      storyId: story.id,
      mode: "from_design",
    });
    expect(find(root, "a", "在禅道关闭收尾").attributes.get("href")).toBe(
      story.url,
    );
    expect(ctx.openTool).not.toHaveBeenCalledWith(
      "close_stories",
      expect.anything(),
    );
  });

  it("研发主管区分未就绪和待接收，并进入对应的指派和拆解表单", async () => {
    const waiting = {
      ...story,
      id: 99,
      title: "需要完善的草稿",
      status: "draft",
      waitingFor: story.maintainer,
    };
    const { root, ctx } = page(
      "RM",
      "研发主管",
      [
        "get_my_work",
        "get_team_work",
        "get_monthly_dev_queue",
        "assign_story",
        "decompose_stories",
        "get_story_progress",
      ],
      {
        get_my_work: data({
          new: [story],
          waiting_ready: [waiting],
          action: { toReceive: [story, story] },
        }),
        get_team_work: data(
          { totals: { overdue: 4 } },
          { scope: { filters: { teams: ["fe"] } } },
        ),
        get_monthly_dev_queue: data(
          { counts: { inDev: 2 } },
          { scope: { filters: { teamIds: ["fe"] } } },
        ),
      },
    );
    await renderWorkbench(root, ctx);
    expect(metric(root, "待接收并拆解")).toBe("1");
    expect(metric(root, "组内在研需求")).toBe("2");
    expect(metric(root, "团队逾期任务（仅叶子）")).toBe("4");
    shows(
      root,
      "未就绪草稿已自动隔离",
      waiting.title,
      "新到的待接收需求（拆解即接收）",
    );
    find(root, "button", "退回状态维护人").click();
    expect(ctx.openTool).toHaveBeenCalledWith("assign_story", {
      storyIds: [waiting.id],
      to: story.maintainer.account,
    });
    find(root, "button", "一键建齐阶段任务").click();
    expect(ctx.openTool).toHaveBeenCalledWith("decompose_stories", {
      storyIds: [story.id],
      template: "feature",
    });
    find(root, "button", "去批量拆解 →").click();
    expect(ctx.navigate).toHaveBeenCalledWith("schedule", { tab: "queue" });
  });

  it("研发人员区分今日到期与逾期，跳转范围和补录，隐藏未授权写入", async () => {
    const { root, ctx } = page(
      "RD",
      "研发人员",
      ["get_my_work", "create_story", "get_story_progress"],
      {
        get_my_work: data({
          action: {
            overdue: [{ ...task, id: 13, isParent: true }],
            dueToday: [task],
            unscheduled: [],
          },
          new: [
            task,
            story,
            {
              ...task,
              id: 21,
              name: "新分配的正常任务",
              timeState: "on_track",
              url: "javascript:void(0)",
            },
            { ...story, id: 21 },
          ],
        }),
      },
    );
    await renderWorkbench(root, ctx);
    expect(metric(root, "当前逾期")).toBe("0");
    expect(metric(root, "今日到期")).toBe("1");
    expect(metric(root, "临近截止 / 未排期")).toBe("0");
    expect(root.textContent.split(task.name)).toHaveLength(2);
    find(root, "button", "看范围与章节").click();
    expect(ctx.openStory).toHaveBeenCalledWith(story.id, "dev");
    find(root, "button", "急事补录草稿").click();
    expect(ctx.navigate).toHaveBeenCalledWith("intake", { mode: "backfilled" });
    expect(find(root, "a", "在禅道查看或拆子任务").attributes.get("href")).toBe(
      task.url,
    );
    shows(root, "新分配的正常任务");
    expect(root.descendants((entry) => entry.tag === "a")).toHaveLength(1);
    expect(ctx.openTool).not.toHaveBeenCalled();
  });

  it("测试人员只依真实就绪分组展示两个任务栏，并选择实际发布版本", async () => {
    const { root, ctx } = page(
      "QA",
      "测试人员",
      [
        "get_my_work",
        "scan_workflow_risks",
        "get_story_progress",
        "get_plan_progress",
      ],
      {
        get_my_work: data({
          can_start: {
            tests: [task],
            upcomingTests: [{ ...task, id: 12, name: "下一项测试" }],
          },
        }),
      },
    );
    await renderWorkbench(root, ctx);
    shows(
      root,
      "现在就能测（研发已完成）",
      "即将转测（可提前排期）",
      task.name,
      "下一项测试",
      "版本发布体检",
    );
    find(root, "button", "查看完整门禁与 Bug →").click();
    expect(ctx.navigate).toHaveBeenCalledWith("release-risks", { tab: "gate" });
    expect(ctx.call).not.toHaveBeenCalledWith(
      "get_plan_progress",
      expect.anything(),
    );
  });

  it.each(["meridian", "zentao"] as const)(
    "测试人员的 %s 首页用已配置产品版本回查门禁与活跃 Bug",
    async (mode) => {
      const release = { product: 9, version: "V2.4.1", date: "2026-11-30" };
      const bug = {
        id: 77,
        title: "正式发布阻断问题",
        severity: 1,
        url: "https://zentao.example/bug/77",
      };
      const { root, ctx } = page(
        "QA",
        "测试人员",
        ["get_my_work", "get_plan_progress"],
        {
          get_my_work: data({ can_start: { tests: [task] } }),
          get_plan_progress: data({
            view: "release",
            productId: release.product,
            version: release.version,
            releaseDate: release.date,
            gate: "blocked",
            testIncompleteStoryIds: [story.id],
            openSeriousBugs: [bug],
            openBugs: [bug],
          }),
        },
        { mode, releaseCalendar: [release] },
      );
      await renderWorkbench(root, ctx);
      expect(ctx.call).toHaveBeenCalledWith("get_plan_progress", {
        view: "release",
        product: String(release.product),
        version: release.version,
      });
      if (mode === "zentao") {
        root
          .descendants(
            (node) =>
              node.tag === "button" &&
              node.textContent.startsWith("活跃 Bug 列表"),
          )[0]
          ?.click();
        shows(root, bug.title);
        expect(find(root, "a", bug.title).attributes.get("href")).toBe(bug.url);
      } else {
        shows(root, release.version, "发布阻断", "1 条");
      }
    },
  );

  it("产品管理使用计划真实月份与不同分母，选择版本后查询发布门禁", async () => {
    const storyDeliveryRate = { numerator: 1, denominator: 2, rate: 0.5 };
    const taskCompletionRate = { numerator: 3, denominator: 4, rate: 0.75 };
    const { root, ctx } = page(
      "PM",
      "产品管理",
      ["get_plan_progress", "scan_workflow_risks", "set_story_meta"],
      {
        get_plan_progress: data({
          view: "plan",
          storyDeliveryRate,
          taskCompletionRate,
          groups: [{ key: 12, storyDeliveryRate }],
        }),
      },
    );
    await renderWorkbench(root, ctx);
    shows(
      root,
      "11 月各模块 L3 计划完成度",
      "需求交付率 50%（1/2）",
      "叶子任务完成率 75%（3/4）",
      "模块 #12",
      "发布门禁",
    );
    find(root, "button", "查看发布门禁").click();
    expect(ctx.navigate).toHaveBeenCalledWith("release-risks", { tab: "gate" });
    expect(ctx.call).toHaveBeenCalledExactlyOnceWith("get_plan_progress", {
      view: "plan",
      month: "本月",
      groupBy: "module",
      includeMembers: true,
    });
  });

  it.each([
    ["DM", "设计主管"],
    ["RM", "研发主管"],
  ])("CR-018 %s 只读职责没有可写操作的承诺", async (id, label) => {
    const { root, ctx } = page(
      id,
      label,
      [
        "get_my_work",
        "query_stories",
        "get_team_work",
        "get_monthly_dev_queue",
      ],
      {
        get_my_work: data({
          action: { toReceive: [] },
          maintained: [],
          waiting_ready: [],
          new: [],
        }),
        query_stories: data({ items: [], total: 0, countsByProgress: {} }),
        get_team_work: data({ members: [], totals: { overdue: 0 } }),
        get_monthly_dev_queue: data({ buckets: { toReceive: [] }, counts: {} }),
      },
      { readOnly: true },
    );
    await renderWorkbench(root, ctx);
    expect(root.textContent).not.toMatch(/一键|建齐阶段任务|去批量拆解/);
  });

  it("CR-018 PM 从本月同一批叶子直接筛选、翻页、跟进，不自动查询版本或全产品需求", async () => {
    const members = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      product: 29,
      module: 2,
      title: "本月事项" + i,
      productName: "演示产品",
      moduleName: "示例模块",
      ...(i === 1 ? { phaseNote: "测试任务已建，待开测" } : {}),
      owner: i === 2 ? null : "dev",
      progress: "待测试",
      bucket: i === 10 ? "completed" : i === 11 ? "cancelled" : "inProgress",
      leafTasks: 2,
      doneTasks: 1,
      overdue: i === 1 ? 1 : 0,
      ...(i === 1 && {
        earliestOverdue: { owner: "qa-lead", deadline: "2026-11-03" },
      }),
      unassigned: i === 3 ? 1 : 0,
      untrusted: true,
      url: "https://example.invalid/story-view-" + (100 + i) + ".html",
    }));
    const responses = {
      get_plan_progress: data({ view: "plan", members, total: 12, groups: [] }),
    };
    const { root, ctx } = page(
      "PM",
      "产品管理",
      ["get_plan_progress", "get_story_progress", "query_stories"],
      responses,
      { releaseCalendar: [{ product: 29, version: "v7", date: "2026-11-30" }] },
    );
    await renderWorkbench(root, ctx);
    expect(ctx.call).toHaveBeenCalledOnce();
    shows(root, "待跟进 10", "有逾期 1", "待指派 2", "全部 12", "本月事项1");
    shows(
      root,
      "qa-lead",
      "11-03",
      "确认新的交付时间",
      "演示产品",
      "示例模块",
      "测试任务已建，待开测",
    );
    expect(root.textContent).not.toContain("本月事项11");
    find(root, "button", "下一页").click();
    shows(root, "本月事项9");
    find(root, "button", "有逾期 1").click();
    expect(root.textContent).not.toContain("本月事项2");
    find(root, "button", "本月事项1").click();
    expect(ctx.openStory).toHaveBeenCalledWith(101, "full");
    find(root, "button", "全部 12").click();
    const search = root.descendants(
      (n) =>
        n.tag === "input" &&
        n.attributes.get("aria-label") === "搜索计划内需求或处理人",
    )[0];
    search?.edit("#111");
    shows(root, "本月事项11");
    expect(root.textContent).not.toContain("本月事项9");
    expect(ctx.call).toHaveBeenCalledOnce();
    const native = page(
      "PM",
      "产品管理",
      ["get_plan_progress", "query_stories"],
      responses,
      {
        mode: "zentao",
        releaseCalendar: [{ product: 29, version: "v7", date: "2026-11-30" }],
      },
    );
    await renderWorkbench(native.root, native.ctx);
    expect(native.ctx.call).toHaveBeenCalledOnce();
    shows(native.root, "计划内需求");
  });

  it("CR-018 PM 不把读取缺口显示成全量交付", async () => {
    const { root, ctx } = page("PM", "产品管理", ["get_plan_progress"], {
      get_plan_progress: data(
        { view: "plan", members: [], groups: [], total: 0 },
        {
          completeness: "partial",
          gaps: [{ source: "plan", reason: "分页未读完整" }],
        },
      ),
    });
    await renderWorkbench(root, ctx);
    shows(root, "仅显示已核实范围", "分页未读完整");
    expect(root.textContent).not.toContain("全部交付");
  });

  it("项目管理去重快照基线，只数有原因的顺延并将真实风险链接到详情", async () => {
    const { root, ctx } = page(
      "PJ",
      "项目管理",
      ["scan_workflow_risks", "get_plan_progress", "get_story_progress"],
      {
        scan_workflow_risks: data({
          hits: [
            {
              rule: "R02",
              severity: "high",
              level: "inferred",
              object: { ...story, type: "story" },
              owner: person,
              reason: "缺测试任务",
            },
          ],
          summary: [{ rule: "R02", name: "研发完成测试未接续", count: 1 }],
        }),
        get_plan_progress: data({
          view: "commitment",
          snapshotAvailable: true,
          snapshots: [{ productId: 9, takenAt: 1793520000000 }],
          missingSnapshotProductIds: [],
          fulfilled: [37],
          pendingStoryIds: [38, 38],
          cancelledStoryIds: [],
          unknownStoryIds: [],
          carriedOver: [
            { id: 41, reason: "等待接口" },
            { id: 42, reason: null },
          ],
        }),
      },
    );
    await renderWorkbench(root, ctx);
    expect(metric(root, "高危阻断卡点")).toBe("1");
    expect(metric(root, "11 月承诺基线")).toBe("4 条");
    expect(metric(root, "已留痕顺延 / 挪月")).toBe("1 条");
    shows(
      root,
      "最值得现在推动的 5 个卡点",
      "研发完成测试未接续",
      "缺测试任务",
      "推测",
    );
    find(root, "button", "查看详情").click();
    expect(ctx.openStory).toHaveBeenCalledWith(story.id, "full");
  });

  it("来源失败或数据不全时保留缺口，避免把缺失计成零", async () => {
    const { root, ctx } = page(
      "PJ",
      "项目管理",
      ["scan_workflow_risks", "get_plan_progress"],
      {
        scan_workflow_risks: data(
          { hits: [], summary: [] },
          {
            completeness: "partial",
            gaps: [{ source: "迭代 3", reason: "任务读取超时" }],
          },
        ),
        get_plan_progress: Object.assign(new Error("读取快照失败"), {
          status: 503,
        }),
      },
    );
    await renderWorkbench(root, ctx);
    expect(metric(root, "高危阻断卡点")).toBe("—");
    expect(metric(root, "本月承诺基线")).toBe("—");
    shows(root, "数据不完整", "任务读取超时", "读取快照失败");
  });

  it("职责切换后忽略旧工作台返回的结果", async () => {
    const { root, ctx } = page("FB", "业务反馈者", ["get_my_work"], {});
    let finish: (value: unknown) => void = () => {};
    ctx.call.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const loading = renderWorkbench(root, ctx);
    ctx.current.mockReturnValue(false);
    root.replaceChildren();
    finish(data({ raised: [story] }));
    await loading;
    expect(root.textContent).toBe("");
  });

  it("CR-013 DS 工作台支持变更中筛选、260ms 搜索防抖、筛选持久化、报错重试与只读收口", async () => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });

    const changingStory = {
      ...story,
      id: 88,
      title: "变更中的设计规范",
      status: "changing",
    };
    const { root, ctx } = page(
      "DS",
      "设计人员",
      ["get_my_work", "query_stories", "create_story", "get_story_progress"],
      {},
    );
    ctx.call.mockImplementation(async (_tool, input) => {
      const payload = input as {
        type?: string;
        status?: string[];
        keyword?: string;
      };
      if (payload.type === "requirement") {
        return data({ items: [story], countsByProgress: { 用户诉求: 1 } });
      }
      if (payload.keyword === "不存在") {
        return data({ items: [], total: 0 });
      }
      return data({ items: [changingStory], total: 1 });
    });

    await renderWorkbench(root, ctx);
    await vi.waitFor(() => shows(root, "变更中的设计规范"));
    expect(ctx.call).toHaveBeenCalledWith(
      "query_stories",
      expect.objectContaining({
        type: "story",
        role: "created",
        status: ["unclosed"],
      }),
    );

    // 点击标题按钮直接打开详情抽屉
    find(root, "button", "变更中的设计规范").click();
    expect(ctx.openStory).toHaveBeenCalledWith(88, "full");

    // 切换为“变更中”并验证持久化
    find(root, "button", "变更中").click();
    await vi.waitFor(() =>
      expect(ctx.call).toHaveBeenCalledWith(
        "query_stories",
        expect.objectContaining({ type: "story", status: ["changing"] }),
      ),
    );

    // 搜索防抖：连续输入只合并发送 1 次；Enter 立即触发；清空显示重置
    const callsBeforeSearch = ctx.call.mock.calls.length;
    const searchInput = find(root, "input");
    searchInput.edit("变");
    searchInput.edit("不存在");
    expect(ctx.call.mock.calls.length).toBe(callsBeforeSearch);
    await vi.advanceTimersByTimeAsync(260);
    expect(ctx.call).toHaveBeenCalledTimes(callsBeforeSearch + 1);
    expect(ctx.call).toHaveBeenLastCalledWith(
      "query_stories",
      expect.objectContaining({ keyword: "不存在", status: ["changing"] }),
    );
    shows(root, "重置筛选");
    find(root, "button", "重置筛选").click();
    await vi.waitFor(() =>
      expect(ctx.call).toHaveBeenLastCalledWith(
        "query_stories",
        expect.objectContaining({ role: "created", status: ["unclosed"] }),
      ),
    );

    // 重新挂载时应从 sessionStorage 恢复刚选筛选状态
    find(root, "button", "变更中").click();
    searchInput.edit("规范");
    searchInput.keydown("Enter");
    await vi.waitFor(() =>
      expect(ctx.call).toHaveBeenLastCalledWith(
        "query_stories",
        expect.objectContaining({ status: ["changing"], keyword: "规范" }),
      ),
    );
    const { root: restored, ctx: restoredCtx } = page(
      "DS",
      "设计人员",
      ["get_my_work", "query_stories", "create_story", "get_story_progress"],
      {
        query_stories: data({ items: [changingStory], total: 1 }),
      },
      { readOnly: true },
    );
    await renderWorkbench(restored, restoredCtx);
    expect(restoredCtx.call).toHaveBeenCalledWith(
      "query_stories",
      expect.objectContaining({ status: ["changing"], keyword: "规范" }),
    );
    // 只读模式下隐藏页头「提需求」与次级入口「一键生成研发需求」
    expect(
      restored.descendants(
        (node) =>
          node.tag === "button" &&
          (node.textContent === "提需求" ||
            node.textContent === "一键生成研发需求"),
      ),
    ).toHaveLength(0);

    // 报错提供“重试”按钮
    const failing = page(
      "DS",
      "设计人员",
      ["get_my_work", "query_stories", "get_story_progress"],
      {},
    );
    let fail = true;
    failing.ctx.call.mockImplementation(async (_tool, input) => {
      if ((input as { type?: string }).type === "requirement") {
        return data({ items: [], countsByProgress: {} });
      }
      if (fail) throw new Error("网络异常");
      return data({ items: [changingStory], total: 1 });
    });
    await renderWorkbench(failing.root, failing.ctx);
    await vi.waitFor(() => shows(failing.root, "网络异常", "重试"));
    fail = false;
    find(failing.root, "button", "重试").click();
    await vi.waitFor(() => shows(failing.root, "变更中的设计规范"));
  });
});
