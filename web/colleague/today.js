const headings = {
  overdue: "已逾期",
  dueToday: "今天到期",
  dueSoon: "临近截止",
  unscheduled: "未排期",
  reviewAndReceive: "待评审和接收",
  toReview: "待我评审",
  toReceive: "待我接收",
  parent: "父任务风险",
  raised: "本人提出或反馈的需求",
};
const taskLabels = {
  wait: "未开始",
  doing: "进行中",
  pause: "暂停",
  done: "已完成",
  closed: "已关闭",
  cancel: "已取消",
};
const category = (item) =>
  item.group === "parent"
    ? "parents"
    : item.kind === "story"
      ? "handoff"
      : "tasks";
export function visibleSections(items, filter, query) {
  const term = query.trim().toLowerCase();
  const matched = items.filter(
    (item) =>
      (filter === "all" || category(item) === filter) &&
      (!term ||
        item.title.toLowerCase().includes(term) ||
        ("#" + item.id).includes(term)),
  );
  return Object.entries(headings).flatMap(([group, label]) => {
    const rows = matched.filter((item) => item.group === group);
    rows.sort(
      (a, b) =>
        (a.deadline ?? "").localeCompare(b.deadline ?? "") || a.id - b.id,
    );
    return rows.length ? [{ group, label, items: rows }] : [];
  });
}
export function adjacentMonth(month, step) {
  const [y, m] = month.split("-").map(Number);
  const index = y * 12 + m - 1 + step;
  if (index < 12 || index >= 120000) return month;
  return (
    String(Math.floor(index / 12)).padStart(4, "0") +
    "-" +
    String((index % 12) + 1).padStart(2, "0")
  );
}
export function emptyText(group, partial, filtered) {
  if (filtered) return "没有符合当前筛选的事项。";
  if (partial) return "本次未能核实完整清单，请到公司工作台核对。";
  return group === "raised"
    ? "这个月暂未查到你提出或反馈的需求。"
    : "所选月份暂未查到待处理事项。尚未临期的任务不在这里，跨月遗留可切到上月核对。";
}

