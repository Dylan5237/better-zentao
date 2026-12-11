import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
// @ts-expect-error Native browser module.
import { renderPeoplePage } from "../../web/notification-admin-people.js";
// @ts-expect-error Native browser module.
import { renderNotificationAdminPage } from "../../web/notification-admin.js";
// @ts-expect-error Native browser module.
import { managementSectionsFor } from "../../web/meridian-shell.js";

class DomNodeStub {
  readonly children: DomNodeStub[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  private text = "";
  parent: DomNodeStub | null = null;
  type = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  autofocus = false;
  files: unknown[] = [];

  constructor(readonly tag: string) {}

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(val: string) {
    this.attributes.set("id", val);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(val: string) {
    this.attributes.set("class", val);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get isConnected(): boolean {
    return true;
  }

  get textContent(): string {
    if (this.tag === "#text") return this.text;
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(val: string) {
    this.text = val;
    this.children.length = 0;
  }

  set innerHTML(_: string) {
    throw new Error("禁止使用 innerHTML。");
  }

  append(...nodes: (DomNodeStub | string)[]) {
    for (const entry of nodes) {
      const node = typeof entry === "string" ? new DomNodeStub("#text") : entry;
      if (typeof entry === "string") node.textContent = entry;
      node.parent = this;
      this.children.push(node);
    }
    if (this.tag === "textarea" && !this.value) {
      this.value = this.children.map((child) => child.textContent).join("");
    }
  }

  replaceChildren(...nodes: (DomNodeStub | string)[]) {
    for (const child of this.children) child.parent = null;
    this.text = "";
    this.children.length = 0;
    this.append(...nodes);
  }

  contains(other: DomNodeStub | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    return this.children.some((child) => child.contains(other));
  }

  remove() {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx >= 0) this.parent.children.splice(idx, 1);
    this.parent = null;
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

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attributes.has(name);
    if (next) this.attributes.set(name, "");
    else this.attributes.delete(name);
    if (name === "checked") this.checked = Boolean(next);
    if (name === "disabled") this.disabled = Boolean(next);
    if (name === "hidden") this.hidden = Boolean(next);
    return next;
  }

  addEventListener(event: string, listener: (event: unknown) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  querySelectorAll(selector: string): DomNodeStub[] {
    if (selector === "button:enabled") {
      return this.descendants(
        (node) => node.tag === "button" && !node.disabled,
      );
    }
    return [];
  }

  querySelector(): DomNodeStub | null {
    return null;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    for (const listener of this.listeners.get("close") ?? []) {
      listener({});
    }
  }

  focus() {}

  click() {
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ preventDefault() {}, stopPropagation() {}, target: this });
    }
  }

  edit(val: string) {
    this.value = val;
    for (const ev of ["input", "change"]) {
      for (const listener of this.listeners.get(ev) ?? []) {
        listener({ target: this });
      }
    }
  }

  toggleCheck(next: boolean) {
    this.checked = next;
    for (const listener of this.listeners.get("change") ?? []) {
      listener({ target: this });
    }
  }

  descendants(match: (node: DomNodeStub) => boolean): DomNodeStub[] {
    return this.children.flatMap((child) => [
      ...(match(child) ? [child] : []),
      ...child.descendants(match),
    ]);
  }
}

function installDomStub() {
  const body = new DomNodeStub("body");
  const doc = {
    body,
    activeElement: null as DomNodeStub | null,
    createElement: (tag: string) => new DomNodeStub(tag),
    createTextNode: (text: string) => {
      const node = new DomNodeStub("#text");
      node.textContent = text;
      return node;
    },
    getElementById: () => null,
  };
  vi.stubGlobal("Node", DomNodeStub);
  vi.stubGlobal("document", doc);
  return { body, doc };
}

function findButton(root: DomNodeStub, label: string) {
  const btn = root.descendants(
    (node) => node.tag === "button" && node.textContent === label,
  )[0];
  if (!btn) throw new Error(`找不到按钮：${label}`);
  return btn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const catalogFixture = {
  products: [
    { id: 42, name: "工作台中心" },
    { id: 99, name: "通知专属产品" },
  ],
  teams: [{ key: "dev", name: "研发一组" }],
  users: [
    {
      account: "alice",
      realname: "示例研发甲",
      deptName: "产品研发部",
      teamKeys: ["dev"],
      deleted: false,
      enabled: true,
    },
    {
      account: "bob",
      realname: "示例测试乙",
      deptName: "质量保障部",
      teamKeys: [],
      deleted: false,
      enabled: true,
    },
    {
      account: "carol",
      realname: "示例未配置丙",
      deptName: "业务运营部",
      teamKeys: [],
      deleted: false,
      enabled: true,
    },
  ],
  gaps: [],
  capabilities: { wecomDirectorySyncAvailable: false },
};

function baseState(overrides: Record<string, unknown> = {}) {
  return {
    canManagePeople: true,
    capabilities: {
      managedAuthorization: true,
      wecomDirectorySyncAvailable: false,
    },
    grants: [
      {
        account: "alice",
        wecomUserId: "wx-alice",
        principalType: "zentao",
        displayName: "示例研发甲",
        feedbackAliases: ["甲"],
        mappingStatus: "approved",
        matchState: "matched",
        taskNotifyAuthorized: true,
        bugNotifyAuthorized: false,
        bugMinimalDisclosureApproved: false,
        managerNotifyAuthorized: false,
        taskDeadlineAdjustAuthorized: false,
        allowedProducts: [99],
      },
      {
        account: "wecom:wx-chen",
        wecomUserId: "wx-chen",
        principalType: "wecom_only",
        displayName: "陈反馈",
        feedbackAliases: ["陈工"],
        mappingStatus: "approved",
        matchState: "matched",
        taskNotifyAuthorized: false,
        bugNotifyAuthorized: true,
        bugMinimalDisclosureApproved: true,
        managerNotifyAuthorized: false,
        taskDeadlineAdjustAuthorized: false,
        allowedProducts: "*",
      },
    ],
    people: [
      {
        key: "zentao:alice",
        displayName: "alice",
        kind: "zentao",
        zentaoAccount: "alice",
        wecomUserId: "wx-alice",
        roles: [
          { id: "RD", label: "研发人员", actions: ["get_my_work"] },
          { id: "PM", label: "产品管理", actions: ["get_plan_progress"] },
        ],
        aliases: ["甲"],
        // 业务数据范围按职责独立；通知产品范围 [99] 绝不可混入此处
        scopes: [
          { role: "RD", productIds: [42] },
          { role: "PM", productIds: [] },
        ],
        notification: {
          mappingStatus: "approved",
          matchState: "matched",
          principalType: "zentao",
          scenarios: {
            task: true,
            bug: false,
            bugMinimalDisclosure: false,
            manager: false,
            deadlineAdjust: false,
          },
          products: [99],
        },
      },
      {
        key: "zentao:bob",
        displayName: "bob",
        kind: "zentao",
        zentaoAccount: "bob",
        roles: [{ id: "QA", label: "测试人员", actions: ["get_my_work"] }],
        aliases: [],
        notification: null,
      },
      {
        key: "wecom:wx-chen",
        displayName: "陈反馈",
        kind: "wecom_only",
        wecomUserId: "wx-chen",
        roles: [],
        aliases: ["陈工"],
        notification: {
          mappingStatus: "approved",
          matchState: "matched",
          principalType: "wecom_only",
          scenarios: {
            task: false,
            bug: true,
            bugMinimalDisclosure: true,
            manager: false,
            deadlineAdjust: false,
          },
          products: "*",
        },
      },
    ],
    ...overrides,
  };
}

describe("M2 统一人员与授权页面", () => {
  it("人员管理员和通知管理员各自获得服务端允许的管理入口", () => {
    expect(
      managementSectionsFor({ peopleAdmin: true }).map(
        ({ id }: { id: string }) => id,
      ),
    ).toEqual(["notify-people"]);
    expect(managementSectionsFor({ notificationAdmin: true })).toContainEqual(
      expect.objectContaining({ id: "notify-overview" }),
    );
    expect(
      managementSectionsFor({ peopleAdmin: true, notificationAdmin: true }),
    ).toContainEqual(expect.objectContaining({ id: "notify-people" }));
    expect(managementSectionsFor({})).toEqual([]);
  });

  it("集中人员管理员仅请求人员接口，按职责保存服务端范围并保留原生范围", async () => {
    const { body } = installDomStub();
    const container = new DomNodeStub("div");
    const directory = vi.fn(async () => ({
      canManagePeople: true,
      canManageNotifications: false,
      people: [
        {
          key: "zentao:alice",
          kind: "zentao",
          zentaoAccount: "alice",
          displayName: "Alice",
          roles: [
            { id: "RD", label: "研发人员", products: [42] },
            { id: "QA", label: "测试人员", products: "native" },
          ],
          aliases: [],
          notification: null,
        },
      ],
    }));
    const roles = vi.fn(async () => ({
      roles: ["RD", "QA"],
      scopes: [{ role: "RD", productIds: [42] }],
      choices: [
        { id: "RD", label: "研发人员" },
        { id: "QA", label: "测试人员" },
      ],
      revision: "real-revision",
      aliases: [],
    }));
    const request = vi.fn();
    await renderNotificationAdminPage(
      container,
      {
        current: () => true,
        canManageNotifications: false,
        peopleDirectory: directory,
        requestRoles: roles,
        request,
      },
      "notify-people",
    );
    expect(request).not.toHaveBeenCalled();
    expect(container.textContent).toContain("非通知管理员 · 只读");
    expect(container.textContent).not.toContain("导入通讯录并匹配");
    expect(container.textContent).toContain("#42");
    expect(container.textContent).toContain("禅道原生范围");
    findButton(container, "维护职责").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const scope = body.descendants(
      (node) => node.attributes.get("data-role-products") === "RD",
    )[0];
    expect(scope?.value).toBe("42");
    scope?.edit("*");
    findButton(body, "保存职责、别名与范围").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(roles).toHaveBeenCalledTimes(1);
    expect(body.textContent).toContain("请输入正整数产品编号");

    scope?.edit("43, 43、44");
    findButton(body, "保存职责、别名与范围").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(roles).toHaveBeenLastCalledWith("roles/save", {
      account: "alice",
      roles: ["RD", "QA"],
      aliases: [],
      revision: "real-revision",
      scopes: [{ role: "RD", productIds: [43, 44] }],
    });
    expect(directory).toHaveBeenCalledTimes(2);

    findButton(container, "维护职责").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    body
      .descendants(
        (node) => node.attributes.get("data-role-products") === "RD",
      )[0]
      ?.edit("");
    findButton(body, "保存职责、别名与范围").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(roles).toHaveBeenLastCalledWith(
      "roles/save",
      expect.objectContaining({ scopes: [] }),
    );
  });

  it("旧 Server 的目录 404 回退到原有通知路由，授权错误则保持原结果", async () => {
    installDomStub();
    const container = new DomNodeStub("div");
    const request = vi.fn(async (action: string) =>
      action === "state" ? baseState() : catalogFixture,
    );
    const unavailable = Object.assign(new Error("页面不存在。"), {
      status: 404,
      code: "NOT_FOUND",
    });
    const peopleDirectory = vi
      .fn()
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(
        Object.assign(new Error("无法读取人员授权。"), {
          status: 403,
          code: "PERMISSION_DENIED",
        }),
      );
    const scope = {
      current: () => true,
      canManageNotifications: true,
      peopleDirectory,
      request,
    };
    await renderNotificationAdminPage(container, scope, "notify-people");
    expect(request.mock.calls).toEqual([["state"], ["catalog"]]);
    expect(container.textContent).toContain("下一次会话生效");
    request.mockClear();
    await renderNotificationAdminPage(container, scope, "notify-people");
    expect(request).not.toHaveBeenCalled();
    expect(container.textContent).toContain("无法读取人员授权。");
  });

  it("清晰分离人员身份、职责、按职责业务数据范围与独立通知产品范围", async () => {
    const { body } = installDomStub();
    const container = new DomNodeStub("div");
    const ctx = {
      scope: {},
      state: baseState(),
      catalog: catalogFixture,
      refresh: vi.fn(),
      request: vi.fn(),
      toast: vi.fn(),
    };
    await renderPeoplePage(container, ctx);

    const text = container.textContent;
    // 用目录真实姓名展示，且明确两套权限边界
    expect(text).toContain("示例研发甲");
    expect(text).toContain("产品研发部");
    expect(text).toContain("示例测试乙");
    expect(text).toContain("陈反馈");
    expect(text).toContain("纯企微反馈者");
    expect(text).toContain("无业务数据范围");
    expect(text).toContain("人员管理员 · 可维护");
    expect(text).toContain("下一次会话生效");

    // 校验按职责范围和通知范围严格分离
    const rows = container.descendants((node) => node.tag === "tr");
    const aliceRow = rows.find((tr) => tr.textContent.includes("示例研发甲"));
    expect(aliceRow).toBeDefined();
    const cells = aliceRow!.children.filter((node) => node.tag === "td");
    // 第 3 列（业务数据范围）含工作台中心与未分配任何业务产品，不含通知专属产品
    expect(cells[2]?.textContent).toContain("工作台中心");
    expect(cells[2]?.textContent).toContain("未分配任何业务产品");
    expect(cells[2]?.textContent).not.toContain("通知专属产品");
    // 第 5 列（通知产品范围）才含通知专属产品且注明仅限企微通知
    expect(cells[4]?.textContent).toContain("通知专属产品");
    expect(cells[4]?.textContent).toContain("仅限企微通知");

    // 详情抽屉展开 5 维档案结构
    const detailBtn = aliceRow!.descendants(
      (node) => node.tag === "button" && node.textContent === "详情",
    )[0];
    detailBtn?.click();
    expect(body.textContent).toContain("1. 人员身份");
    expect(body.textContent).toContain("3. 业务数据范围（按职责生效）");
    expect(body.textContent).toContain("4. 通知接收授权与通知产品范围");
    expect(body.textContent).toContain("5. 保存与生效状态");

    // 勾选显示目录中未配置成员
    const unconfiguredCheckbox = container.descendants(
      (node) =>
        node.tag === "input" &&
        node.attributes.get("type") === "checkbox" &&
        Boolean(node.parent?.textContent.includes("显示目录中未配置成员")),
    )[0];
    expect(unconfiguredCheckbox).toBeDefined();
    unconfiguredCheckbox!.toggleCheck(true);
    expect(container.textContent).toContain("示例未配置丙");
    expect(container.textContent).toContain("未配置职责");

    // 切换三页签
    findButton(container, "通讯录匹配与批量授权（3）").click();
    expect(container.textContent).toContain("批量配置授权");
    findButton(container, "纯企微反馈者（1）").click();
    expect(container.textContent).toContain("添加纯企微反馈者");
  });

  it("非人员管理员与配置只读状态禁止编辑且提示明确原因", async () => {
    installDomStub();
    const container = new DomNodeStub("div");
    await renderPeoplePage(container, {
      scope: {},
      state: baseState({
        canManagePeople: false,
        peopleConfig: {
          writable: false,
          readOnlyReason: "当前团队配置文件为 0640 只读。",
        },
      }),
      catalog: catalogFixture,
      refresh: vi.fn(),
      request: vi.fn(),
      toast: vi.fn(),
    });
    expect(container.textContent).toContain("非人员管理员 · 只读");
    expect(container.textContent).toContain("团队配置只读");
    expect(container.textContent).toContain("当前团队配置文件为 0640 只读。");
    expect(
      container.descendants(
        (node) => node.tag === "button" && node.textContent === "维护职责",
      ),
    ).toHaveLength(0);
  });

  it("维护职责弹窗保持旧 save 荷载，并处理 PLAN_STALE 重载与保存回执", async () => {
    const { body } = installDomStub();
    const container = new DomNodeStub("div");
    let saveCalls = 0;
    const request = vi.fn(async (action: string, payload?: unknown) => {
      if (action === "people/roles") {
        return {
          account: "alice",
          roles: ["RD"],
          aliases: ["甲"],
          locked: [],
          revision: saveCalls === 0 ? "rev-1" : "rev-2",
          choices: [
            { id: "RD", label: "研发人员" },
            { id: "QA", label: "测试人员" },
          ],
          scopes: [{ role: "RD", productIds: [42] }],
        };
      }
      if (action === "people/roles/save") {
        saveCalls += 1;
        if (saveCalls === 1) {
          throw Object.assign(new Error("团队角色配置已变更，请刷新后重试。"), {
            code: "PLAN_STALE",
          });
        }
        return payload;
      }
      return {};
    });
    const ctx = {
      scope: {},
      state: baseState(),
      catalog: catalogFixture,
      refresh: vi.fn(async () => {}),
      request,
      toast: vi.fn(),
    };
    await renderPeoplePage(container, ctx);

    const aliceRow = container
      .descendants((node) => node.tag === "tr")
      .find((tr) => tr.textContent.includes("示例研发甲"));
    const editBtn = aliceRow!.descendants(
      (node) => node.tag === "button" && node.textContent === "维护职责",
    )[0];
    expect(editBtn).toBeDefined();
    editBtn!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ctx.toast).not.toHaveBeenCalled();

    expect(body.textContent).toContain("维护业务职责与别名");
    expect(body.textContent).toContain("工作台中心");

    // 勾选 QA 并触发实时变更摘要
    const qaCheckbox = body.descendants(
      (node) =>
        node.tag === "input" &&
        node.attributes.get("type") === "checkbox" &&
        node.value === "QA",
    )[0];
    qaCheckbox?.toggleCheck(true);
    expect(body.textContent).toContain("拟新增职责：测试人员");

    // 第一次保存触发 PLAN_STALE
    findButton(body, "保存职责与别名").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(body.textContent).toContain("团队配置版本已过期");
    findButton(body, "重新读取最新配置").click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 第二次保存成功，且荷载严格保持 { account, roles, aliases, revision }
    findButton(body, "保存职责与别名").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).toHaveBeenLastCalledWith("people/roles/save", {
      account: "alice",
      roles: ["RD"],
      aliases: ["甲"],
      revision: "rev-2",
    });
    expect(ctx.refresh).toHaveBeenCalled();

    // 刷新后保留最近保存横幅
    await renderPeoplePage(container, ctx);
    expect(container.textContent).toContain("已保存：示例研发甲（alice）");
    expect(container.textContent).toContain("下一次会话生效");
  });

  it("静态安全守卫：不使用 innerHTML 与高危拼接", async () => {
    for (const file of [
      "web/notification-admin-people.js",
      "web/personal-home.js",
      "web/meridian-shell.js",
    ]) {
      const code = await readFile(file, "utf8");
      expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/u);
    }
  });
});
