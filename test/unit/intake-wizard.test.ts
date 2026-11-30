import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allTools } from "../../src/contracts/tools/index.ts";
// @ts-expect-error Native browser ESM module.
import { renderWrite } from "../../web/write-views.js";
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
      ...extraOptions,
    },
  );
  return { root, writer };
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

    await fill(root, { catalog: "29:3" });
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
    expect(onOpenStory).toHaveBeenCalledWith(201);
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

    await fill(root, {
      catalog: "29:3",
      "pair.catalog": "30:8",
      plan: "L3 2026-12",
      "pair.plan": "L3 2026-12",
    });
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
      plan: "L3 2026-12",
      pair: {
        product: "30",
        module: "8",
        title: "运行态导出执行器",
        plan: "L3 2026-12",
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

  it("IW-03: RD 默认补录模式且不展示双建选项，缺少实际开工日期时阻断推进", async () => {
    const call = vi.fn<Call>().mockResolvedValue(preparedPlan());
    const { root, writer } = mountWizard(call, "RD");
    expect(root.findAll((el) => el.dataset.intakeMode === "pair")).toHaveLength(
      0,
    );
    await buttonByText(root, "下一步：确定业务归属").emit("click");
    await fill(root, { catalog: "29:3" });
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
