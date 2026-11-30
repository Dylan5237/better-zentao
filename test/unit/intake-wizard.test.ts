import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allTools } from "../../src/contracts/tools/index.ts";
// @ts-expect-error Native browser ESM module.
import { renderWrite } from "../../web/write-views.js";
// @ts-expect-error Native browser ESM module.
import { createInContextCopilotController } from "../../web/ai-copilot.js";
import {
  estimateStoryCategory,
  isMonthPlanQuery,
  // @ts-expect-error Native browser ESM module.
} from "../../web/intake-wizard.js";

type Call = (tool: string, input: Record<string, unknown>) => Promise<unknown>;
type Listener = (event: { preventDefault: () => void }) => void | Promise<void>;

class ElementStub {
  readonly children: ElementStub[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/u).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(" ");
    },
    remove: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/u).filter(Boolean));
      for (const n of names) set.delete(n);
      this.className = [...set].join(" ");
    },
    toggle: (name: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/u).filter(Boolean));
      const next = force ?? !set.has(name);
      if (next) set.add(name);
      else set.delete(name);
      this.className = [...set].join(" ");
    },
    contains: (name: string) =>
      this.className.split(/\s+/u).filter(Boolean).includes(name),
  };
  readonly ownerDocument = {
    createElement: (tag: string) => new ElementStub(tag),
  };
  private readonly events = new Map<string, Listener[]>();
  private content = "";
  parent: ElementStub | undefined;
  value = "";
  name = "";
  type = "";
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  focused = false;
  className = "";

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

  append(...children: (ElementStub | string)[]): void {
    for (const child of children) {
      if (typeof child === "string") {
        this.content += child;
        continue;
      }
      child.parent = this;
      this.children.push(child);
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

  focus(): void {
    this.focused = true;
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

  async emit(type: string, target: ElementStub = this): Promise<void> {
    let stopped = false;
    const event = {
      target,
      preventDefault: () => {},
      stopPropagation: () => {
        stopped = true;
      },
    };
    for (const listener of this.events.get(type) ?? []) {
      await listener(event);
    }
    if (!stopped) await this.parent?.emit(type, target);
  }

  querySelector(selector: string): ElementStub | null {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.findAll((el) => el.classList.contains(cls))[0] ?? null;
    }
    return this.findAll((el) => el.tagName === selector)[0] ?? null;
  }

  find(predicate: (element: ElementStub) => boolean): ElementStub {
    const found = this.findAll(predicate)[0];
    if (!found) throw new Error("测试找不到对应的向导控件。");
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

const catalog = {
  products: [
    {
      id: 29,
      name: "协同平台",
      modules: [
        { id: 3, path: "报表中心", designLead: "alice", devLead: "bob" },
      ],
    },
    {
      id: 30,
      name: "运行态引擎",
      modules: [
        { id: 8, path: "调度服务", designLead: "alice", devLead: "bob" },
      ],
    },
  ],
};

const candidateData = {
  product: {
    items: [
      { kind: "product", id: 29, name: "协同平台", state: "runtime" },
      { kind: "product", id: 30, name: "运行态引擎", state: "design" },
    ],
  },
  module: {
    items: [
      {
        kind: "module",
        id: 3,
        productId: 29,
        path: "报表中心",
        designLead: "alice",
        devLead: "bob",
      },
      {
        kind: "module",
        id: 8,
        productId: 30,
        path: "调度服务",
        designLead: "carol",
        devLead: "dave",
      },
    ],
  },
  plan: {
    items: [
      {
        kind: "plan",
        id: 129,
        title: "【alice】报表中心-2026年12月",
        begin: "2026-12-01",
        end: "2026-12-31",
        level: "L3",
        status: "wait",
        current: true,
      },
      {
        kind: "plan",
        id: 130,
        title: "【carol】调度服务-2026年12月",
        begin: "2026-12-01",
        end: "2026-12-31",
        level: "L3",
        status: "wait",
        current: true,
      },
    ],
  },
  person: {
    items: [
      {
        kind: "person",
        account: "wang.a",
        realname: "王敏",
        dept: 12,
        role: "dev",
        ambiguous: true,
        matchedBy: "realname",
      },
      {
        kind: "person",
        account: "wang.b",
        realname: "王敏",
        dept: 13,
        role: "po",
        ambiguous: true,
        matchedBy: "realname",
      },
    ],
  },
  requirement: {
    items: [
      {
        kind: "requirement",
        id: 41,
        title: "审批清单按部门导出",
        productId: 29,
        status: "active",
      },
    ],
  },
  story: {
    items: [
      {
        kind: "story",
        id: 77,
        title: "设计态审批清单",
        productId: 29,
        status: "active",
      },
    ],
  },
  version: {
    versionMode: "label",
    items: [
      { kind: "version", value: "V7.1.0", source: "story" },
      { kind: "version", value: "V7.0.3", source: "releaseCalendar" },
    ],
  },
};

function catalogLoader(
  overrides: Partial<Record<string, unknown>> = {},
  failures: Record<string, number> = {},
) {
  return vi.fn(async (input: { kind: string; product?: string }) => {
    const fail = failures[input.kind] ?? 0;
    if (fail > 0) {
      failures[input.kind] = fail - 1;
      throw Object.assign(new Error("候选目录暂不可用"), {
        code: "ZENTAO_UNAVAILABLE",
      });
    }
    const override = overrides[input.kind];
    if (override !== undefined) return override;
    if (input.kind === "resolve") return resolveFixture();
    const items =
      input.kind === "module" && input.product
        ? candidateData.module.items.filter(
            (item) => String(item.productId) === input.product,
          )
        : (candidateData[input.kind as keyof typeof candidateData]?.items ??
          []);
    return {
      ok: true,
      kind: input.kind,
      items,
      completeness: "complete",
      gaps: [],
      ...(input.kind === "version" ? { versionMode: "label" } : {}),
    };
  });
}

const resolveFixture = (mode = "standard") => ({
  ok: true,
  kind: "resolve",
  completeness: "complete",
  gaps: [],
  resolve: {
    product: { id: 29, name: "协同平台", state: "runtime" },
    module: { id: 3, path: "报表中心", designLead: "alice", devLead: "bob" },
    plan:
      mode === "missing" ? undefined : { id: 129, title: "报表中心月度计划" },
    planState: mode === "missing" ? "missing" : "resolved",
    maintainer: "alice",
    receiver: "bob",
    assignTo: "alice",
    maintainerSource: "self",
  },
});

const preparedPlan = (opId = "op-wiz-1") => ({
  ok: true,
  opId,
  kind: "create_story",
  level: "W2",
  expiresAt: "2026-11-30T08:15:00Z",
  requiresPreviewAck: true,
  intakes: [{ intakeId: "INT-1", message: "已受理，编号 INT-1。" }],
  preview: {
    summary: "准备创建 1 条草稿需求。",
    affects: ["alice"],
    steps: [
      {
        seq: 1,
        action: "story.create.design",
        target: "产品 #29 的story",
        fields: {
          title: { value: "月度部门导出", origin: "user" },
          category: { value: "design", origin: "user" },
          status: { value: "draft", origin: "default" },
        },
      },
    ],
  },
  warnings: [],
});

const confirmedReceipt = (opId = "op-wiz-1") => ({
  ok: true,
  opId,
  status: "confirmed",
  steps: [
    {
      seq: 1,
      action: "story.create.design",
      state: "done",
      zentaoId: 201,
      url: "https://zentao.example/story-view-201.html",
    },
  ],
  created: [
    {
      type: "story",
      id: 201,
      url: "https://zentao.example/story-view-201.html",
    },
  ],
});

function mountWizard(
  call: Call,
  role = "DM",
  extraOptions: Record<string, unknown> = {},
) {
  const root = new ElementStub("main");
  const loadCandidates = ((extraOptions.loadCandidates as
    ReturnType<typeof vi.fn> | undefined) ?? catalogLoader()) as ReturnType<
    typeof catalogLoader
  >;
  const writer = renderWrite(
    root,
    "create_story",
    call,
    role,
    "alice",
    {},
    {
      intakePage: true,
      intakeCatalog: catalog,
      canQuery: true,
      canDecompose: role === "DM" || role === "DS",
      loadCandidates,
      ...extraOptions,
    },
  );
  return { root, writer, loadCandidates };
}

function control(root: ElementStub, name: string): ElementStub {
  return root.find((el) => el.name === name);
}

async function fill(root: ElementStub, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const ctrl = control(root, name);
    ctrl.value = value;
    await ctrl.emit("input");
    await ctrl.emit("change");
  }
}

async function selectCandidate(root: ElementStub, name: string, value: string) {
  const picker = control(root, `${name}.picker`);
  picker.value = value;
  await picker.emit("input");
  await picker.emit("change");
  await vi.advanceTimersByTimeAsync(0);
}

function stepBtn(root: ElementStub, step: number): ElementStub {
  return root.find((el) => el.dataset.wizardStep === String(step));
}

function modeBtn(root: ElementStub, mode: string): ElementStub {
  return root.find((el) => el.dataset.intakeMode === mode);
}

function categoryBtn(root: ElementStub, cat: string): ElementStub {
  return root.find((el) => el.dataset.categoryChoice === cat);
}

function buttonByText(root: ElementStub, text: string): ElementStub {
  return root.find(
    (el) => el.tagName === "button" && el.textContent.trim() === text,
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

describe("CR-009 §12 提需求四步向导", () => {
  it("已有预览时一次原生选择即可更改业务归属，旧模块随即失效", async () => {
    const call = vi.fn<Call>(async () => preparedPlan());
    const { root, writer } = mountWizard(call, "DM", { canQuery: false });
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await fill(root, {
      title: "部门筛选",
      "spec.scope": "筛选",
      verify: "数量一致",
    });
    writer.wizard.goToStep(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenLastCalledWith(
      "create_story",
      expect.objectContaining({ product: "29", module: "3" }),
    );
    for (const [product, module] of [
      ["30", "8"],
      ["29", "3"],
    ] as const) {
      await buttonByText(root, "上一步").emit("click");
      await buttonByText(root, "上一步").emit("click");
      await selectCandidate(root, "product", product);
      expect(control(root, "product").value).toBe(product);
      expect(control(root, "module").value).toBe(module);
      expect(root.findAll((e) => e.name === "previewAck")).toHaveLength(0);
      writer.wizard.goToStep(4);
      await vi.advanceTimersByTimeAsync(0);
      expect(call).toHaveBeenLastCalledWith(
        "create_story",
        expect.objectContaining({ product, module }),
      );
    }
  });

  it("重新进入已提交的业务时只显示回执，不提示补填空草稿", async () => {
    const record = {
      role: "FB",
      account: "alice",
      tool: "create_story",
      opId: "op-wiz-1",
    };
    storage.set(
      'bzt.portal.operation.["alice","FB","create_story"]',
      JSON.stringify(record),
    );
    const call = vi.fn<Call>(async () => ({ data: confirmedReceipt() }));
    const { root, writer } = mountWizard(call, "FB", {
      intakeVariant: "standard",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.wizard.getStep()).toBe(4);
    expect(root.textContent).toContain("已确认");
    expect(root.querySelector(".intake-validation-box")?.hidden).toBe(true);
    expect(root.querySelector(".intake-dup-box")?.hidden).toBe(true);
    expect(call).toHaveBeenCalledExactlyOnceWith("get_operation", {
      opId: "op-wiz-1",
    });
  });

  it("切换向导步骤会刷新 AI 当前现场并保留同一草稿版本", async () => {
    const { writer } = mountWizard(vi.fn<Call>());
    const update = vi.fn();
    const controller = createInContextCopilotController({ onUpdate: update });
    controller.bindForm(writer.draftBridge);
    const revision = writer.draftBridge.getDraftSnapshot().revision;
    for (const step of [3, 4, 2]) {
      writer.wizard.goToStep(step, { skipAutoPreview: true });
      expect(update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          wizardMeta: expect.objectContaining({ step }),
        }),
      );
      expect(writer.draftBridge.getDraftSnapshot().revision).toBe(revision);
    }
  });

  it("IW-01: 常规先走设计四步完整闭环（查重 + 预检 + 确认 + 回执后续入口）", async () => {
    const onOpenStory = vi.fn();
    const onDecompose = vi.fn();
    const call = vi.fn<Call>(async (tool) => {
      if (tool === "query_stories") {
        return {
          ok: true,
          completeness: "complete",
          data: {
            items: [{ id: 101, title: "既有月度报表导出", status: "active" }],
          },
        };
      }
      if (tool === "create_story") return preparedPlan();
      if (tool === "confirm_operation") return confirmedReceipt();
      return { ok: true };
    });

    const { root, writer } = mountWizard(call, "DM", {
      onOpenStory,
      onDecompose,
    });
    expect(writer.wizard.getStep()).toBe(1);
    await categoryBtn(root, "design").emit("click");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    expect(writer.wizard.getStep()).toBe(2);

    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    expect(writer.wizard.getStep()).toBe(3);

    await fill(root, {
      title: "月度部门导出",
      "spec.scope": "支持按二级部门导出月度报表",
      verify: "导出内容与页面筛选一致",
    });
    await buttonByText(root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.wizard.getStep()).toBe(4);
    expect(call).toHaveBeenCalledWith(
      "query_stories",
      expect.objectContaining({
        product: "29",
        keyword: "月度部门导出",
        limit: 5,
      }),
    );
    expect(call).toHaveBeenCalledWith(
      "create_story",
      expect.objectContaining({
        product: "29",
        module: "3",
        category: "design",
        title: "月度部门导出",
      }),
    );
    expect(root.textContent).toContain("发现 1 条相似");
    expect(root.textContent).toContain("既有月度报表导出");

    const ack = control(root, "previewAck");
    ack.checked = true;
    await ack.emit("change");
    await vi.advanceTimersByTimeAsync(3000);
    await buttonByText(root, "确认执行").emit("click");
    await vi.advanceTimersByTimeAsync(0);

    expect(call).toHaveBeenLastCalledWith("confirm_operation", {
      opId: "op-wiz-1",
      previewAck: true,
    });
    expect(root.textContent).toContain("已确认");
    await buttonByText(root, "查看已创建需求").emit("click");
    expect(onOpenStory).toHaveBeenCalledWith(201, "maint");
    await buttonByText(root, "拆解任务").emit("click");
    expect(onDecompose).toHaveBeenCalledWith([201]);
  });

  it("IW-02 & IW-04: 双建支持 pair.plan 透传、同产品阻断及切换场景温和清理提示", async () => {
    const call = vi.fn<Call>(async (tool) => {
      if (tool === "query_stories")
        return { ok: true, completeness: "complete", data: { items: [] } };
      return preparedPlan();
    });
    const { root, writer } = mountWizard(call, "DS");
    await modeBtn(root, "pair").emit("click");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);

    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await selectCandidate(root, "pair.product", "30");
    await selectCandidate(root, "pair.module", "8");
    await selectCandidate(root, "plan", "129");
    await selectCandidate(root, "pair.plan", "130");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    await fill(root, {
      title: "跨产品联动导出",
      "pair.title": "运行态导出执行器",
      "spec.scope": "双端同步支持月度导出",
      verify: "两端状态同步一致",
    });
    await buttonByText(root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);

    const createCall = call.mock.calls.find(([t]) => t === "create_story")?.[1];
    expect(allTools.create_story.input.safeParse(createCall).success).toBe(
      true,
    );
    expect(createCall).toMatchObject({
      plan: "129",
      pair: {
        product: "30",
        module: "8",
        title: "运行态导出执行器",
        plan: "130",
      },
    });

    // 返回第一步切换回常规提需：清理 pair.* 字段但保留主标题和正文，且使旧预览失效
    await stepBtn(root, 1).emit("click");
    await modeBtn(root, "standard").emit("click");
    expect(control(root, "title").value).toBe("跨产品联动导出");
    expect(control(root, "pair.product").value).toBe("");
    expect(root.textContent).toContain("已填写的标题与正文已保留");
    expect(writer.wizard.getStep()).toBe(1);
  });

  it("IW-03: RD 补录快捷入口且不展示双建选项，缺少实际开工日期时阻断推进", async () => {
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root, writer } = mountWizard(call, "RD", {
      intakeMode: "backfilled",
    });
    expect(root.findAll((el) => el.dataset.intakeMode === "pair")).toHaveLength(
      0,
    );
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    // 缺少 backfilled.actualStartedAt，停留在第 2 步且校验原因立即可见
    expect(writer.wizard.getStep()).toBe(2);
    expect(root.textContent).toContain("补录模式必须如实填写研发实际开始日期");
    expect(
      root.find((el) => el.classList.contains("intake-validation-box")).hidden,
    ).toBe(false);
    // 无 AI 时第 3 步不展示 AI 助手引导文案
    expect(root.textContent).not.toContain("展开右侧 AI 助手");
    await fill(root, { "backfilled.actualStartedAt": "2026-11-28" });
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    expect(writer.wizard.getStep()).toBe(3);
  });

  it("IW-05: 第三步目录候选未选定只回第三步并聚焦实际控件，已选归属保留", async () => {
    const call = vi.fn<Call>(async () => preparedPlan());
    const { root, writer } = mountWizard(call, "DM");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    expect(writer.wizard.getStep()).toBe(3);

    await fill(root, {
      "spec.scope": "按部门导出",
      verify: "导出结果与筛选一致",
      "feedbackBy.search": "王",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(control(root, "feedbackBy").value).toBe("");

    await buttonByText(root, "下一步：核对并提交").emit("click");
    // 第三步的候选未选定必须回到第三步与实际控件，而不是第二步。
    expect(writer.wizard.getStep()).toBe(3);
    expect(root.textContent).toContain(
      "第 3 步 · 请从候选中选择提出人 / 反馈者。",
    );
    expect(root.textContent).not.toContain(
      "第 2 步 · 请从候选中选择提出人 / 反馈者。",
    );
    expect(control(root, "feedbackBy.search").focused).toBe(true);
    const feedbackSearch = control(root, "feedbackBy.search");
    expect(feedbackSearch.attributes.get("aria-invalid")).toBe("true");
    // 已选归属保持，步骤摘要不应因第三步候选未定而退回“待选产品与模块”。
    expect(control(root, "product").value).toBe("29");
    expect(control(root, "module").value).toBe("3");
    expect(root.textContent).toContain("协同平台 / 报表中心");
    // 第二步自身已完成，顶部步骤条不应仍标为未完成。
    expect(stepBtn(root, 2).parent?.classList.contains("is-done")).toBe(true);

    // 重选反馈者后继续预检，已选归属随同一草稿保留。
    const candidate = root.find(
      (el) => el.dataset.candidateAccount === "wang.a",
    );
    // 点击候选时搜索框会先触发 change；目标按钮必须保留到随后的 click。
    await control(root, "feedbackBy.search").emit("change");
    expect(
      root.find((el) => el.dataset.candidateAccount === "wang.a") === candidate,
    ).toBe(true);
    await candidate.emit("click");
    expect(control(root, "feedbackBy").value).toBe("wang.a");
    expect(feedbackSearch.attributes.has("aria-invalid")).toBe(false);
    const validation = root.find((el) =>
      el.classList.contains("intake-validation-box"),
    );
    expect(validation.hidden).toBe(false);
    expect(validation.textContent).not.toContain("请从候选中选择提出人");
    expect(validation.textContent).toContain("请填写需求标题");
    expect(control(root, "title").attributes.get("aria-invalid")).toBe("true");
    await fill(root, { title: "反馈者候选校验" });
    expect(validation.hidden).toBe(true);
    expect(control(root, "title").attributes.has("aria-invalid")).toBe(false);
    await buttonByText(root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.wizard.getStep()).toBe(4);
    expect(call).toHaveBeenCalledWith(
      "create_story",
      expect.objectContaining({
        product: "29",
        module: "3",
        feedbackBy: "wang.a",
      }),
    );
  });

  it("IW-05: 第二步目录候选未选定留在第二步并聚焦实际控件", async () => {
    const { root, writer } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
      "DM",
    );
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await fill(root, { "maintainer.search": "王" });
    await vi.advanceTimersByTimeAsync(0);
    expect(control(root, "maintainer").value).toBe("");

    await buttonByText(root, "下一步：完善需求内容").emit("click");
    expect(writer.wizard.getStep()).toBe(2);
    expect(root.textContent).toContain("第 2 步 · 请从候选中选择状态维护人。");
    expect(control(root, "maintainer.search").focused).toBe(true);
    expect(control(root, "product").value).toBe("29");
    expect(control(root, "module").value).toBe("3");
  });

  it("IW-06: AI 原位协作共享同一向导草稿，不覆盖手写标题并支持精准撤销", async () => {
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root, writer } = mountWizard(call, "DS");
    await stepBtn(root, 3).emit("click");
    await fill(root, { title: "手写标题：审批导出" });
    const snap = writer.draftBridge.getDraftSnapshot();
    expect(writer.draftBridge.getWizardMeta()).toMatchObject({
      step: 3,
      stepTitle: "完善需求内容",
    });

    const applied = writer.draftBridge.applyAiPatch({
      proposalId: "p1",
      formId: snap.formId,
      tool: "create_story",
      baseRevision: snap.revision,
      patches: [
        {
          field: "title",
          value: "AI 建议标题",
          rationale: "润色标题",
          mode: "propose_replace",
        },
        {
          field: "spec.scope",
          value: "AI 补全实现范围",
          rationale: "补全空白范围",
          mode: "fill_empty",
        },
      ],
    });
    expect(applied.stale).toBe(false);
    expect(applied.applied).toBe(1);
    expect(applied.conflicts).toHaveLength(1);
    expect(control(root, "title").value).toBe("手写标题：审批导出");
    expect(control(root, "spec.scope").value).toBe("AI 补全实现范围");

    expect(writer.draftBridge.undoLastAiPatch()).toBe(true);
    expect(control(root, "spec.scope").value).toBe("");
    expect(control(root, "title").value).toBe("手写标题：审批导出");
  });

  it("上游归属变化清理下游并忽略迟到响应，服务端解析计划/维护人明确标注", async () => {
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root, writer, loadCandidates } = mountWizard(call, "DM");
    await vi.advanceTimersByTimeAsync(0);
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");

    expect(control(root, "product").value).toBe("29");
    expect(control(root, "module").value).toBe("3");
    expect(root.textContent).toContain("已解析");
    expect(root.textContent).toContain("报表中心");

    // 迟到的模块响应：先发 30 的模块请求，再切换到 29；旧响应不得覆盖当前候选。
    const late = Promise.withResolvers<unknown>();
    const pendingMark = vi.fn(
      async (input: { kind: string; product?: string }) =>
        input.kind === "module" && input.product === "30"
          ? late.promise
          : catalogLoader()(input),
    );
    loadCandidates.mockImplementation(pendingMark as never);
    await selectCandidate(root, "product", "30");
    expect(control(root, "module").value).toBe("");
    await selectCandidate(root, "product", "29");
    late.resolve({
      ok: true,
      kind: "module",
      items: [{ kind: "module", id: 8, productId: 30, path: "调度服务" }],
      completeness: "complete",
      gaps: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(control(root, "module").value).toBe("3");
    expect(control(root, "plan").value).toBe("");
    expect(writer.wizard.getStep()).toBe(2);

    // 切换产品必须清空旧模块与计划，并重新按当前产品提供候选。
    await selectCandidate(root, "module", "3");
    expect(control(root, "module").value).toBe("3");
    expect(control(root, "module.picker").textContent).not.toContain(
      "调度服务",
    );
  });

  it("候选目录加载失败显示重试；重试成功后恢复枚举选择", async () => {
    const failures = { product: 1 };
    const { root } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
      "DM",
      { loadCandidates: catalogLoader({}, failures) },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(root.textContent).toContain("候选目录加载失败");
    await buttonByText(root, "重试").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(root.textContent).not.toContain("候选目录加载失败");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await selectCandidate(root, "product", "29");
    expect(control(root, "product").value).toBe("29");
  });

  it("按中文姓名搜索候选人，同名展示账号并须显式选择", async () => {
    const { root } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
      "DM",
    );
    await vi.advanceTimersByTimeAsync(0);
    await stepBtn(root, 2).emit("click");
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await fill(root, { "maintainer.search": "王" });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.textContent).toContain("王敏");
    expect(root.textContent).toContain("wang.a");
    expect(root.textContent).toContain("wang.b");
    expect(control(root, "maintainer").value).toBe("");
    await root
      .find((el) => el.dataset.candidateAccount === "wang.b")
      .emit("click");
    expect(control(root, "maintainer").value).toBe("wang.b");
    expect(control(root, "maintainer.search").value).toContain("王敏");
  });

  it("版本按自由标签处理，同时展示真实候选数据供参考", async () => {
    const { root } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
      "DM",
    );
    await vi.advanceTimersByTimeAsync(0);
    await stepBtn(root, 2).emit("click");
    await selectCandidate(root, "product", "29");
    expect(root.textContent).toContain("自由版本标签");
    expect(
      root.findAll((el) => el.tagName === "option").map((el) => el.value),
    ).toEqual(expect.arrayContaining(["V7.1.0", "V7.0.3"]));
    await fill(root, { version: "V2.0.0" });
    expect(control(root, "version").value).toBe("V2.0.0");
  });

  it("AI 建议中的非法实体值不得落入草稿，合法选中值仍可填充", async () => {
    const { root, writer } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
      "DM",
    );
    await vi.advanceTimersByTimeAsync(0);
    const snap = writer.draftBridge.getDraftSnapshot();
    const bad = writer.draftBridge.applyAiPatch({
      proposalId: "bad-product",
      formId: snap.formId,
      tool: "create_story",
      baseRevision: snap.revision,
      patches: [
        {
          field: "product",
          value: "99",
          rationale: "非法产品",
          mode: "fill_empty",
        },
      ],
    });
    expect(bad.applied).toBe(0);
    expect(control(root, "product").value).toBe("");
    const good = writer.draftBridge.applyAiPatch({
      proposalId: "good-product",
      formId: snap.formId,
      tool: "create_story",
      baseRevision: writer.draftBridge.getDraftSnapshot().revision,
      patches: [
        {
          field: "product",
          value: "29",
          rationale: "目录候选",
          mode: "fill_empty",
        },
      ],
    });
    expect(good.applied).toBe(1);
    expect(control(root, "product").value).toBe("29");
  });

  it("FB 常规四步路径可显式进入，与极简提诉路径共用同一正式表单契约", async () => {
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root, writer } = mountWizard(call, "FB", {
      intakeVariant: "standard",
      intakePolicy: { modes: ["standard"], canManageAssignment: false },
    });
    expect(writer.wizard.getStep()).toBe(1);
    expect(root.textContent).toContain("确定提需方式");
    await modeBtn(root, "standard").emit("click");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    await fill(root, {
      title: "业务反馈的导出诉求",
      "spec.scope": "按部门导出",
      verify: "导出结果与筛选一致",
    });
    await buttonByText(root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledWith(
      "create_story",
      expect.objectContaining({
        product: "29",
        module: "3",
        feedbackBy: "alice",
      }),
    );
  });

  it("双建复核两个模块的共用人员，配对缺 L3 时不把主侧默认计划当成人工指定", async () => {
    const catalog = catalogLoader();
    const loader = vi.fn(
      async (input: {
        kind: string;
        product?: string;
        pairModule?: string;
        purpose?: string;
      }) => {
        if (input.kind === "resolve" && input.product === "30")
          return resolveFixture("missing");
        if (input.kind === "person" && input.pairModule === "8")
          return { ok: true, completeness: "complete", items: [], gaps: [] };
        return catalog(input);
      },
    );
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root } = mountWizard(call, "DM", { loadCandidates: loader });
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await fill(root, { "maintainer.search": "王" });
    await root
      .find((el) => el.dataset.candidateAccount === "wang.a")
      .emit("click");
    await modeBtn(root, "pair").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "pair.product", "30");
    expect(control(root, "pair.module.picker").value).toBe("8");
    expect(control(root, "maintainer").value).toBe("");
    expect(loader).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "person",
        purpose: "maintainer",
        product: "29",
        module: "3",
        pairProduct: "30",
        pairModule: "8",
      }),
      expect.anything(),
    );
    await fill(root, {
      title: "双建",
      "spec.scope": "双端同步",
      verify: "验证同步",
    });
    await root.find((el) => el.tagName === "form").emit("submit");
    const input = call.mock.calls.find(
      ([tool]) => tool === "create_story",
    )?.[1];
    expect(input).toMatchObject({
      product: "29",
      pair: { product: "30", module: "8" },
    });
    expect(input).not.toHaveProperty("plan");
    expect(input).not.toHaveProperty("maintainer");
  });

  it("FB 切换入口复核同一份草稿，保留常规字段、极简修改和外部反馈者署名", async () => {
    const root = new ElementStub("main");
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const mount = (variant: string, initial: Record<string, unknown>) =>
      renderWrite(root, "create_story", call, "FB", "alice", initial, {
        intakePage: true,
        intakeVariant: variant,
        intakePolicy: { modes: ["standard"], canManageAssignment: false },
        loadCandidates: catalogLoader(),
      });
    let writer = mount("standard", {});
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await fill(root, {
      title: "常规标题",
      "spec.notInScope": "另期排期",
      "spec.scope": "初始范围",
      "feedbackBy.search": "外部客户",
      "intake.channel": "meeting",
    });
    await buttonByText(root, "用作外部反馈者署名").emit("click");
    writer = mount("simple", writer.readDraft());
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.draftBridge.getDraftSnapshot().intakeMode).toBe("minimal");
    expect(control(root, "product.picker").value).toBe("29");
    expect(control(root, "module.picker").value).toBe("3");
    await fill(root, { title: "极简修改", "spec.background": "现场反馈" });
    writer = mount("standard", writer.readDraft());
    await vi.advanceTimersByTimeAsync(0);
    expect(writer.draftBridge.getDraftSnapshot().intakeMode).toBe("standard");
    expect(control(root, "title").value).toBe("极简修改");
    expect(control(root, "spec.notInScope").value).toBe("另期排期");
    expect(control(root, "feedbackBy").value).toBe("外部客户");
    expect(control(root, "feedbackBy.search").value).toBe("外部客户");
    expect(call).not.toHaveBeenCalled();
  });

  it("完整目录中唯一产品和模块自动联动，显式清空后不回填，截断结果需用户选择", async () => {
    const one = candidateData.product.items.slice(0, 1);
    for (const truncated of [false, true]) {
      const loadCandidates = catalogLoader({
        product: {
          ok: true,
          kind: "product",
          items: one,
          completeness: "complete",
          gaps: [],
          truncated,
        },
      });
      const { root } = mountWizard(vi.fn<Call>(), "QA", {
        loadCandidates,
        intakePolicy: { modes: ["standard"], canManageAssignment: false },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(control(root, "product.picker").value).toBe(truncated ? "" : "29");
      expect(control(root, "module.picker").value).toBe(truncated ? "" : "3");
      if (!truncated) {
        expect(root.textContent).toContain("报表中心月度计划");
        await selectCandidate(root, "module", "");
        await fill(root, { title: "继续编辑" });
        expect(control(root, "module.picker").value).toBe("");
        expect(root.textContent).not.toContain("报表中心月度计划");
      }
    }
  });

  it("AI 在同一批建议中解析产品、模块、账号与关联需求，采纳和撤销同步可见选择", async () => {
    const { root, writer, loadCandidates } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
    );
    await vi.advanceTimersByTimeAsync(0);
    await fill(root, { title: "人工保留" });
    const bridge = writer.draftBridge;
    const snap = bridge.getDraftSnapshot();
    const proposal = {
      formId: snap.formId,
      baseRevision: snap.revision,
      tool: "create_story",
      patches: [
        ["maintainer", "wang.b"],
        ["requirementId", "41"],
        ["module", "3"],
        ["product", "29"],
      ].map(([field, value]) => ({ field, value, mode: "fill_empty" })),
    };
    await bridge.prepareAiProposal(proposal);
    expect(control(root, "product.picker").value).toBe("");
    const outcome = bridge.applyAiPatch(proposal);
    expect(outcome.conflicts).toEqual([]);
    expect(outcome.applied).toBe(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(control(root, "module.picker").value).toBe("3");
    expect(control(root, "maintainer.search").value).toContain(
      "王敏（wang.b）",
    );
    expect(control(root, "requirementId.search").value).toContain("#41");
    expect(loadCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "person",
        product: "29",
        module: "3",
        purpose: "maintainer",
      }),
      expect.anything(),
    );
    expect(bridge.undoLastAiPatch()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    for (const name of [
      "product.picker",
      "module.picker",
      "maintainer.search",
      "requirementId.search",
    ])
      expect(control(root, name).value).toBe("");
    expect(control(root, "title").value).toBe("人工保留");
  });

  it("同名 AI 建议禁止采纳，替换已选账号后可撤销并保留后续正文", async () => {
    const { root, writer } = mountWizard(
      vi.fn<Call>().mockResolvedValue(preparedPlan()),
    );
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await fill(root, { "maintainer.search": "王" });
    await root
      .find((el) => el.dataset.candidateAccount === "wang.a")
      .emit("click");
    const bridge = writer.draftBridge;
    for (const [value, blocked] of [
      ["王敏", true],
      ["wang.b", false],
    ] as const) {
      const snap = bridge.getDraftSnapshot();
      const proposal = {
        formId: snap.formId,
        baseRevision: snap.revision,
        tool: "create_story",
        patches: [{ field: "maintainer", value, mode: "propose_replace" }],
      };
      await bridge.prepareAiProposal(proposal);
      const { conflicts } = bridge.applyAiPatch(proposal);
      expect(conflicts).toHaveLength(1);
      expect(Boolean(conflicts[0].blocked)).toBe(blocked);
      expect(bridge.acceptAiSuggestion("maintainer", value)).toBe(!blocked);
    }
    await fill(root, { title: "后续手工修改" });
    expect(control(root, "maintainer.search").value).toContain("wang.b");
    expect(bridge.undoLastAiPatch()).toBe(true);
    expect(control(root, "maintainer.search").value).toContain("wang.a");
    expect(control(root, "title").value).toBe("后续手工修改");
  });

  it("超过首屏数量的授权产品可按名称查找，迟到搜索无法选回旧人员", async () => {
    const pending = Promise.withResolvers<unknown>();
    const loadCandidates = vi.fn(
      async (input: { kind: string; query?: string }) => {
        if (input.kind === "person") return pending.promise;
        if (input.kind === "product")
          return {
            ok: true,
            kind: "product",
            completeness: "complete",
            gaps: [],
            items: input.query
              ? [candidateData.product.items[1]]
              : [candidateData.product.items[0]],
            truncated: !input.query,
          };
        return catalogLoader()(input);
      },
    );
    const { root } = mountWizard(vi.fn<Call>(), "DM", { loadCandidates });
    await vi.advanceTimersByTimeAsync(0);
    expect(control(root, "product.filter").hidden).toBe(false);
    await fill(root, { "product.filter": "运行态" });
    await selectCandidate(root, "product", "30");
    await selectCandidate(root, "module", "8");
    await fill(root, { "maintainer.search": "王" });
    await fill(root, { "maintainer.search": "" });
    pending.resolve({
      ok: true,
      completeness: "complete",
      items: candidateData.person.items,
      gaps: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(
      root.findAll((el) => el.dataset.candidateAccount !== undefined),
    ).toHaveLength(0);
    expect(control(root, "maintainer").value).toBe("");
  });

  it("月份改变重新解析 L3，失败原位重试，缺少 L3 时按所选月份提交", async () => {
    let fail = true;
    const loader = vi.fn(async (input: { kind: string; plan?: string }) => {
      if (input.kind === "resolve" && input.plan === "2027-01") {
        if (fail)
          return {
            ok: true,
            completeness: "partial",
            items: [],
            gaps: [{ source: "plans", reason: "计划目录不可用" }],
          };
        return resolveFixture("missing");
      }
      return catalogLoader()(input);
    });
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root } = mountWizard(call, "DM", { loadCandidates: loader });
    await vi.advanceTimersByTimeAsync(0);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await fill(root, {
      "plan.month": "2027-01",
      title: "次月改进",
      "spec.scope": "审批入口",
      verify: "可提交",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.textContent).toContain("计划目录不可用");
    await root.find((el) => el.tagName === "form").emit("submit");
    expect(call).not.toHaveBeenCalled();
    fail = false;
    const wrapper = control(root, "plan").parent!;
    await buttonByText(wrapper, "重试").emit("click");
    expect(root.textContent).toContain("所选月份无 L3 计划");
    await root.find((el) => el.tagName === "form").emit("submit");
    expect(call).toHaveBeenCalledWith(
      "create_story",
      expect.objectContaining({ plan: "2027-01" }),
    );
  });

  it("自动匹配 L3 不由前端冒充用户指定，人工选择计划后才透传", async () => {
    const call = vi.fn<Call>(async () => preparedPlan());
    const { root } = mountWizard(call, "DM");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await vi.advanceTimersByTimeAsync(0);
    expect(root.textContent).toContain("报表中心月度计划");
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    await fill(root, {
      title: "自动匹配计划",
      "spec.scope": "按自动匹配计划创建",
      verify: "计划回读一致",
    });
    await buttonByText(root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    const automatic = call.mock.calls.find(
      ([tool]) => tool === "create_story",
    )?.[1];
    expect(automatic).not.toHaveProperty("plan");

    const manualCall = vi.fn<Call>(async () => preparedPlan());
    const manual = mountWizard(manualCall, "DM");
    await buttonByText(manual.root, "下一步：确定业务归属").emit("click");
    await selectCandidate(manual.root, "product", "29");
    await selectCandidate(manual.root, "module", "3");
    await selectCandidate(manual.root, "plan", "129");
    await buttonByText(manual.root, "下一步：完善需求内容").emit("click");
    await fill(manual.root, {
      title: "人工选择计划",
      "spec.scope": "按人工选择计划创建",
      verify: "计划回读一致",
    });
    await buttonByText(manual.root, "下一步：核对并提交").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(manualCall).toHaveBeenCalledWith(
      "create_story",
      expect.objectContaining({ plan: "129" }),
    );
  });

  it("键盘步进后把焦点目标移到新步骤标题而不是页尾按钮", async () => {
    const call = vi.fn<Call>(async () => preparedPlan());
    const { root } = mountWizard(call, "DM");
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    const heading = root.findAll(
      (el) => el.tagName === "h3" && el.attributes.get("tabindex") === "-1",
    )[0];
    expect(heading?.textContent).toContain("确定产品、模块与计划排期");
    expect(heading?.focused).toBe(true);
    await selectCandidate(root, "product", "29");
    await selectCandidate(root, "module", "3");
    await vi.advanceTimersByTimeAsync(0);
    await buttonByText(root, "下一步：完善需求内容").emit("click");
    await vi.advanceTimersByTimeAsync(0);
    const nextHeading = root.findAll(
      (el) => el.tagName === "h3" && el.attributes.get("tabindex") === "-1",
    );
    expect(
      nextHeading.some(
        (el) => el.textContent.includes("完善需求内容") && el.focused,
      ),
    ).toBe(true);
  });

  it("纯函数校验：规范类别预判与月份查询判断与后端口径一致", () => {
    expect(
      estimateStoryCategory({
        title: "跨模块接口同步",
        crossModule: true,
      }).value,
    ).toBe("feature");
    expect(
      estimateStoryCategory({
        title: "新增页面与交互流程评审",
      }).value,
    ).toBe("design");
    expect(isMonthPlanQuery("L3 2026-12")).toBe(true);
    expect(isMonthPlanQuery("下月")).toBe(true);
    expect(isMonthPlanQuery("88")).toBe(false);
  });
});
