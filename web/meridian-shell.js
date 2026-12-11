import { icon } from "./meridian-icons.js";
import { roleGuide } from "./review-content.js";
import { beginSkeleton } from "./skeleton.js";
import { commandSkeleton } from "./portal-skeleton.js";

const groups = [
  ["biz", "业务", "业务侧", ["FB"]],
  ["design", "设计", "设计侧", ["DM", "DS"]],
  ["rd", "产研测", "产研测", ["RM", "RD", "QA"]],
  ["mgmt", "管理", "管理侧", ["PM", "PJ"]],
];
const modes = [
  ["zentao", "经典表格"],
  ["hybrid", "融合视图"],
  ["meridian", "工作台视图"],
];
const navIcons = {
  home: "UserCheck",
  workbench: "LayoutDashboard",
  intake: "CirclePlus",
  stories: "GitPullRequestDraft",
  schedule: "CalendarClock",
  "release-risks": "ShieldAlert",
  "review-board": "SquareCheckBig",
};

export const notificationAdminSections = Object.freeze(
  [
    ["notify-overview", "运行概览", "LayoutDashboard"],
    ["notify-people", "人员与授权", "Users"],
    ["notify-scopes", "管理范围", "GitBranch"],
    ["notify-policy", "通知策略", "Clock"],
    ["notify-bugs", "BUG 反馈", "ShieldAlert"],
    ["notify-records", "通知记录", "SquareCheckBig"],
  ].map(([id, label, icon]) => Object.freeze({ id, label, icon })),
);

export function managementSectionsFor(identity) {
  if (identity?.notificationAdmin === true) return notificationAdminSections;
  return identity?.peopleAdmin === true
    ? notificationAdminSections.filter(({ id }) => id === "notify-people")
    : [];
}

function el(tag, cls, text) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (text != null) element.textContent = text;
  return element;
}
function btn(cls, label, click) {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", click);
  return b;
}
function getPreference(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function setPreference(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage may be disabled in private browsing. */
  }
}

