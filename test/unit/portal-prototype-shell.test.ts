import { afterEach, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
// @ts-expect-error Native browser module.
import * as guide from "../../web/review-page.js";
// @ts-expect-error Native browser module.
import * as shared from "../../web/notification-admin-shared.js";
// @ts-expect-error Native browser module.
import { createMeridianShell } from "../../web/meridian-shell.js";
// @ts-expect-error Native browser module.
import { sectionsFor } from "../../web/app.js";

it("真实工作台在集中模式开放个人待办，本地模式保留原工作台", () => {
  const role = { id: "RD", actions: ["get_my_work"] };
  expect(sectionsFor(role, true, true)).toContainEqual(
    expect.objectContaining({ id: "home", enabled: true }),
  );
  expect(sectionsFor(role, false, false)).toContainEqual(
    expect.objectContaining({ id: "workbench", enabled: true }),
  );
  expect(sectionsFor(role, false, false)).not.toContainEqual(
    expect.objectContaining({ id: "home" }),
  );
});

it("按原型保留个人待办、五个业务入口与独立的评审入口，操作受当前职责与集中只读限制", () => {
  const nav = guide.sectionsFor({
    id: "FB",
    actions: ["get_my_work", "query_stories", "create_story"],
  });
  expect(nav.map((entry: { id: string }) => entry.id)).toEqual([
    "workbench",
    "intake",
  ]);
  expect(
    guide
      .sectionsFor(
        { id: "FB", actions: ["get_my_work", "query_stories", "create_story"] },
        false,
        true,
      )
      .map((entry: { id: string }) => entry.id),
  ).toEqual(["home", "workbench", "intake"]);
  expect(
    nav.find((entry: { id: string }) => entry.id === "intake").recommended,
  ).toBe(true);

  const readonlyNav = guide.sectionsFor(
    {
      id: "DM",
      actions: [
        "get_my_work",
        "query_stories",
        "create_story",
        "handoff_story",
      ],
    },
    true,
  );
  expect(
    readonlyNav.find((entry: { id: string }) => entry.id === "workbench"),
  ).toMatchObject({ readOnly: false, access: "edit" });
  for (const id of [
    "intake",
    "stories",
    "schedule",
    "release-risks",
    "review-board",
  ]) {
    expect(
      readonlyNav.find((entry: { id: string }) => entry.id === id),
    ).toMatchObject({ readOnly: true, access: "readonly" });
  }
});

it("真实入口使用原型角色标签、侧栏与原型样式，加载业务页面", async () => {
  const html = await readFile("web/index.html", "utf8");
  expect(html).toContain('class="role-switcher"');
  expect(html).toContain('class="bzt-sidebar"');
  expect(html).toContain('class="bzt-main"');
  expect(html).toContain("/meridian.css");
});

it("导出的结果区分待讨论和用户在本次会议记录的意见", () => {
  const minutes = guide.meetingMarkdown(
    new Map([["D-01", { status: "需调整", note: "保留月度目标" }]]),
  );
  expect(minutes).toContain("保留月度目标");
  expect(minutes).toMatch(/D-01[^\n]*需调整/u);
  expect(minutes).toMatch(/D-02[^\n]*待讨论/u);
  expect(minutes).toContain("D-16");
});

it("固定 1.0 产品化外壳、账号浮层、关于弹窗、命令检索、折叠及深浅主题", async () => {
  const html = await readFile("web/index.html", "utf8");
  expect(html).not.toContain("脉序 × better-zentao");
  expect(html).not.toContain("v3.1");
  expect(html).not.toContain("sidebar-role-card");
  for (const value of [
    "better-zentao",
    "brand-sub",
    "toolbar-data-group",
    "account-menu-wrap",
    "account-popover",
    "about-dialog",
    "login-mode-note",
    "sidebar-scroll",
    "theme-button",
    "command-button",
  ])
    expect(html).toContain(value);
});

it("载入伏羲 mwskyptfsv2y4a 第 11 版的两段原始样式", async () => {
  const css = (await readFile("web/meridian.css", "utf8")).replaceAll(
    "\r\n",
    "\n",
  );
  // 伏羲 v11 正式入口的两个 style 按原顺序拼接并用项目 Prettier 格式化。
  expect(createHash("sha256").update(css).digest("hex")).toBe(
    "35ce5dbf2e1bc48939d08563cdaada3ce6c38d15d24777dda65a28b30e450ae2",
  );
});

it("通知界面将技术状态与原因码映射为中文业务说明，且唯一姓名不附带原始账号", async () => {
  expect(shared.collectorStateLabel("ready")).toBe("连接正常");
  expect(shared.collectorStateLabel("suspended")).toBe("认证已暂停");
  expect(shared.collectorStateLabel("unknown_custom_state")).toBe("状态待核对");
  expect(shared.reasonCodeLabel("recipient_scenario_denied")).toBe(
    "接收人未获该场景通知授权",
  );
  expect(shared.reasonCodeLabel("manager_notify_not_live")).toBe(
    "当前为试运行模式，未执行真实外发",
  );
  expect(shared.reasonCodeLabel("unregistered_code")).toBe("待进一步核对");
  expect(shared.reasonCodeLabel(null)).toBe("—");

  const nameOf = shared.createMemberNameResolver([
    { account: "demo_rd", realname: "示例研发甲" },
    { account: "demo_hm1", realname: "示例同名" },
    { account: "demo_hm2", realname: "示例同名" },
  ]);
  expect(nameOf("demo_rd")).toBe("示例研发甲");
  expect(nameOf("demo_hm1")).toBe("示例同名（demo_hm1）");
  expect(nameOf("demo_hm2")).toBe("示例同名（demo_hm2）");
  expect(nameOf("unknown_user")).toBe("unknown_user");

  const forbiddenTokens = [
    "（outboxId）",
    "（requestId）",
    "（recipientKey）",
    "（wecomUserId）",
    "（reasonCode）",
    "（incomplete）",
    "（departmentUnavailable）",
    "诊断原因 ",
  ];
  for (const file of [
    "web/notification-admin-bugs.js",
    "web/notification-admin-records.js",
    "web/notification-admin-policy.js",
    "web/notification-admin-scopes.js",
    "web/notification-admin-overview.js",
    "web/notification-preview.js",
  ]) {
    const content = await readFile(file, "utf8");
    for (const token of forbiddenTokens) expect(content).not.toContain(token);
  }
});

class ShellNodeStub {
  readonly children: ShellNodeStub[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  private text = "";
  parent: ShellNodeStub | null = null;
  type = "";
  value = "";
  placeholder = "";
  title = "";
  disabled = false;
  hidden = false;
  open = false;
  onclick: ((event: unknown) => void) | null = null;

  readonly classList = {
    toggle: (cls: string, force?: boolean) => {
      const list = new Set(this.className.split(/\s+/u).filter(Boolean));
      const add = force ?? !list.has(cls);
      if (add) list.add(cls);
      else list.delete(cls);
      this.className = [...list].join(" ");
      return add;
    },
    remove: (cls: string) => {
      const list = new Set(this.className.split(/\s+/u).filter(Boolean));
      list.delete(cls);
      this.className = [...list].join(" ");
    },
    contains: (cls: string) =>
      this.className.split(/\s+/u).filter(Boolean).includes(cls),
  };

  constructor(readonly tag: string) {}

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(val: string) {
    this.attributes.set("class", val);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(val: string) {
    this.text = val;
    this.children.length = 0;
  }

  append(...nodes: (ShellNodeStub | string)[]) {
    for (const entry of nodes) {
      const node =
        typeof entry === "string" ? new ShellNodeStub("span") : entry;
      if (typeof entry === "string") node.textContent = entry;
      node.parent = this;
      this.children.push(node);
    }
  }

  prepend(...nodes: (ShellNodeStub | string)[]) {
    for (const entry of nodes.reverse()) {
      const node =
        typeof entry === "string" ? new ShellNodeStub("span") : entry;
      if (typeof entry === "string") node.textContent = entry;
      node.parent = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes: (ShellNodeStub | string)[]) {
    for (const child of this.children) child.parent = null;
    this.text = "";
    this.children.length = 0;
    this.append(...nodes);
  }

  remove() {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = null;
  }

  contains(other: ShellNodeStub | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    return this.children.some((child) => child.contains(other));
  }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(event: string, listener: (event: unknown) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    for (const listener of this.listeners.get("close") ?? []) listener({});
  }

  focus() {}

  scrollIntoView() {}

  click() {
    const event = { preventDefault() {}, stopPropagation() {}, target: this };
    this.onclick?.(event);
    for (const listener of this.listeners.get("click") ?? []) {
      listener(event);
    }
  }

  descendants(match: (node: ShellNodeStub) => boolean): ShellNodeStub[] {
    return this.children.flatMap((child) => [
      ...(match(child) ? [child] : []),
      ...child.descendants(match),
    ]);
  }

  querySelectorAll(selector: string): ShellNodeStub[] {
    if (selector === "[data-view]") {
      return this.descendants((node) => Boolean(node.dataset.view));
    }
    if (selector === "button") {
      return this.descendants((node) => node.tag === "button");
    }
    return [];
  }

  querySelector(selector: string): ShellNodeStub | null {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return (
        this.descendants((node) => node.classList.contains(cls))[0] ?? null
      );
    }
    return null;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("M2 集中模式多职责导航去重并保留独立动作授权与干净外壳文案", async () => {
  const html = await readFile("web/index.html", "utf8");
  expect(html).toContain("<span>管理配置</span>");
  expect(html).not.toContain(">仅管理员<");
  expect(html).toContain("按本人禅道与职责授权显示");

  const ids = new Map<string, ShellNodeStub>();
  for (const id of [
    "portal-shell",
    "sidebar",
    "role-tabs",
    "role-nav",
    "side-modes",
    "notify-nav-section",
    "notify-nav",
    "account-avatar",
    "account-label",
    "account-role-tag",
    "role-group",
    "role-focus",
    "account-popover",
    "account-menu",
    "account-menu-wrap",
    "brand-sub",
    "nav-heading",
    "fb-perm-note",
    "as-of",
    "command-button",
    "key-guide",
    "about-close",
    "role-settings-button",
    "about-button",
    "reset-view",
    "theme-button",
    "collapse-button",
    "about-dialog",
  ]) {
    const node = new ShellNodeStub(id === "role-nav" ? "nav" : "div");
    ids.set(id, node);
  }
  const popHead = new ShellNodeStub("div");
  popHead.className = "account-pop-head";
  ids.get("account-popover")!.append(popHead);

  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
  });
  vi.stubGlobal("window", { addEventListener: () => {} });
  vi.stubGlobal("document", {
    documentElement: { dataset: {} },
    createElement: (tag: string) => new ShellNodeStub(tag),
    createElementNS: (_ns: string, tag: string) => new ShellNodeStub(tag),
    addEventListener: () => {},
    querySelector: () => null,
  });

  const rdRole = {
    id: "RD",
    label: "研发人员",
    actions: ["get_my_work", "query_stories"],
  };
  const fbRole = {
    id: "FB",
    label: "业务反馈者",
    actions: ["get_my_work", "query_stories"],
  };
  const identity = {
    account: "demo",
    displayName: "示例成员",
    serverMode: true,
    readOnly: true,
    roles: [fbRole, rdRole],
  };
  const openRoleTool = vi.fn();
  const shell = createMeridianShell({
    byId: (id: string) => ids.get(id),
    session: { identity, role: rdRole },
    sectionsFor: (role: typeof rdRole) =>
      sectionsFor(role, identity.readOnly, identity.serverMode),
    openSection: vi.fn(),
    openStory: vi.fn(),
    openTool: vi.fn(),
    getCurrent: () => "home",
    showAccount: vi.fn(),
    selectRole: vi.fn(),
    toolsFor: () => [],
    allToolsFor: () => [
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
    ],
    openRoleTool,
    contextFor: () => ({ call: vi.fn() }),
  });

  shell.drawRoles(identity, rdRole);
  shell.drawSidebar(identity, rdRole);

  // 顶栏去重复组标签与重复账号角色徽标
  const tabs = ids.get("role-tabs")!;
  expect(
    tabs.descendants((node) => node.classList.contains("role-group-tag")),
  ).toHaveLength(0);
  expect(ids.get("account-role-tag")!.hidden).toBe(true);
  expect(ids.get("account-popover")!.textContent).toContain(
    "已授权 2 项职责：业务反馈者、研发人员",
  );

  // 侧栏全局只读不逐项贴“只读”标签，且个人待办与职责工作区分组清晰
  const roleNav = ids.get("role-nav")!;
  expect(roleNav.textContent).toContain("个人待办");
  expect(roleNav.textContent).toContain("职责工作区 · 研发人员");
  expect(roleNav.textContent).not.toContain("只读");

  // ⌘K 命令面板列出共享能力的独立职责授权入口
  ids.get("command-button")!.click();
  const cmdDialog = ids
    .get("portal-shell")!
    .descendants((node) => node.classList.contains("cmd-palette"))[0];
  expect(cmdDialog).toBeDefined();
  const fbQueryItem = cmdDialog!
    .descendants((node) => node.classList.contains("cmd-item"))
    .find((btn) => btn.textContent.includes("业务反馈者"));
  fbQueryItem?.click();
  expect(openRoleTool).toHaveBeenCalledWith("FB", "query_stories");
});
