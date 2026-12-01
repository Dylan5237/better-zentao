import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allTools } from "../../src/contracts/tools/index.ts";
// @ts-expect-error The packaged portal is a native browser module.
import { renderWrite } from "../../web/write-views.js";

type Call = (tool: string, input: Record<string, unknown>) => Promise<unknown>;
type Listener = (event: Record<string, unknown>) => void | Promise<void>;

class ElementStub {
  readonly children: ElementStub[] = [];
  readonly attributes = new Map<string, string>();
  private readonly events = new Map<string, Listener[]>();
  readonly ownerDocument = {
    createElement: (tag: string) => new ElementStub(tag),
  };
  private content = "";
  parent: ElementStub | undefined;
  value = "";
  name = "";
  type = "";
  placeholder = "";
  maxLength = 0;
  checked = false;
  disabled = false;
  hidden = false;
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

  set innerHTML(_: string) {
    throw new Error("批量操作选择器必须将业务内容渲染为文本。");
  }

  append(...children: ElementStub[]): void {
    for (const child of children) {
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

  getAttribute(name: string): string | undefined {
    return this.attributes.get(name);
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

  focus(): void {
    this.focused = true;
  }

  scrollIntoView(): void {}

  dispatchEvent(event: { type: string }): boolean {
    void this.emit(event.type, event);
    return true;
  }

  async emit(type: string, event: Record<string, unknown> = {}): Promise<void> {
    const payload = {
      type,
      target: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...event,
    };
    for (const listener of this.events.get(type) ?? []) await listener(payload);
    await this.parent?.emit(type, payload);
  }

  find(predicate: (element: ElementStub) => boolean): ElementStub {
    const found = this.findAll(predicate)[0];
    if (!found) throw new Error("测试找不到对应的表单控件。");
    return found;
  }

  findAll(predicate: (element: ElementStub) => boolean): ElementStub[] {
    return this.children.flatMap((child) => [
      ...(predicate(child) ? [child] : []),
      ...child.findAll(predicate),
    ]);
  }
}

const now = Date.parse("2026-11-25T08:00:00Z");
const storage = new Map<string, string>();
const prepared = (kind: string, level = "W2") => ({
  ok: true,
  opId: "op-72",
  kind,
  level,
  expiresAt: "2026-11-25T08:15:00Z",
  requiresPreviewAck: level === "W2",
  preview: {
    summary: "批量处理需求",
    affects: ["设计主管"],
    steps: [
      {
        seq: 1,
        action: "story.assign",
        target: "story#72",
        fields: { assignedTo: { value: "dev", origin: "user" } },
      },
    ],
  },
  warnings: [],
});

const story = (id: number, title: string, status = "active") => ({
  kind: "story",
  id,
  title,
  product: 4,
  module: 81,
  status,
  untrusted: true,
});
const person = (account: string, realname: string, ambiguous = false) => ({
  kind: "person",
  account,
  realname,
  ambiguous,
  untrusted: true,
});

function result(
  kind: string,
  items: readonly object[],
  extra: Record<string, unknown> = {},
) {
  return {
    ok: true,
    kind,
    items,
    completeness: "complete",
    gaps: [],
    truncated: false,
    ...extra,
  };
}

function view(
  tool: string,
  call: Call,
  role: string,
  account = "user_demo",
  initial?: Record<string, unknown>,
  options?: Record<string, unknown>,
) {
  const root = new ElementStub("main");
  renderWrite(root, tool, call, role, account, initial, options);
  return root;
}

function control(root: ElementStub, name: string): ElementStub {
  return root.find((element) => element.name === name);
}

function button(root: ElementStub, label: string): ElementStub {
  return root.find(
    (element) =>
      element.tagName === "button" && element.textContent.trim() === label,
  );
}

function resultButton(root: ElementStub, text: string): ElementStub {
  return root.find(
    (element) =>
      element.tagName === "button" &&
      element.className.includes("story-batch-result") &&
      element.textContent.includes(text),
  );
}

function chip(root: ElementStub, id: number): ElementStub {
  return root.find(
    (element) =>
      element.tagName === "button" &&
      element.className.includes("story-batch-chip") &&
      element.getAttribute("aria-label")?.includes(`#${id}`) === true,
  );
}

function submit(root: ElementStub): Promise<void> {
  return root.find((element) => element.tagName === "form").emit("submit");
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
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

describe("Issue #12 批量指派与收尾的授权目录交互", () => {
  it("单需求入口预置需求，人员候选按所选需求求交集", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story")
          return result("story", [
            story(72, "按部门筛选"),
            story(73, "批量导出"),
          ]);
        if (input.kind === "person")
          return result("person", [
            person("dev", "研发甲"),
            person("design", "设计乙"),
          ]);
        throw new Error(`unexpected ${kind}`);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(candidates).toHaveBeenCalledWith(
      "story",
      expect.objectContaining({
        operation: "assign_story",
        kind: "story",
        limit: 40,
      }),
    );
    expect(candidates).toHaveBeenCalledWith(
      "story",
      expect.objectContaining({
        operation: "assign_story",
        kind: "person",
        storyIds: [72],
      }),
    );
    expect(root.textContent).toContain("#72");
    expect(root.textContent).toContain("研发甲（dev）");
    expect(control(root, "storyIds").value).toBe("72");

    await submit(root);
    const input = call.mock.calls[0]?.[1];
    expect(call).toHaveBeenCalledWith(
      "assign_story",
      expect.objectContaining({ storyIds: [72], to: "dev" }),
    );
    expect(allTools.assign_story.input.safeParse(input).success).toBe(true);
  });

  it("台账多选进入批量操作，改选后保留仍合法的接收人并清退不合法选择", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story")
          return result("story", [
            story(72, "按部门筛选"),
            story(73, "批量导出"),
            story(74, "仅供设计"),
          ]);
        if (input.kind === "person") {
          const ids = Array.isArray(input.storyIds) ? input.storyIds : [];
          return result(
            "person",
            ids.includes(74)
              ? [person("dev2", "研发乙")]
              : [person("dev", "研发甲"), person("dev2", "研发乙")],
          );
        }
        throw new Error(`unexpected ${kind}`);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.textContent).toContain("研发甲（dev）");

    // 追加一条仍允许 dev 的需求：交集不变，保留接收人。
    await resultButton(root, "#73").emit("click");
    await settle();
    expect(control(root, "storyIds").value).toBe("72, 73");
    expect(candidates).toHaveBeenLastCalledWith(
      "story",
      expect.objectContaining({
        operation: "assign_story",
        kind: "person",
        storyIds: [72, 73],
      }),
    );
    expect(control(root, "to").value).toBe("dev");
    expect(chip(root, 72)).toBeTruthy();
    expect(chip(root, 73)).toBeTruthy();

    // 追加 74 后交集不再包含 dev：保留原值但标记未核验，阻止预检。
    await resultButton(root, "#74").emit("click");
    await settle();
    expect(control(root, "to").value).toBe("dev");
    expect(root.textContent).toContain("所选对象尚未通过授权目录核验");
    await submit(root);
    expect(call).not.toHaveBeenCalled();
    await resultButton(root, "研发乙").emit("click");
    expect(control(root, "to").value).toBe("dev2");
    await settle();

    await submit(root);
    const input = call.mock.calls[0]?.[1];
    expect(call).toHaveBeenCalledWith(
      "assign_story",
      expect.objectContaining({ storyIds: [72, 73, 74], to: "dev2" }),
    );
    expect(allTools.assign_story.input.safeParse(input).success).toBe(true);
  });

  it("空选不发人员查询、清空接收人并阻止提交", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "story"
          ? result("story", [story(72, "按部门筛选")])
          : result("person", [person("dev", "研发甲")]),
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    await chip(root, 72).emit("click");
    await settle();
    expect(control(root, "storyIds").value).toBe("");
    expect(control(root, "to").value).toBe("");
    expect(
      candidates.mock.calls.some(
        ([, input]) =>
          input.kind === "person" &&
          Array.isArray(input.storyIds) &&
          input.storyIds.length === 0,
      ),
    ).toBe(false);
    await submit(root);
    expect(call).not.toHaveBeenCalled();
    expect(root.textContent).toContain("请选择至少一条需求");
  });

  it("候选读取失败可重试，部分目录未核对前不提交", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    let failStories = true;
    let peoplePartial = true;
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story") {
          if (failStories) throw new Error("需求目录暂不可用");
          return result("story", [story(72, "按部门筛选")]);
        }
        if (input.kind === "person") {
          return peoplePartial
            ? result("person", [person("dev", "研发甲")], {
                completeness: "partial",
                gaps: [{ source: "users", reason: "人员目录读取失败" }],
              })
            : result("person", [person("dev", "研发甲")]);
        }
        throw new Error(`unexpected ${input.kind}`);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.textContent).toContain("需求目录暂不可用");
    failStories = false;
    await button(root, "重试").emit("click");
    await settle();
    expect(root.textContent).toContain("#72");