const errors = {
  CONFIG_MISSING:
    "公司工作台入口已变更或当前不在只读模式。请从公司工作台核对。",
  AUTH_FAILED: "登录失败或会话已结束。请核对禅道账号与密码，再重新登录。",
  PERMISSION_DENIED:
    "无法确认当前职责或数据范围。请登录公司工作台核对，必要时联系管理员。",
  INVALID_INPUT: "请核对账号与密码是否填写完整。",
  ZENTAO_TIMEOUT: "工作台响应超时，已清空本次结果。请稍后再试。",
  ZENTAO_SCHEMA_MISMATCH:
    "工作台返回的内容无法核实，已停止显示。请打开公司工作台查看。",
  ZENTAO_UNAVAILABLE:
    "暂时连不上公司工作台。请检查内网连接和证书，或从右上角直接打开。",
  CLOSED: "本机窗口已失效。请重新启动个人工作页。",
  BUSY: "上一次查询尚未结束，请稍后再试。",
};
function el(name, text, className) {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function row(item) {
  const line = el("div", undefined, "row");
  const body = el("div");
  body.append(el("div", item.title || "未命名事项", "row-title"));
  const meta = el("div", undefined, "meta");
  meta.append(
    el(
      "span",
      (item.kind === "story"
        ? "需求"
        : item.group === "parent"
          ? "父任务"
          : "任务") +
        " #" +
        item.id,
    ),
  );
  if (item.deadline) meta.append(el("span", item.deadline + " 截止", "date"));
  const status =
    item.kind === "task"
      ? (taskLabels[item.status] ?? "状态待核对")
      : item.status;
  if (status)
    meta.append(el("span", (item.inferred ? "推测进展 · " : "") + status));
  body.append(meta);
  line.append(body);
  if (item.url) {
    const link = el("a", "看原文 ↗");
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.setAttribute(
      "aria-label",
      "在禅道查看" + (item.kind === "story" ? "需求" : "任务") + " #" + item.id,
    );
    line.append(link);
  }
  return line;
}

async function start() {
  const id = (key) => document.getElementById(key);
  const launch = location.hash.match(/^#launch=([a-f0-9]{64})$/u)?.[1];
  history.replaceState(null, "", "/");
  const submit = id("submit"),
    login = id("login"),
    message = id("message");
  const account = id("account"),
    password = id("password"),
    logout = id("logout");
  const search = id("search"),
    filters = id("filters"),
    rows = id("rows");
  const buttons = [
    "action",
    "raised",
    "refresh",
    "previous",
    "next",
    "current",
  ].map(id);
  let currentMonth = "",
    month = "";
  let key = "",
    generation = 0,
    group = "action",
    filter = "all",
    report;
  let expiry,
    slow,
    deadline = 0;
  async function send(path, body = {}, token = key) {
    let result;
    try {
      result = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bzt-Window": token },
        body: JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        keepalive: path === "/close",
      });
    } catch {
      throw new Error("CLOSED");
    }
    const value = await result.json();
    if (!result.ok) throw new Error(value.code);
    return value;
  }
  function enableForm(ready) {
    account.disabled = password.disabled = submit.disabled = !ready;
    submit.textContent = ready ? "查看我的工作 →" : "正在登录…";
  }
  function clearRows() {
    report = undefined;
    filter = "all";
    rows.replaceChildren();
    filters.replaceChildren();
    search.value = "";
    id("result").hidden = true;
    id("basis").textContent = "";
    id("footnote").textContent = "";
    clearTimeout(slow);
  }
  function forget() {
    generation++;
    clearTimeout(expiry);
    deadline = 0;
    clearRows();
    login.reset();
    account.value = password.value = "";
    id("entry").hidden = false;
    id("work").hidden = logout.hidden = true;
    id("scope").textContent = "";
    currentMonth = month = "";
    id("period").textContent = "";
    id("loading").hidden = true;
  }
  function signIn(text, locked = false) {
    forget();
    message.textContent = text;
    login.hidden = locked;
    enableForm(!locked);
    if (!locked) account.focus();
  }
  function fail(error) {
    const code = Object.hasOwn(errors, error.message)
      ? error.message
      : "CLOSED";
    signIn(errors[code], code === "CLOSED");
  }
  async function signOut(timeout = false) {
    forget();
    const stamp = generation;
    login.hidden = true;
    message.textContent = "本页内容已清空，正在退出…";
    try {
      const value = await send("/logout");
      if (stamp !== generation) return;
      signIn(
        value.ok
          ? timeout
            ? "已自动退出。"
            : "已退出本次个人工作页。"
          : "本机已退出。公司工作台未确认本次退出，服务端会话将按到期策略结束。",
      );
    } catch {
      if (stamp === generation) signIn(errors.CLOSED, true);
    }
  }
  function armExpiry() {
    clearTimeout(expiry);
    deadline = Date.now() + 10 * 60_000;
    expiry = setTimeout(() => void signOut(true), 10 * 60_000);
  }
  function renderRows() {
    if (!report) return;
    rows.replaceChildren();
    const sections = visibleSections(report.items, filter, search.value);
    for (const section of sections) {
      const box = el("section", undefined, "group " + section.group);
      const title = el("h2", section.label, "group-title");
      title.append(el("span", String(section.items.length)));
      box.append(title);
      for (const item of section.items) box.append(row(item));
      rows.append(box);
    }
    if (!sections.length) {
      const filtered = Boolean(filter !== "all" || search.value.trim());
      const empty = el(
        "div",
        emptyText(group, report.partial, filtered),
        "empty",
      );
      if (filtered) {
        const button = el("button", "清除筛选");
        button.onclick = () => {
          search.value = "";
          filter = "all";
          renderFilters();
          renderRows();
          search.focus();
        };
        empty.append(button);
      }
      rows.append(empty);
    }
  }
  function renderFilters() {
    filters.replaceChildren();
    if (group === "raised") return;
    for (const [name, label] of [
      ["all", "全部"],
      ["tasks", "任务"],
      ["handoff", "评审与接收"],
      ["parents", "父任务风险"],
    ]) {
      const total = report.items.filter(
        (item) => category(item) === name,
      ).length;
      if (name === "parents" && !total) continue;
      const button = el("button", label);
      button.setAttribute("aria-pressed", String(filter === name));
      if (name !== "all") button.append(el("span", String(total)));
      button.onclick = () => {
        filter = name;
        for (const option of filters.children)
          option.setAttribute("aria-pressed", String(option === button));
        renderRows();
      };
      filters.append(button);
    }
  }
  async function read(next) {
    group = next;
    id("period").textContent = month.replace("-", " 年 ") + " 月";
    id("current").hidden = month === currentMonth;
    const stamp = ++generation;
    clearRows();
    armExpiry();
    for (const button of buttons) button.disabled = true;
    for (const name of ["action", "raised"])
      id(name).setAttribute("aria-pressed", String(name === group));
    id("loading").hidden = false;
    id("load-title").textContent =
      group === "action"
        ? "正在核对所选月份的到期任务和交接…"
        : "正在核对所选月份的本人反馈…";
    id("wait").textContent = "只读取当前分组，不会更改已读状态。";
    slow = setTimeout(() => {
      id("wait").textContent =
        "查询还在进行。工作较多时可能需要更久，请勿重复提交。";
    }, 5000);
    try {
      const result = await send("/read", { group, month });
      if (stamp !== generation) return;
      clearTimeout(slow);
      report = result;
      id("notice").hidden = !result.partial;
      id("basis").textContent =
        (result.partial ? "部分结果" : "本次核对") +
        " · " +
        new Intl.DateTimeFormat("zh-CN", {
          timeZone: "Asia/Shanghai",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(new Date(result.asOf)) +
        " · 北京时间";
      id("footnote").textContent =
        (group === "raised"
          ? "只列出所选月份与你的反馈相关的需求。"
          : "按所选月份的执行和排期核对。尚未临期的任务不在这里。父任务风险单列。") +
        " 原文在禅道打开，可能需要再次登录。10 分钟未重新读取会自动退出。";
      renderFilters();
      renderRows();
      id("loading").hidden = true;
      id("result").hidden = false;
      for (const button of buttons) button.disabled = false;
      armExpiry();
    } catch (error) {
      if (stamp === generation) fail(error);
    }
  }
  login.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!key || submit.disabled) return;
    const stamp = ++generation;
    const name = account.value.trim();
    const request = send("/login", { account: name, password: password.value });
    password.value = "";
    enableForm(false);
    message.textContent = "";
    try {
      const response = await request;
      if (stamp !== generation) return;
      account.value = "";
      id("entry").hidden = true;
      id("work").hidden = logout.hidden = false;
      id("scope").textContent = name;
      currentMonth = month = response.month;
      id("modes").hidden = response.initial === "raised";
      id("title").textContent =
        response.initial === "raised" ? "我反馈的需求" : "我的工作";
      id("title").focus();
      void read(response.initial);
    } catch (error) {
      if (stamp === generation) fail(error);
    }
  });
  logout.onclick = () => void signOut();
  search.oninput = renderRows;
  id("action").onclick = () => {
    if (group !== "action") void read("action");
  };
  id("raised").onclick = () => {
    if (group !== "raised") void read("raised");
  };
  function choose(next) {
    if (next === month || !next) return;
    month = next;
    void read(group);
  }
  id("previous").onclick = () => choose(adjacentMonth(month, -1));
  id("next").onclick = () => choose(adjacentMonth(month, 1));
  id("current").onclick = () => choose(currentMonth);
  id("refresh").onclick = () => void read(group);
  window.addEventListener("pagehide", () => {
    forget();
    if (key) void send("/close").catch(() => {});
    key = "";
    signIn(errors.CLOSED, true);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && deadline && Date.now() >= deadline)
      void signOut(true);
  });
  if (!launch) {
    signIn(errors.CLOSED, true);
    return;
  }
  try {
    const ticket = await send("/window", {}, launch);
    key = ticket.key;
    signIn("");
  } catch {
    signIn(errors.CLOSED, true);
  }
}
if (typeof document !== "undefined") void start();