export function createMeridianShell({
  byId,
  session,
  sectionsFor,
  openSection,
  openStory,
  openTool,
  getCurrent,
  showAccount,
  selectRole,
  toolsFor,
  allToolsFor,
  openRoleTool,
  contextFor,
}) {
  const sidebar = byId("sidebar"),
    tabs = byId("role-tabs"),
    nav = byId("role-nav");
  const sideModes = byId("side-modes");
  const notifySection = byId("notify-nav-section"),
    notifyNav = byId("notify-nav");
  const isNotificationAdmin = () =>
    session.identity?.notificationAdmin === true;
  let notifyBadges = {};
  let notifyAccount;
  const modeKey = () =>
    "bzt.portal.mode/" +
    encodeURIComponent(session.identity?.account ?? "") +
    "/" +
    session.role?.id;
  let activePopup,
    collapsed = false;
  function mode() {
    const v = getPreference(modeKey());
    return modes.some(([id]) => id === v) ? v : "meridian";
  }
  function setMode(value) {
    if (!session.role || !modes.some(([id]) => id === value)) return;
    setPreference(modeKey(), value);
    drawModes();
    if (getCurrent() === "workbench") navigateSection("workbench");
  }
  let toastTimer;
  function toast(message, tone = "info") {
    const host = byId("portal-shell");
    if (!host || !message) return;
    let stack = host.querySelector(":scope > .toast-stack");
    if (!stack) {
      stack = el("div", "toast-stack");
      stack.setAttribute("role", "status");
      stack.setAttribute("aria-live", "polite");
      host.append(stack);
    }
    stack.replaceChildren();
    const item = el(
      "div",
      "toast-item" + (tone !== "info" ? " tone-" + tone : ""),
    );
    const sym = el("span", "toast-icon");
    sym.append(
      icon(
        tone === "success"
          ? "CircleCheck"
          : tone === "warning"
            ? "TriangleAlert"
            : "Info",
        15,
      ),
    );
    const dismiss = btn("toast-close-btn", "×", () => {
      clearTimeout(toastTimer);
      item.remove();
    });
    dismiss.setAttribute("aria-label", "关闭提示");
    item.append(sym, el("span", "toast-message", message), dismiss);
    stack.append(item);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => stack.replaceChildren(), 3200);
  }
  function drawModes() {
    if (!sideModes) return;
    sideModes.replaceChildren();
    for (const [id, label] of modes) {
      const active = id === mode();
      const control = btn(
        "sidebar-mode-btn is-" + id + (active ? " is-active" : ""),
        label,
        () => setMode(id),
      );
      control.setAttribute("aria-pressed", String(active));
      sideModes.append(control);
    }
  }
  let closeRoleMenu;
  let baseBrandSub = "禅道协作工作台";
  function drawRoles(identity, role) {
    closeRoleMenu?.();
    closeRoleMenu = undefined;
    tabs.replaceChildren();
    const roleList = identity.roles ?? [];
    if (roleList.length <= 1) {
      tabs.classList.remove("is-compact");
      if (role) {
        const group = groups.find((g) => g[3].includes(role.id));
        const single = el("span", "role-single-badge");
        if (group)
          single.append(el("span", "role-chip grp-" + group[0], group[1]));
        single.append(el("span", "role-single-label", role.label));
        tabs.append(single);
      }
      return;
    }
    const compact = roleList.length > 3;
    tabs.classList.toggle("is-compact", compact);
    if (!compact) {
      for (const [, , , order] of groups) {
        const entries = order
          .map((id) => identity.roles.find((r) => r.id === id))
          .filter(Boolean);
        if (!entries.length) continue;
        const cluster = el("div", "role-group-cluster");
        if (tabs.childElementCount)
          cluster.append(el("span", "role-group-sep"));
        for (const entry of entries) {
          const active = entry.id === role?.id;
          const control = btn(
            "role-pill" + (active ? " is-active" : ""),
            entry.label,
            () => {
              if (!active) selectRole(entry.id);
            },
          );
          control.dataset.role = entry.id;
          control.setAttribute("aria-pressed", String(active));
          control.title =
            entry.label + " · " + (identity.displayName || identity.account);
          cluster.append(control);
        }
        tabs.append(cluster);
      }
      return;
    }
    const trigger = btn("role-dropdown-trigger", null, (e) => {
      e.stopPropagation();
      const next = menu.hidden;
      menu.hidden = !next;
      trigger.setAttribute("aria-expanded", String(next));
    });
    trigger.setAttribute("aria-haspopup", "true");
    trigger.setAttribute("aria-expanded", "false");
    trigger.title = "切换已分配的角色视角 (Alt+1–8)";
    if (identity?.serverMode)
      trigger.append(el("span", "role-count-hint", "视角："));
    trigger.append(
      el("span", null, role?.label || "选择角色"),
      el("span", "mono sidebar-asof", `${roleList.length} 项职责`),
      icon("ChevronDown", 14),
    );
    const menu = el("div", "role-dropdown-menu");
    menu.hidden = true;
    if (identity?.serverMode) {
      menu.append(
        el(
          "div",
          "role-dropdown-hint",
          "切换职责工作区视角（个人待办默认聚合全部授权）",
        ),
      );
    }
    for (const [key, label, , order] of groups) {
      const entries = order
        .map((id) => identity.roles.find((r) => r.id === id))
        .filter(Boolean);
      if (!entries.length) continue;
      const section = el("div", "role-dropdown-group");
      section.append(el("span", "role-dropdown-group-title grp-" + key, label));
      const list = el("div", "role-dropdown-items");
      for (const entry of entries) {
        const active = entry.id === role?.id;
        const control = btn(
          "role-pill" + (active ? " is-active grp-" + key : ""),
          entry.label,
          () => {
            menu.hidden = true;
            trigger.setAttribute("aria-expanded", "false");
            if (!active) selectRole(entry.id);
          },
        );
        control.dataset.role = entry.id;
        control.setAttribute("aria-pressed", String(active));
        list.append(control);
      }
      section.append(list);
      menu.append(section);
    }
    const onOutside = (e) => {
      if (!menu.hidden && !tabs.contains(e.target)) {
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
      }
    };
    const onEsc = (e) => {
      if (e.key === "Escape" && !menu.hidden) {
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        trigger.focus();
      }
    };
    document.addEventListener("click", onOutside);
    document.addEventListener("keydown", onEsc);
    closeRoleMenu = () => {
      document.removeEventListener("click", onOutside);
      document.removeEventListener("keydown", onEsc);
    };
    tabs.append(trigger, menu);
  }
  function drawAccount(identity, role) {
    const name = identity?.displayName || identity?.account || "";
    const avatar = byId("account-avatar");
    if (avatar)
      avatar.textContent = name ? name.trim().slice(0, 1).toUpperCase() : "?";
    const label = byId("account-label");
    if (label) label.textContent = name;
    const roleTag = byId("account-role-tag");
    if (roleTag) {
      roleTag.hidden = true;
      roleTag.textContent = "";
      roleTag.className = "role-chip";
    }
    const match = role ? groups.find((g) => g[3].includes(role.id)) : undefined;
    const chip = byId("role-group");
    if (chip) {
      chip.hidden = !role;
      chip.className = match ? "role-chip grp-" + match[0] : "role-chip";
      chip.textContent = role?.label ?? "";
    }
    const focusEl = byId("role-focus");
    const focusText = role ? roleGuide[role.id]?.focus || "" : "";
    if (focusEl) {
      focusEl.textContent = focusText;
      focusEl.hidden = !focusText;
    }
    const popHead = byId("account-popover")?.querySelector(".account-pop-head");
    if (popHead) {
      let summary = popHead.querySelector(".account-pop-roles");
      const rolesList = identity?.roles ?? [];
      if (rolesList.length > 1) {
        if (!summary) {
          summary = el("p", "account-pop-roles");
          popHead.append(summary);
        }
        summary.textContent =
          "已授权 " +
          rolesList.length +
          " 项职责：" +
          rolesList.map(({ label: rLabel }) => rLabel).join("、");
      } else {
        summary?.remove();
      }
    }
    baseBrandSub = identity?.readOnly
      ? "禅道协作工作台 · 只读视图"
      : "禅道协作工作台";
    const brandSub = byId("brand-sub");
    if (brandSub) brandSub.textContent = baseBrandSub;
  }
  function navigateSection(id) {
    if (
      notificationAdminSections.some((section) => section.id === id) &&
      !managementSectionsFor(session.identity).some(
        (section) => section.id === id,
      )
    )
      return;
    openSection(id);
    setActiveSection(getCurrent());
  }
  function roleSections(role) {
    return sectionsFor(role).filter(
      (section) =>
        !notificationAdminSections.some((admin) => admin.id === section.id),
    );
  }
  function setActiveSection(id) {
    for (const item of notifyNav?.querySelectorAll("[data-view]") ?? []) {
      const active =
        item.dataset.view === id &&
        managementSectionsFor(session.identity).some(
          ({ id: sectionId }) => sectionId === id,
        );
      item.classList.toggle("is-active", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
  }
  function updateNotifyBadges(badges = {}) {
    if (!isNotificationAdmin()) {
      notifyBadges = {};
      return;
    }
    notifyBadges = { ...badges };
    const counts = {
      "notify-people": badges.missingPeople,
      "notify-policy": badges.conflicts,
      "notify-records":
        badges["notify-records"] ??
        (badges.pendingRemediation ?? 0) + (badges.unknown ?? 0),
    };
    for (const item of notifyNav?.querySelectorAll("[data-view]") ?? []) {
      const tag = item.querySelector(".nav-badge");
      const count = badges[item.dataset.view] ?? counts[item.dataset.view];
      const visible = Number.isSafeInteger(count) && count > 0;
      tag.hidden = !visible;
      tag.textContent = visible ? (count > 99 ? "99+" : String(count)) : "";
      item.setAttribute(
        "aria-label",
        visible ? item.title + " · 待处理 " + count : item.title,
      );
    }
  }
  function drawNotifySidebar(identity = session.identity) {
    if (!notifySection || !notifyNav) return;
    const sections = managementSectionsFor(identity);
    notifySection.hidden = sections.length === 0;
    notifyNav.replaceChildren();
    if (notifySection.hidden) {
      notifyBadges = {};
      return;
    }
    const account = JSON.stringify([identity.instanceId, identity.account]);
    if (account !== notifyAccount) {
      notifyAccount = account;
      notifyBadges = {};
    }
    for (const section of sections) {
      const control = btn("bzt-nav-item", null, () =>
        navigateSection(section.id),
      );
      control.dataset.view = section.id;
      control.title = section.label;
      const ico = el("span", "nav-item-icon");
      ico.append(icon(section.icon, 15));
      control.append(
        ico,
        el("span", "nav-item-label truncate", section.label),
        el("span", "nav-badge tone-danger"),
      );
      notifyNav.append(control);
    }
    updateNotifyBadges(notifyBadges);
    setActiveSection(getCurrent());
  }
  function drawSidebar(identity, role) {
    drawNotifySidebar(identity);
    nav.replaceChildren();
    drawAccount(identity, role);
    byId("nav-heading").hidden = !role;
    if (!role) return;
    const multiRole = (identity?.roles?.length ?? 0) > 1;
    byId("nav-heading").textContent =
      role.id === "FB" && !multiRole
        ? "业务反馈入口"
        : identity?.serverMode
          ? "个人与职责工作区"
          : "工作导航";
    byId("fb-perm-note").hidden = role.id !== "FB";
    const asOf = byId("as-of");
    if (asOf) asOf.textContent = "未读取";
    drawModes();
    const sections = roleSections(role);
    const hasHome = sections.some(({ id }) => id === "home");
    let insertedRoleGroup = false;
    for (const [i, section] of sections.entries()) {
      if (hasHome && section.id !== "home" && !insertedRoleGroup) {
        insertedRoleGroup = true;
        nav.append(
          el(
            "div",
            "nav-sub-label",
            multiRole ? "职责工作区 · " + role.label : "工作区",
          ),
        );
      }
      if (section.id === "review-board") nav.append(el("div", "nav-divider"));
      const control = btn(
        "bzt-nav-item" + (section.recommended ? " is-recommended" : ""),
        null,
        () => navigateSection(section.id),
      );
      control.dataset.view = section.id;
      control.disabled = !section.enabled;
      control.title =
        section.label +
        " · 快捷键 " +
        (i + 1) +
        (section.readOnly ? " · 只读查看" : "");
      control.setAttribute("aria-label", section.label);
      const ico = el("span", "nav-item-icon");
      ico.append(icon(navIcons[section.id], 15));
      control.append(ico, el("span", "nav-item-label truncate", section.label));
      if (section.recommended) control.append(el("span", "rec-dot"));
      if (section.readOnly && role.id !== "FB" && !identity?.readOnly)
        control.append(el("span", "nav-ro-tag", "只读"));
      nav.append(control);
    }
  }
  function date(asOf) {
    if (/^\d{4}-\d\d-\d\d/.test(asOf ?? "")) {
      const asOfNode = byId("as-of");
      if (asOfNode) asOfNode.textContent = asOf.slice(0, 10);
      const brandSub = byId("brand-sub");
      if (brandSub)
        brandSub.textContent =
          baseBrandSub + " · " + asOf.slice(0, 7) + " 数据";
    }
  }
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    byId("theme-button").replaceChildren(
      icon(theme === "dark" ? "Sun" : "Moon", 15),
    );
  }
  function toggleTheme() {
    const t =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    setTheme(t);
    setPreference("bzt.portal.theme", t);
    toast(t === "dark" ? "已切换为深色主题" : "已切换为浅色主题");
  }
  function collapse(value) {
    collapsed = value;
    sidebar.classList.toggle("is-collapsed", collapsed);
    const b = byId("collapse-button");
    b.replaceChildren(icon(collapsed ? "PanelLeftOpen" : "PanelLeftClose", 15));
    b.setAttribute("aria-label", collapsed ? "展开导航栏" : "收起导航栏");
    b.title = b.getAttribute("aria-label");
    b.setAttribute("aria-expanded", String(!collapsed));
  }
  function popup(cls, label) {
    activePopup?.close();
    const dialog = el("dialog", cls + " portal-popup");
    dialog.setAttribute("aria-label", label);
    byId("portal-shell").append(dialog);
    activePopup = dialog;
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (activePopup === dialog) activePopup = undefined;
    });
    dialog.addEventListener("click", (e) => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      )
        dialog.close();
    });
    return dialog;
  }
  function commands() {
    if (!session.role) return;
    const dialog = popup("cmd-palette", "快速检索 / 命令"),
      bar = el("div", "cmd-search-bar"),
      input = el("input", "cmd-input");
    input.placeholder = "搜索页面、操作或需求…";
    input.setAttribute("aria-label", "搜索命令或需求");
    bar.append(icon("Search", 18), input, el("kbd", null, "Esc"));
    const list = el("div", "cmd-list");
    dialog.append(bar, list);
    const controller = new AbortController(),
      ctx = contextFor(controller.signal);
    let timer,
      finishSearch,
      revision = 0,
      focus = 0;
    dialog.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        controller.abort();
      },
      { once: true },
    );
    const collected = [
      ...roleSections(session.role)
        .filter((s) => s.enabled)
        .map((s) => ({
          name: s.label,
          group: "页面",
          sym: navIcons[s.id],
          run: () => navigateSection(s.id),
        })),
      ...managementSectionsFor(session.identity).map((section) => ({
        name: section.label,
        group: "管理配置",
        sym: section.icon,
        run: () => navigateSection(section.id),
      })),
      ...(session.identity?.serverMode &&
      typeof allToolsFor === "function" &&
      typeof openRoleTool === "function"
        ? allToolsFor(session.identity)
            .filter((t) => t.tool !== "create_story")
            .map((t) => ({
              name: t.label,
              roleLabel:
                t.shared || t.roleId !== session.role?.id
                  ? t.roleLabel
                  : undefined,
              group: "操作",
              sym: "ArrowRight",
              run: () => openRoleTool(t.roleId, t.tool),
            }))
        : toolsFor(session.role, Boolean(session.identity?.readOnly))
            .filter((t) => t.tool !== "create_story")
            .map((t) => ({
              name: t.label,
              group: "操作",
              sym: "ArrowRight",
              run: () => openTool(t.tool),
            }))),
      ...(session.identity?.roles ?? [])
        .filter((r) => r.id !== session.role?.id)
        .map((r) => ({
          name: "切换角色：" + r.label,
          group: "视角与偏好",
          sym: "Users",
          run: () => selectRole(r.id),
        })),
      ...modes
        .filter(([id]) => id !== mode())
        .map(([id, label]) => ({
          name: "工作台模式：" + label,
          group: "视角与偏好",
          sym: "LayoutDashboard",
          run: () => {
            setMode(id);
            if (getCurrent() !== "workbench") navigateSection("workbench");
          },
        })),
      {
        name: "切换深浅主题",
        group: "视角与偏好",
        sym: "Sun",
        run: toggleTheme,
      },
      { name: "账号与职责", group: "账号", sym: "Users", run: showAccount },
      { name: "关于工作台", group: "账号", sym: "Info", run: showAbout },
    ];
    function paint(target, rows, { showEmpty, notice, offset = 0 } = {}) {
      target.replaceChildren();
      let lastGroup;
      for (const [i, item] of rows.entries()) {
        if (lastGroup !== item.group) {
          target.append(el("div", "cmd-group-label", item.group));
          lastGroup = item.group;
        }
        const b = btn(
          "cmd-item" + (i + offset === focus ? " is-active" : ""),
          null,
          (e) => {
            e?.stopPropagation?.();
            dialog.close();
            item.run();
          },
        );
        const left = el("span", "cmd-item-left"),
          sym = el("span", "cmd-item-icon");
        sym.append(icon(item.sym, 15));
        left.append(sym, el("span", "cmd-item-label", item.name));
        b.append(left);
        if (item.roleLabel)
          b.append(el("span", "cmd-item-role", item.roleLabel));
        target.append(b);
      }
      if (notice || (!rows.length && showEmpty))
        target.append(el("div", "cmd-empty", notice || "没有匹配结果"));
    }
    function update() {
      clearTimeout(timer);
      finishSearch?.();
      const request = ++revision;
      focus = 0;
      const q = input.value.trim(),
        rows = collected.filter((i) => i.name.includes(q));
      if (!q || !session.role.actions.includes("query_stories")) {
        paint(list, rows, { showEmpty: Boolean(q) });
        return;
      }
      const id = /^#?(\d+)$/.exec(q);
      if (id && Number.isSafeInteger(Number(id[1])) && Number(id[1]) > 0) {
        rows.push({
          name: "查看需求 #" + id[1],
          group: "需求",
          sym: "Layers",
          run: () => openStory(Number(id[1])),
        });
        paint(list, rows);
        return;
      }
      paint(list, rows);
      const remote = el("div");
      list.append(remote);
      const finish = beginSkeleton(remote, commandSkeleton, {
        signal: controller.signal,
      });
      finishSearch = finish;
      timer = setTimeout(async () => {
        try {
          const report = await ctx.call("query_stories", {
            keyword: q,
            limit: 8,
          });
          if (request !== revision || controller.signal.aborted) return;
          const hits = (report.data?.items ?? []).map((story) => ({
            name: "#" + story.id + " " + story.title,
            group: "需求",
            sym: "Layers",
            run: () => openStory(story.id),
          }));
          paint(remote, hits, {
            offset: rows.length,
            showEmpty: rows.length === 0,
            notice: report.completeness === "partial" ? "部分需求未能读取" : "",
          });
        } catch {
          if (request === revision && !controller.signal.aborted)
            paint(remote, [], { notice: "需求检索暂不可用" });
        } finally {
          finish();
        }
      }, 260);
    }
    input.addEventListener("input", update);
    input.addEventListener("keydown", (e) => {
      const buttons = [...list.querySelectorAll("button")];
      if (!buttons.length) return;
      if (e.key === "Enter") {
        e.preventDefault();
        buttons[focus]?.click();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        focus =
          (focus + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) %
          buttons.length;
        buttons.forEach((b, i) => b.classList.toggle("is-active", i === focus));
        buttons[focus].scrollIntoView({ block: "nearest" });
      }
    });
    update();
    dialog.showModal();
    input.focus();
  }
  function keys() {
    const dialog = popup("shortcuts-modal", "键盘快捷键"),
      head = el("div", "modal-head"),
      close = btn("icon-btn-subtle", null, () => dialog.close());
    close.append(icon("X", 16));
    close.setAttribute("aria-label", "关闭");
    head.append(el("strong", null, "键盘快捷键"), close);
    const body = el("div", "shortcuts-body");
    for (const [key, title] of [
      ["⌘ / Ctrl + K", "快速检索 / 命令"],
      ["1 – 6", "进入当前职责的导航页"],
      ["Alt + 1 – 8", "切换已分配的职责"],
      ["T", "切换深浅主题"],
      ["?", "打开快捷键指南"],
      ["Esc", "关闭弹窗"],
    ]) {
      const row = el("div", "shortcut-row");
      row.append(el("span", null, title), el("kbd", null, key));
      body.append(row);
    }
    dialog.append(head, body);
    dialog.showModal();
  }
  for (const [id, symbol, size] of [
    ["command-button", "Search", 13],
    ["key-guide", "Keyboard", 15],
    ["about-close", "X", 16],
    ["role-settings-button", "Users", 14],
    ["about-button", "Info", 14],
    ["reset-view", "RotateCcw", 14],
  ])
    byId(id)?.prepend(icon(symbol, size));
  const accountBtn = byId("account-menu");
  const accountWrap = byId("account-menu-wrap");
  const accountPopover = byId("account-popover");
  const aboutDialog = byId("about-dialog");
  accountBtn?.append(icon("ChevronDown", 13));
  function setPopover(open) {
    if (!accountPopover || !accountBtn) return;
    accountPopover.hidden = !open;
    accountBtn.setAttribute("aria-expanded", String(open));
  }
  function showAbout() {
    setPopover(false);
    aboutDialog?.showModal();
  }
  if (accountBtn) {
    accountBtn.onclick = (e) => {
      e?.stopPropagation?.();
      setPopover(Boolean(accountPopover?.hidden));
    };
  }
  const aboutBtn = byId("about-button");
  if (aboutBtn) aboutBtn.onclick = showAbout;
  const aboutClose = byId("about-close");
  if (aboutClose) aboutClose.onclick = () => aboutDialog?.close();
  aboutDialog?.addEventListener("click", (e) => {
    if (e.target !== aboutDialog) return;
    const r = aboutDialog.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      aboutDialog.close();
  });
  document.addEventListener("click", (e) => {
    if (
      accountPopover &&
      !accountPopover.hidden &&
      !accountWrap?.contains(e.target)
    )
      setPopover(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && accountPopover && !accountPopover.hidden) {
      setPopover(false);
      accountBtn?.focus();
    }
  });
  byId("key-guide").onclick = keys;
  byId("command-button").onclick = commands;
  byId("theme-button").onclick = toggleTheme;
  byId("collapse-button").onclick = () => {
    collapse(!collapsed);
    setPreference("bzt.portal.collapsed", collapsed ? "yes" : "no");
  };
  byId("reset-view").onclick = () => {
    setPopover(false);
    collapse(false);
    setPreference("bzt.portal.collapsed", "no");
    setTheme("light");
    setPreference("bzt.portal.theme", "light");
    if (session.role) {
      setPreference(modeKey(), "meridian");
      drawModes();
      navigateSection("workbench");
    }
    toast("已恢复默认界面偏好", "success");
  };
  collapse(getPreference("bzt.portal.collapsed") === "yes");
  setTheme(getPreference("bzt.portal.theme") === "dark" ? "dark" : "light");
  window.addEventListener("keydown", (e) => {
    if (
      !session.role ||
      sidebar.hidden ||
      document.querySelector("dialog[open]") ||
      e.isComposing
    )
      return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      commands();
      return;
    }
    if (
      e.target?.closest?.("input,textarea,select,[contenteditable=true]") ||
      e.ctrlKey ||
      e.metaKey
    )
      return;
    const digit = Number(e.key);
    if (digit >= 1 && digit <= 8) {
      const target = e.altKey
        ? tabs.querySelectorAll("button[data-role]")[digit - 1]
        : nav.querySelectorAll("button")[digit - 1];
      if (target && !target.disabled) {
        e.preventDefault();
        target.click();
      }
    } else if (!e.altKey && e.key.toLowerCase() === "t") {
      e.preventDefault();
      toggleTheme();
    } else if (e.key === "?") {
      e.preventDefault();
      keys();
    }
  });
  return {
    drawRoles,
    drawAccount,
    drawSidebar,
    drawNotifySidebar,
    setActiveSection,
    updateNotifyBadges,
    date,
    mode,
    setMode,
    toast,
    clear: () => {
      if (!managementSectionsFor(session.identity).length) {
        notifyAccount = undefined;
        notifyBadges = {};
        if (notifySection) notifySection.hidden = true;
        notifyNav?.replaceChildren();
      }
      closeRoleMenu?.();
      setPopover(false);
      aboutDialog?.close();
      activePopup?.close();
    },
  };
}