    await submit(root);
    expect(call).not.toHaveBeenCalled();
    expect(root.textContent).toContain("人员目录读取失败");
    peoplePartial = false;
    const personRetry = root.findAll(
      (element) =>
        element.tagName === "button" && element.textContent.trim() === "重试",
    );
    expect(personRetry.length).toBeGreaterThan(0);
    await personRetry.at(-1)!.emit("click");
    await settle();
    await submit(root);
    expect(call).toHaveBeenCalledTimes(1);
    expect(
      allTools.assign_story.input.safeParse(call.mock.calls[0]?.[1]).success,
    ).toBe(true);
  });

  it("键盘可在候选间移动并清空搜索，业务文本只渲染为文本", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "story"
          ? result("story", [
              story(72, "<img src=x> 按部门筛选"),
              story(73, "批量导出"),
            ])
          : result("person", [person("dev", "研发甲")]),
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.findAll((element) => element.tagName === "img")).toHaveLength(
      0,
    );
    expect(root.textContent).toContain("<img src=x> 按部门筛选");

    const search = control(root, "storyIds.search");
    expect(search.type).toBe("search");
    await search.emit("keydown", { key: "ArrowDown" });
    expect(resultButton(root, "#72").focused).toBe(true);
    await resultButton(root, "#72").emit("keydown", { key: "ArrowDown" });
    expect(resultButton(root, "#73").focused).toBe(true);
    await search.emit("keydown", { key: "Escape" });
    await settle();
    expect(search.value).toBe("");
    expect(control(root, "storyIds").value).toBe("72");
    expect(root.textContent).toContain("已选 1 条需求");
  });

  it("AI 建议的接收人必须落在当前交集目录，人工改选后仍按正式预览提交", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "story"
          ? result("story", [story(72, "按部门筛选")])
          : result("person", [
              person("dev", "研发甲"),
              person("dev2", "研发乙", true),
            ]),
    );
    let bridge:
      | {
          getDraftSnapshot: () => { formId: string; revision: number };
          applyAiPatch: (proposal: Record<string, unknown>) => {
            applied: number;
          };
        }
      | undefined;
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72] },
      {
        lifecycleCandidates: candidates,
        onDraftBridge: (next: NonNullable<typeof bridge>) => {
          bridge = next;
        },
      },
    );
    await settle();
    const snapshot = bridge!.getDraftSnapshot();
    const proposal = (value: string) => ({
      formId: snapshot.formId,
      tool: "assign_story",
      baseRevision: bridge!.getDraftSnapshot().revision,
      contextBinding: "a".repeat(32),
      targetObjectId: 72,
      patches: [
        {
          field: "to",
          value,
          mode: "fill_empty",
          rationale: "建议指派研发甲",
        },
      ],
    });
    const applied = bridge!.applyAiPatch(proposal("outsider"));
    expect(applied.applied).toBe(1);
    await settle();
    await submit(root);
    expect(call).not.toHaveBeenCalled();
    expect(root.textContent).toContain("所选对象尚未通过授权目录核验");

    await resultButton(root, "研发乙").emit("click");
    await settle();
    await submit(root);
    expect(call).toHaveBeenCalledWith(
      "assign_story",
      expect.objectContaining({ storyIds: [72], to: "dev2" }),
    );
  });

  it("批量取消须本人填写说明，改选关闭原因时保留草稿", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("close_stories"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "story"
          ? result("story", [story(72, "按部门筛选"), story(73, "批量导出")])
          : result("person", []),
    );
    const root = view(
      "close_stories",
      call,
      "DS",
      "user_demo",
      { storyIds: [72] },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(control(root, "storyIds").value).toBe("72");
    expect(
      control(root, "mode").children.map((option) => option.value),
    ).toEqual(["story"]);
    await resultButton(root, "批量导出").emit("click");
    await settle();
    control(root, "closedReason").value = "cancel";
    await control(root, "closedReason").emit("change");
    const comment = control(root, "comment");
    expect(comment.disabled).toBe(false);
    comment.value = "   ";
    await submit(root);
    expect(call).not.toHaveBeenCalled();
    expect(root.textContent).toContain("请填写关闭说明");
    comment.value = "业务已撤回两项申请";
    control(root, "closedReason").value = "done";
    await control(root, "closedReason").emit("change");
    expect(comment.disabled).toBe(true);
    control(root, "closedReason").value = "cancel";
    await control(root, "closedReason").emit("change");
    await submit(root);
    const input = call.mock.calls[0]?.[1];
    expect(call).toHaveBeenCalledWith(
      "close_stories",
      expect.objectContaining({
        mode: "story",
        storyIds: [72, 73],
        closedReason: "cancel",
        comment: "业务已撤回两项申请",
      }),
    );
    expect(allTools.close_stories.input.safeParse(input).success).toBe(true);
  });

  it("RM 清理范围按团队联动执行，执行编号以字符串送入原清理字段", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("close_stories"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "team")
          return result("team", [
            { kind: "team", id: "team-a", name: "前端组", untrusted: true },
            { kind: "team", id: "team-b", name: "后端组", untrusted: true },
          ]);
        if (input.kind === "execution")
          return result(
            "execution",
            input.team === "team-a"
              ? [
                  {
                    kind: "execution",
                    id: 315,
                    name: "执行 A",
                    untrusted: true,
                  },
                ]
              : [
                  {
                    kind: "execution",
                    id: 315,
                    name: "执行 A",
                    untrusted: true,
                  },
                  {
                    kind: "execution",
                    id: 316,
                    name: "执行 B",
                    untrusted: true,
                  },
                ],
          );
        throw new Error(`unexpected ${input.kind}`);
      },
    );
    const root = view(
      "close_stories",
      call,
      "RM",
      "user_demo",
      { mode: "cleanup", cleanup: { classes: ["A"] } },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(candidates).toHaveBeenCalledWith(
      "story",
      expect.objectContaining({ operation: "close_stories", kind: "team" }),
    );
    expect(
      control(root, "mode").children.map((option) => option.value),
    ).toEqual(["story", "cleanup"]);

    const team = control(root, "cleanup.scope.team.picker");
    team.value = "team-a";
    await team.emit("change");
    await settle();
    expect(control(root, "cleanup.scope.team").value).toBe("team-a");
    expect(candidates).toHaveBeenLastCalledWith(
      "story",
      expect.objectContaining({
        operation: "close_stories",
        kind: "execution",
        team: "team-a",
      }),
    );
    const execution = control(root, "cleanup.scope.execution.picker");
    expect(execution.children.map((option) => option.value)).toEqual([
      "",
      "315",
    ]);
    execution.value = "315";
    await execution.emit("change");
    await settle();
    expect(control(root, "cleanup.scope.execution").value).toBe("315");

    await submit(root);
    const input = call.mock.calls[0]?.[1] as unknown as {
      cleanup: {
        scope: { team: string; execution: string };
        classes: string[];
      };
    };
    expect(input).toMatchObject({
      mode: "cleanup",
      cleanup: {
        scope: { team: "team-a", execution: "315" },
        classes: ["A"],
      },
    });
    expect(typeof input.cleanup.scope.execution).toBe("string");
    expect(allTools.close_stories.input.safeParse(input).success).toBe(true);
  });

  it("没有授权目录时不生成任意编号文本，显示重试与重开指引并阻止预检", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const root = view("assign_story", call, "DM", "user_demo", {
      storyIds: [72],
      to: "dev",
    });
    await settle();
    expect(control(root, "storyIds").type).toBe("hidden");
    expect(control(root, "to").type).toBe("hidden");
    expect(
      root.findAll(
        (element) =>
          element.tagName === "input" &&
          element.type === "text" &&
          ["storyIds", "to"].includes(element.name),
      ),
    ).toHaveLength(0);
    expect(root.textContent).toContain("当前入口无法读取授权目录");
    expect(root.textContent).toContain("重新打开表单");
    expect(root.textContent).toContain("重试");
    await submit(root);
    expect(call).not.toHaveBeenCalled();

    const closeCall = vi
      .fn<Call>()
      .mockResolvedValue(prepared("close_stories"));
    const cleanup = view("close_stories", closeCall, "RM", "user_demo", {
      mode: "cleanup",
      cleanup: { classes: ["A"] },
    });
    await settle();
    expect(cleanup.textContent).toContain("当前入口无法读取授权目录");
    await submit(cleanup);
    expect(closeCall).not.toHaveBeenCalled();
  });

  it("正式入口只用授权候选，服务端拒绝时阻止预检并保留整行读屏结构", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const denied = vi.fn(async () => {
      throw Object.assign(new Error("当前职责无权执行该操作。"), {
        code: "PERMISSION_DENIED",
      });
    });
    const root = view(
      "assign_story",
      call,
      "RD",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: denied },
    );
    await settle();
    expect(control(root, "storyIds").type).toBe("hidden");
    expect(root.textContent).toContain("当前职责无权执行该操作");
    await submit(root);
    expect(call).not.toHaveBeenCalled();

    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "team"
          ? result("team", [{ kind: "team", id: "team-a", name: "前端组" }])
          : result("execution", []),
    );
    const rm = view(
      "close_stories",
      call,
      "RM",
      "user_demo",
      { mode: "cleanup", cleanup: { classes: ["A"] } },
      { lifecycleCandidates: candidates },
    );
    await settle();
    const wrapper = control(rm, "cleanup.scope.team").parent!;
    expect(wrapper.className).toContain("is-full");
    expect(wrapper.className).toContain("story-batch-field");
    const status = wrapper.children.find((element) =>
      element.className.includes("intake-candidate-status"),
    )!;
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("role")).toBe("status");
  });

  it("预置需求不在当前页时逐项精确核验，失败可重试后进入预检", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    let failExact = true;
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story") {
          const query = String(input.query ?? "");
          if (query === "72") {
            if (failExact) throw new Error("核验暂不可用");
            return result("story", [story(72, "按部门筛选")]);
          }
          return result("story", [story(73, "批量导出")]);
        }
        return result("person", [person("dev", "研发甲")]);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(candidates).toHaveBeenCalledWith(
      "story",
      expect.objectContaining({ kind: "story", query: "72" }),
    );
    expect(root.textContent).toContain("尚未通过授权目录核验");
    await submit(root);
    expect(call).not.toHaveBeenCalled();

    failExact = false;
    await button(root, "重试").emit("click");
    await settle();
    await submit(root);
    expect(call).toHaveBeenCalledWith(
      "assign_story",
      expect.objectContaining({ storyIds: [72], to: "dev" }),
    );
  });

  it("目录 partial 时即使已有预置值也不进入预检", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "story"
          ? result("story", [story(73, "批量导出")], {
              completeness: "partial",
              gaps: [{ source: "stories:4", reason: "需求目录读取失败" }],
            })
          : result("person", []),
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72] },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.textContent).toContain("需求目录读取失败");
    await submit(root);
    expect(call).not.toHaveBeenCalled();
  });

  it("清理范围失效后保留原执行并阻止静默扩大，显式选择全部才放行", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("close_stories"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "team")
          return result("team", [
            { kind: "team", id: "team-a", name: "前端组" },
            { kind: "team", id: "team-b", name: "后端组" },
          ]);
        return result(
          "execution",
          input.team === "team-a"
            ? [{ kind: "execution", id: 315, name: "执行 A" }]
            : [{ kind: "execution", id: 316, name: "执行 B" }],
        );
      },
    );
    const root = view(
      "close_stories",
      call,
      "RM",
      "user_demo",
      { mode: "cleanup", cleanup: { classes: ["A"] } },
      { lifecycleCandidates: candidates },
    );
    await settle();
    const team = control(root, "cleanup.scope.team.picker");
    team.value = "team-a";
    await team.emit("change");
    await settle();
    const execution = control(root, "cleanup.scope.execution.picker");
    execution.value = "315";
    await execution.emit("change");
    await settle();
    expect(control(root, "cleanup.scope.execution").value).toBe("315");

    team.value = "team-b";
    await team.emit("change");
    await settle();
    expect(control(root, "cleanup.scope.execution").value).toBe("315");
    expect(root.textContent).toContain("尚未通过授权目录核验");
    await submit(root);
    expect(call).not.toHaveBeenCalled();

    execution.value = "";
    await execution.emit("change");
    await settle();
    await submit(root);
    const input = call.mock.calls[0]?.[1] as unknown as {
      cleanup: { scope: { team: string; execution?: string } };
    };
    expect(input.cleanup.scope).toEqual({ team: "team-b" });
    expect(allTools.close_stories.input.safeParse(input).success).toBe(true);
  });

  it("搜索截断保留已核验选择，依赖变化后的目录故障使旧核验失效", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    let failPeople = false;
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story")
          return result(
            "story",
            [story(72, "按部门筛选"), story(73, "批量导出")],
            { truncated: true },
          );
        if (failPeople) throw new Error("人员目录暂不可用");
        return result("person", [person("dev", "研发甲")]);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.textContent).toContain("候选较多");
    await submit(root);
    expect(call).toHaveBeenCalledTimes(1);

    failPeople = true;
    await resultButton(root, "#73").emit("click");
    await settle();
    await submit(root);
    expect(call).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain("人员目录暂不可用");

    failPeople = false;
    const retries = root.findAll(
      (element) =>
        element.tagName === "button" && element.textContent.trim() === "重试",
    );
    await retries.at(-1)!.emit("click");
    await settle();
    await submit(root);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("多选跨搜索页保留已核验项，不因当前页缺少已选项而清退", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("assign_story"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) => {
        if (input.kind === "story") {
          const query = String(input.query ?? "");
          return result(
            "story",
            query
              ? [story(73, "批量导出")]
              : [story(72, "按部门筛选"), story(73, "批量导出")],
          );
        }
        return result("person", [person("dev", "研发甲")]);
      },
    );
    const root = view(
      "assign_story",
      call,
      "RM",
      "user_demo",
      { storyIds: [72], to: "dev" },
      { lifecycleCandidates: candidates },
    );
    await settle();
    const search = control(root, "storyIds.search");
    search.value = "导出";
    await search.emit("input");
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(control(root, "storyIds").value).toBe("72");
    expect(root.textContent).toContain("已选 1 条需求");
    await submit(root);
    expect(call).toHaveBeenCalledWith(
      "assign_story",
      expect.objectContaining({ storyIds: [72], to: "dev" }),
    );
  });

  it("目录 partial 时即使空范围也阻止预检", async () => {
    const call = vi.fn<Call>().mockResolvedValue(prepared("close_stories"));
    const candidates = vi.fn(
      async (_kind: string, input: Record<string, unknown>) =>
        input.kind === "team"
          ? result("team", [{ kind: "team", id: "team-a", name: "前端组" }], {
              completeness: "partial",
              gaps: [{ source: "teams", reason: "团队目录读取失败" }],
            })
          : result("execution", []),
    );
    const root = view(
      "close_stories",
      call,
      "RM",
      "user_demo",
      { mode: "cleanup", cleanup: { classes: ["A"] } },
      { lifecycleCandidates: candidates },
    );
    await settle();
    expect(root.textContent).toContain("团队目录读取失败");
    await submit(root);
    expect(call).not.toHaveBeenCalled();
  });
});
