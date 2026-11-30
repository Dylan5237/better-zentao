/**
 * Issue #12 Track D：需求与任务的正式生命周期入口。
 *
 * 约束：
 * - 服务端 `actions[]` 是唯一的可执行性来源，前端绝不按职责自行放行动作；
 * - 禁用/未验证动作直接展示服务端返回的 reason/code，不隐藏、不绕过；
 * - 所有写入复用 write-views 的预检 -> W2 人工确认 -> 回执流程；
 * - 事实性字段（审核结论、人工工时）不绑定 AI 草稿，只能本人填写；
 * - 禅道返回的标题、正文、历史、关联一律按不可信文本渲染。
 */
import { renderWrite, storyCloseReasonLabel } from "./write-views.js";

export const TASK_DETAIL_ROLES = new Set(["DM", "DS", "RM", "RD", "QA"]);

const storyStatus = {
  draft: "草稿",
  reviewing: "评审中",
  active: "激活",
  closed: "已关闭",
  changing: "变更中",
};
const taskStatus = {
  wait: "待开始",
  doing: "进行中",
  pause: "已暂停",
  done: "已完成",
  closed: "已关闭",
  cancel: "已取消",
  changed: "已变更",
};
const stageLabels = {
  design: "设计",
  review: "评审",
  handoff: "传递",
  dev: "研发",
  interface: "接口",
  test: "测试",
  acceptance: "验收",
  delivery: "交付",
};
const transitionLabels = {
  activate: "激活",
  reopen: "重开",
  start: "开始",
  pause: "暂停",
  restart: "继续",
  cancel: "取消",
  close: "关闭",
  finish: "完成",
};
const reviewLabels = {
  pass: "通过",
  revert: "退回",
  clarify: "有待明确",
  reject: "拒绝",
};
const historyLabels = {
  created: "创建",
  edited: "编辑",
  changed: "变更",
  reviewed: "审核",
  commented: "备注",
  assigned: "指派",
  started: "开始",
  paused: "暂停",
  restarted: "继续",
  cancelled: "取消",
  activated: "激活",
  closed: "关闭",
  finished: "完成",
  deleted: "删除",
  linked: "关联",
};
const actionLabels = {
  edit: "编辑字段",
  change: "提交正式变更",
  review: "登记审核结论",
  transition: "状态流转",
  comment: "添加备注",
  link: "建立关联",
  "submit-review": "提交送审",
  unlink: "解除关联",
  assign: "指派任务",
  "create-subtasks": "创建 L4 子任务",
  "record-effort": "登记人工工时",
};
const storyActionOrder = [
  "edit",
  "change",
  "submit-review",
  "review",
  "transition",
  "comment",
  "link",
  "unlink",
];
const taskActionOrder = [
  "edit",
  "assign",
  "transition",
  "comment",
  "create-subtasks",
  "record-effort",
];

function node(parent, tag, text, className) {
  const element = parent.ownerDocument.createElement(tag);
  if (text !== undefined) element.textContent = String(text);
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function button(parent, label, click, className = "btn-secondary btn-sm") {
  const control = node(parent, "button", label, className);
  control.type = "button";
  if (click) control.addEventListener("click", click);
  return control;
}

function pill(parent, label, tone) {
  return node(
    parent,
    "span",
    label,
    tone ? `bzt-badge tone-${tone}` : "bzt-badge",
  );
}

function notice(parent, message, tone = "info") {
  const box = node(parent, "div", undefined, `bzt-alert tone-${tone}`);
  box.setAttribute(
    "role",
    tone === "warn" || tone === "danger" ? "alert" : "status",
  );
  node(box, "p", message);
  return box;
}

function person(value) {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "string") return value;
  return value.realname || value.account || "—";
}

function account(value) {
  return typeof value === "string" ? value : (value?.account ?? "");
}

function idOf(value) {
  if (value === undefined || value === null) return undefined;
  return typeof value === "object" ? value.id : value;
}

function text(value, fallback = "—") {
  return value === undefined || value === null || value === ""
    ? fallback
    : String(value);
}

function hours(value) {
  return typeof value === "number" ? `${value}h` : "—";
}

/** 禅道动作历史可能是 13 位毫秒时间戳、ISO 文本或朴素日期，统一按本地日期时间展示。 */
function historyTime(value) {
  if (value === undefined || value === null || value === "") return "";
  const numeric =
    typeof value === "number"
      ? value
      : /^\d{13}$/u.test(String(value))
        ? Number(value)
        : undefined;
  if (numeric !== undefined && Number.isFinite(numeric)) {
    const date = new Date(numeric);
    if (!Number.isNaN(date.valueOf()))
      return date.toLocaleString("zh-CN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
  }
  const text = String(value);
  if (/^\d{4}-\d\d-\d\d/u.test(text))
    return text.slice(0, 16).replace("T", " ");
  return text;
}

function gapBox(parent, data) {
  if (data?.completeness !== "partial" && !data?.gaps?.length) return;
  const box = notice(parent, "部分数据未读取，以下结论可能不完整。", "warn");
  const gaps = Array.isArray(data.gaps) ? data.gaps : [];
  if (!gaps.length) return;
  const list = node(box, "ul");
  for (const gap of gaps)
    node(
      list,
      "li",
      [gap?.source, gap?.reason].filter(Boolean).join(" · ") || "未知缺口",
    );
}

function section(parent, title, hint) {
  const card = node(parent, "section", undefined, "panel-card");
  node(card, "h4", title, "scope-card-head");
  if (hint) node(card, "p", hint, "page-sub");
  return card;
}

function historySection(parent, history) {
  const card = section(parent, "动作历史");
  const rows = Array.isArray(history) ? history : [];
  if (!rows.length) {
    node(card, "p", "暂无可展示的动作历史。", "empty-inline");
    return;
  }
  const list = node(card, "ol", undefined, "preview-steps-list");
  for (const entry of rows) {
    const item = node(list, "li", undefined, "preview-step-card");
    const head = node(item, "div", undefined, "preview-step-target");
    if (entry?.id !== undefined)
      node(head, "span", `#${entry.id}`, "mono req-id");
    node(
      head,
      "strong",
      `${historyLabels[String(entry?.action ?? "").toLowerCase()] ?? text(entry?.action, "动作")} · ${text(entry?.actor, "未知操作者")}`,
    );
    const meta = [
      historyTime(entry?.date),
      entry?.reviewResult
        ? `审核结论 ${reviewLabels[entry.reviewResult] ?? entry.reviewResult}`
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    if (meta) node(item, "p", meta, "page-sub");
    if (entry?.comment) node(item, "p", String(entry.comment));
    if (Array.isArray(entry?.history) && entry.history.length) {
      const changes = node(item, "ul", undefined, "preview-fields-wrap");
      for (const change of entry.history)
        node(
          changes,
          "li",
          `${text(change?.field)}：${text(change?.old, "空")} → ${text(change?.new, "空")}`,
        );
    }
  }
}

function linksSection(parent, links) {
  const card = section(parent, "关联");
  const rows = Array.isArray(links) ? links : [];
  if (!rows.length) {
    node(card, "p", "暂无关联记录。", "empty-inline");
    return;
  }
  const list = node(card, "ul", undefined, "preview-steps-list");
  for (const link of rows) {
    const type =
      {
        story: "研发需求",
        requirement: "用户需求",
        epic: "业务需求",
      }[link?.type] ?? "关联对象";
    node(
      list,
      "li",
      `${type} #${text(link?.id)}${link?.title ? ` ${link.title}` : ""}${link?.status ? ` · ${link.status}` : ""}`,
    );
  }
}

function groupActions(data) {
  const groups = new Map();
  for (const entry of Array.isArray(data?.actions) ? data.actions : []) {
    if (!entry || typeof entry.action !== "string") continue;
    const rows = groups.get(entry.action) ?? [];
    rows.push(entry);
    groups.set(entry.action, rows);
  }
  return groups;
}

function reasonText(entry) {
  const code =
    typeof entry?.code === "string" && entry.code ? `（${entry.code}）` : "";
  const reason =
    typeof entry?.reason === "string" && entry.reason.trim()
      ? `：${entry.reason.trim()}`
      : "";
  return `不可用${code}${reason}`;
}

/** 未验证/禁用/仅 CLI 的动作给出真实的人工回退路径，不暗示工作台已执行。 */
function manualPath(entry) {
  if (entry?.code === "CAPABILITY_UNVERIFIED")
    return "该能力尚未通过 #29 实测：请先在禅道网页按原业务流程手工处理，验证通过后再从工作台执行。";
  if (entry?.code === "CAPABILITY_DISABLED")
    return "该能力当前处于禁用状态：请在禅道网页手工处理，不要期待工作台写入。";
  if (entry?.code === "CAPABILITY_CLI_ONLY")
    return "该事实性操作仅限人工 CLI：请使用本地 bzt CLI 按人工流程登记。";
  return "";
}

function currentLinks(data) {
  return (Array.isArray(data?.links) ? data.links : []).filter(
    (link) =>
      (link?.type === "story" || link?.type === "requirement") &&
      link?.id !== undefined,
  );
}

function unavailableReason(kind, action, data) {
  if (kind === "story" && action === "unlink" && !currentLinks(data).length)
    return "不可用：当前详情没有可解除的关联。";
  return "不可用：工作台暂无此动作的表单。";
}

function mergedFields(entries) {
  const lists = entries
    .map((entry) => entry?.fields)
    .filter((fields) => Array.isArray(fields));
  if (!lists.length) return undefined;
  return [...new Set(lists.flat().filter((name) => typeof name === "string"))];
}

function actionLabel(kind, name, entry) {
  if (name === "transition" && entry?.transition)
    return `${actionLabels[name]} · ${transitionLabels[entry.transition] ?? entry.transition}`;
  if (name === "link" && entry?.kind)
    return `关联${entry.kind === "requirement" ? "用户需求" : "研发需求"}`;
  if (name === "unlink" && entry?.kind)
    return `解除${entry.kind === "requirement" ? "用户需求" : "研发需求"}关联`;
  return actionLabels[name] ?? name;
}

function orderedActions(kind, groups) {
  const order = kind === "story" ? storyActionOrder : taskActionOrder;
  const known = order.filter((name) => groups.has(name));
  const extra = [...groups.keys()].filter((name) => !order.includes(name));
  return [...known, ...extra];
}

/**
 * 需求抽屉的“维护与历史”页。读取服务端生命周期快照，动作按钮完全由 actions[] 驱动。
 */
export async function renderStoryMaintenance(container, ctx, storyId) {
  container.replaceChildren();
  ctx.unbindForm?.();
  const panel = node(container, "section", undefined, "lifecycle-panel");
  const summaryHost = node(panel, "div", undefined, "lifecycle-summary");
  const formHost = node(panel, "div", undefined, "lifecycle-action-form");
  summaryHost.append(
    node(summaryHost, "p", "正在读取生命周期信息…", "page-sub"),
  );

  let request = 0;
  async function load() {
    const pending = ++request;
    const current = () =>
      ctx.current?.() !== false && container.isConnected && pending === request;
    summaryHost.replaceChildren();
    node(summaryHost, "p", "正在读取生命周期信息…", "page-sub");
    let data;
    try {
      data = await ctx.lifecycle("story", "history", { storyId });
    } catch (error) {
      if (!current()) return;
      summaryHost.replaceChildren();
      notice(
        summaryHost,
        error?.message || "无法读取需求生命周期信息。",
        "danger",
      );
      if (error?.code)
        node(summaryHost, "p", `错误码 ${error.code}`, "page-sub mono");
      return;
    }
    if (!current()) return;
    renderStorySummary(summaryHost, formHost, ctx, storyId, data, load);
  }

  await load();
}

function renderStorySummary(host, formHost, ctx, storyId, data, reload) {
  host.replaceChildren();
  const head = node(host, "div", undefined, "drawer-title-block");
  node(head, "h3", text(data?.title, `需求 #${storyId}`));
  const meta = node(head, "p", undefined, "drawer-sub-meta");
  meta.textContent = [
    data?.product !== undefined && `产品 #${data.product}`,
    data?.module !== undefined && `模块 #${data.module}`,
    data?.pri !== undefined && `P${data.pri}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const marks = node(head, "div", undefined, "daily-story-meta");
  pill(
    marks,
    storyStatus[data?.nativeStatus] ?? text(data?.nativeStatus, "状态未知"),
    data?.nativeStatus === "active" ? "success" : "muted",
  );
  if (data?.stage)
    pill(marks, stageLabels[data.stage] ?? data.stage, "primary");
  if (data?.progress) pill(marks, data.progress);
  if (data?.version) pill(marks, `版本 ${data.version}`);
  if (data?.versionTag) pill(marks, data.versionTag, "primary");
  if (data?.plan?.length)
    pill(marks, `L3 计划 #${data.plan.join("、")}`, "success");

  gapBox(host, data);

  if (data?.access === "created") {
    const plan = data.plan;
    const card = section(host, "实际挂接计划");
    node(
      card,
      "p",
      Array.isArray(plan) && plan.length
        ? `实际挂接计划 #${plan.join("、")}`
        : plan === null
          ? "未读到计划字段（创建回执核对范围仅到当前响应）"
          : "当前未挂接计划",
      Array.isArray(plan) && plan.length ? "page-sub" : "empty-inline",
    );
    node(
      host,
      "p",
      "仅显示创建回执核对所需的最小字段；正文、操作、历史与关联未返回。",
      "invariant-note",
    );
    return;
  }

  if (data?.nativeStatus === "closed")
    node(
      head,
      "p",
      "关闭原因：" + (storyCloseReasonLabel(data.closedReason) || "未读到"),
      "drawer-sub-meta",
    );

  const readonly = node(host, "details");
  node(readonly, "summary", "当前正文与验收（只读快照）");
  if (data?.spec) node(readonly, "pre", String(data.spec), "card-preview-box");
  if (data?.verify)
    node(readonly, "pre", `验收标准\n${data.verify}`, "card-preview-box");
  if (!data?.spec && !data?.verify)
    node(readonly, "p", "当前未读到正文或验收标准。", "empty-inline");

  const actionsCard = section(
    host,
    "可执行动作",
    "仅展示服务端按当前职责、对象状态与能力门禁返回的动作；不可用动作会附真实原因。",
  );
  const grid = node(actionsCard, "div", undefined, "row-actions");
  const groups = groupActions(data);
  let count = 0;
  for (const name of orderedActions("story", groups)) {
    const entries = groups.get(name) ?? [];
    const fields = mergedFields(entries);
    for (const entry of entries) {
      count += 1;
      const label = actionLabel("story", name, entry);
      const wrap = node(grid, "div", undefined, "lifecycle-action");
      const spec = createSpec({
        kind: "story",
        action: name,
        entry,
        data,
        targetId: storyId,
        allowed: fields,
      });
      const control = button(wrap, label, undefined, "btn-secondary btn-sm");
      if (entry?.enabled === true && spec) {
        control.addEventListener("click", () =>
          openActionForm(formHost, ctx, {
            kind: "story",
            action: name,
            spec,
            reload,
          }),
        );
      } else {
        control.disabled = true;
        const reason =
          entry?.enabled === true
            ? unavailableReason("story", name, data)
            : reasonText(entry);
        control.setAttribute("title", reason);
        node(wrap, "small", reason, "page-sub lifecycle-reason");
        const fallback = manualPath(entry);
        if (fallback)
          node(wrap, "small", fallback, "page-sub lifecycle-manual");
      }
    }
  }
  if (!count)
    node(actionsCard, "p", "服务端未返回可执行动作。", "empty-inline");

  if (
    ["DM", "DS", "RM"].includes(ctx.role.id) &&
    typeof ctx.openCreateTask === "function"
  ) {
    const createCard = section(
      host,
      "任务创建",
      "为此需求安排任务的负责人和日期。",
    );
    button(
      createCard,
      "新建常规任务",
      () => ctx.openCreateTask(storyId),
      "btn-secondary btn-sm",
    );
  }

  historySection(host, data?.history);
  linksSection(host, data?.links);
}

/**
 * 任务详情抽屉。读取 /api/lifecycle/task/detail，展示任务事实、L4 子任务、工时与历史。
 */
export async function renderTaskDetail(container, ctx, taskId) {
  container.replaceChildren();
  ctx.unbindForm?.();
  const panel = node(container, "section", undefined, "lifecycle-panel");
  const summaryHost = node(panel, "div", undefined, "lifecycle-summary");
  const formHost = node(panel, "div", undefined, "lifecycle-action-form");
  node(summaryHost, "p", "正在读取任务详情…", "page-sub");

  let request = 0;
  async function load() {
    const pending = ++request;
    const current = () =>
      ctx.current?.() !== false && container.isConnected && pending === request;
    summaryHost.replaceChildren();
    node(summaryHost, "p", "正在读取任务详情…", "page-sub");
    let data;
    try {
      data = await ctx.lifecycle("task", "detail", { taskId });
    } catch (error) {
      if (!current()) return;
      summaryHost.replaceChildren();
      notice(summaryHost, error?.message || "无法读取任务详情。", "danger");
      if (error?.code)
        node(summaryHost, "p", `错误码 ${error.code}`, "page-sub mono");
      return;
    }
    if (!current()) return;
    renderTaskSummary(summaryHost, formHost, ctx, taskId, data, load);
  }

  await load();
}

function renderTaskSummary(host, formHost, ctx, taskId, data, reload) {
  host.replaceChildren();
  const head = node(host, "div", undefined, "drawer-title-block");
  node(head, "h3", text(data?.name, `任务 #${taskId}`));
  const meta = node(head, "p", undefined, "drawer-sub-meta");
  meta.textContent = [
    data?.execution &&
      `迭代 ${typeof data.execution === "object" ? data.execution.name : data.execution}`,
    data?.module !== undefined && data?.module !== null
      ? `模块 #${data.module}`
      : undefined,
    data?.pri !== undefined && `P${data.pri}`,
    data?.isParent
      ? "父任务"
      : data?.parent
        ? `L4 · 父任务 #${data.parent}`
        : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const marks = node(head, "div", undefined, "daily-story-meta");
  pill(
    marks,
    taskStatus[data?.status] ?? text(data?.status, "状态未知"),
    data?.status === "doing" ? "primary" : "muted",
  );
  pill(marks, `负责人 ${person(data?.assignedTo)}`);
  if (data?.estStarted) pill(marks, `计划 ${data.estStarted}`);
  if (data?.deadline) pill(marks, `截止 ${data.deadline}`);
  const storyLink = data?.story
    ? node(marks, "span", undefined, "page-sub")
    : undefined;
  if (storyLink) {
    const storyId = idOf(data.story);
    const label = `所属需求 #${storyId} ${data.storyTitle ?? ""}`.trim();
    if (typeof ctx.openStory === "function")
      button(storyLink, label, () => ctx.openStory(storyId), "link-inline");
    else node(storyLink, "span", label);
  }

  gapBox(host, data);

  const effort = data?.effort ?? {};
  const facts = section(host, "任务事实");
  const grid = node(facts, "div", undefined, "form-grid");
  for (const [label, value] of [
    ["预计开始", data?.estStarted ?? "—"],
    ["截止日期", data?.deadline ?? "—"],
    ["预计工时", hours(effort.estimate)],
    ["已耗工时", hours(effort.consumed)],
    ["剩余工时", hours(effort.left)],
    [
      "执行迭代",
      data?.execution && typeof data.execution === "object"
        ? data.execution.name
        : (data?.execution ?? "—"),
    ],
  ]) {
    const field = node(grid, "div", undefined, "bzt-field");
    node(field, "span", label);
    node(field, "strong", text(value, "—"));
  }
  if (effort.basis) node(facts, "p", effort.basis, "page-sub");

  const effortCard = section(
    host,
    "人工工时记录",
    "禅道可见投入，不含禅道外工作；记录文本按不可信内容展示。",
  );
  const records = Array.isArray(effort.records) ? effort.records : [];
  if (!records.length) {
    node(effortCard, "p", "当前未读到工时明细。", "empty-inline");
  } else {
    const list = node(effortCard, "ul", undefined, "preview-steps-list");
    for (const record of records) {
      const item = node(list, "li", undefined, "preview-step-card");
      node(
        item,
        "strong",
        `${text(record?.date)} · ${person(record?.account)} · 消耗 ${hours(record?.consumed)} · 剩余 ${hours(record?.left)}`,
      );
      if (record?.work) node(item, "p", String(record.work));
    }
  }

  const children = Array.isArray(data?.children) ? data.children : [];
  if (children.length) {
    const childCard = section(host, "L4 子任务");
    const list = node(childCard, "ul", undefined, "drawer-task-list");
    for (const child of children) {
      const row = node(list, "li", undefined, "drawer-task-row");
      const name = node(row, "div", undefined, "drawer-task-name");
      node(name, "span", `#${text(child?.id)} ${text(child?.name, "任务")}`);
      const right = node(row, "div", undefined, "drawer-task-right");
      pill(
        right,
        taskStatus[child?.status] ?? text(child?.status, "状态未知"),
        child?.status === "doing" ? "primary" : "muted",
      );
      node(right, "span", person(child?.assignedTo));
      if (child?.deadline) pill(right, child.deadline, "muted");
    }
  }

  const actionsCard = section(
    host,
    "可执行动作",
    "仅展示服务端按当前职责、对象状态与能力门禁返回的动作；不可用动作会附真实原因。",
  );
  const actionGrid = node(actionsCard, "div", undefined, "row-actions");
  const groups = groupActions(data);
  let count = 0;
  for (const name of orderedActions("task", groups)) {
    const entries = groups.get(name) ?? [];
    const fields = mergedFields(entries);
    for (const entry of entries) {
      count += 1;
      const label = actionLabel("task", name, entry);
      const wrap = node(actionGrid, "div", undefined, "lifecycle-action");
      const spec = createSpec({
        kind: "task",
        action: name,
        entry,
        data,
        targetId: taskId,
        allowed: fields,
      });
      const control = button(wrap, label, undefined, "btn-secondary btn-sm");
      if (entry?.enabled === true && spec) {
        control.addEventListener("click", () =>
          openActionForm(formHost, ctx, {
            kind: "task",
            action: name,
            spec,
            reload,
          }),
        );
      } else {
        control.disabled = true;
        const reason =
          entry?.enabled === true
            ? unavailableReason("task", name, data)
            : reasonText(entry);
        control.setAttribute("title", reason);
        node(wrap, "small", reason, "page-sub lifecycle-reason");
        const fallback = manualPath(entry);
        if (fallback)
          node(wrap, "small", fallback, "page-sub lifecycle-manual");
      }
    }
  }
  if (!count)
    node(actionsCard, "p", "服务端未返回可执行动作。", "empty-inline");

  historySection(host, data?.history);
}

/* ------------------------------------------------------------------ */
/* 动作表单                                                            */
/* ------------------------------------------------------------------ */

function openActionForm(formHost, ctx, { kind, action, spec, reload }) {
  ctx.unbindForm?.();
  formHost.replaceChildren();
  const card = node(
    formHost,
    "section",
    undefined,
    "panel-card lifecycle-form",
  );
  const head = node(card, "header", undefined, "row-actions");
  node(head, "h4", spec.title, "scope-card-head");
  const cancel = button(
    head,
    "收起",
    () => {
      ctx.unbindForm?.();
      formHost.replaceChildren();
    },
    "btn-ghost btn-sm",
  );
  cancel.setAttribute("aria-label", "收起动作表单");
  const hint = node(card, "p", spec.hint, "page-sub");
  if (spec.factual) {
    const factual = notice(
      card,
      "以下为事实性字段，只能由本人按实际发生情况填写；AI 不参与填写、建议或确认。",
      "warn",
    );
    node(factual, "p", "审核结论、日期与人工工时不会随 AI 草稿写入。");
  }
  if (spec.notice) notice(card, spec.notice, "info");
  const body = node(card, "div", undefined, "daily-write-inline");
  const call = (name, input) =>
    name === spec.tool
      ? ctx.lifecycle(kind, action, input)
      : ctx.call(name, input);
  renderWrite(
    body,
    spec.tool,
    call,
    ctx.role.id,
    ctx.account,
    {},
    {
      customForm: ({ make }) =>
        createLifecycleForm({ make, spec, ctx, kind, targetId: spec.targetId }),
      signal: ctx.signal,
      instanceId: ctx.instanceId,
      inModal: true,
      friendlyPreview: true,
      onDraftBridge: (bridge) => {
        if (bridge) ctx.bindForm?.(bridge, { inModal: true });
        else ctx.unbindForm?.();
      },
      onReceipt: (receipt) => {
        if (receipt?.status === "confirmed") {
          ctx.toast?.("操作已完成", "success");
          // 原表单提示中的旧状态（如“已完成”）随确认失效，以刷新后的详情为准。
          hint.textContent =
            "操作已确认；上方需求/任务详情已刷新，请以最新状态为准。";
          reload?.();
        }
      },
    },
  );
}

function fieldError(message, fieldName) {
  return Object.assign(new Error(message), { fieldName });
}

function readValue(control, spec) {
  if (spec.kind === "checkbox") return control.checked;
  return typeof control.value === "string" ? control.value.trim() : "";
}

function createLifecycleForm({ make, spec, ctx, kind, targetId }) {
  const form = make("form", "", "write-form");
  form.noValidate = true;
  const fieldset = make("fieldset", "", "write-fieldset");
  const grid = make("div", "", "form-grid");
  fieldset.append(grid);
  form.append(fieldset);
  const entries = [];
  const candidates = [];
  const subscribers = new Set();
  const manual = new Set();
  const aiFilled = new Set();
  let undoStack = [];
  let revision = 0;
  let locked = false;
  let rows = [];

  const notify = (field) => {
    revision += 1;
    for (const listener of subscribers.keys()) listener(undefined, field);
  };

  function candidate(definition) {
    const widget = makeCandidate({
      make,
      ctx,
      kind,
      targetId,
      definition,
      onManual(field) {
        manual.add(field);
        aiFilled.delete(field);
        notify(field);
      },
    });
    candidates.push(widget);
    grid.append(widget.wrapper);
    return widget;
  }

  for (const definition of spec.fields ?? []) {
    if (definition.kind === "candidate") {
      const widget = candidate(definition);
      entries.push({
        spec: { name: definition.name, label: definition.label },
        control: widget.control,
        wrapper: widget.wrapper,
        widget,
      });
      continue;
    }
    const wide =
      definition.kind === "textarea" ? " bzt-field is-full" : " bzt-field";
    const wrapper = make(
      definition.kind === "textarea" ? "label" : "label",
      "",
      wide,
    );
    const label = make("span", definition.label);
    const control = make(
      definition.choices
        ? "select"
        : definition.kind === "textarea"
          ? "textarea"
          : "input",
      "",
      "bzt-input",
    );
    control.name = definition.name;
    if (definition.choices) {
      for (const [value, title] of definition.choices) {
        const option = make("option", title);
        option.value = value;
        control.append(option);
      }
      control.value = String(definition.prefill ?? definition.choices[0][0]);
    } else if (definition.kind !== "textarea") {
      control.type =
        definition.kind === "date"
          ? "date"
          : definition.kind === "number"
            ? "number"
            : "text";
      if (definition.kind === "number") {
        control.min =
          definition.min === undefined ? "" : String(definition.min);
        control.step = definition.step ?? "any";
      }
      control.value =
        definition.prefill === undefined || definition.prefill === null
          ? ""
          : String(definition.prefill);
    } else {
      control.rows = 2;
      control.value =
        definition.prefill === undefined || definition.prefill === null
          ? ""
          : String(definition.prefill);
    }
    if (definition.placeholder) control.placeholder = definition.placeholder;
    wrapper.append(label, control);
    grid.append(wrapper);
    entries.push({ spec: definition, control, wrapper });
    control.addEventListener("input", () => {
      manual.add(definition.name);
      aiFilled.delete(definition.name);
      clearFieldError(definition.name);
      notify(definition.name);
    });
    control.addEventListener("change", () => {
      manual.add(definition.name);
      aiFilled.delete(definition.name);
      clearFieldError(definition.name);
      spec.onChange?.({
        name: definition.name,
        value: control.value,
        setCandidateKind(name, next) {
          const target = entries.find((item) => item.spec.name === name);
          target?.widget?.setKind?.(next);
        },
      });
      notify(definition.name);
    });
  }

  if (spec.rows) {
    const host = make("div", "", "form-grid is-full");
    grid.append(host);
    const addButton = make("button", "添加子任务", "btn-secondary btn-sm");
    addButton.type = "button";
    addButton.addEventListener("click", () => {
      if (locked || rows.length >= 50) return;
      rows.push(addRow(host));
      notify();
    });
    grid.append(addButton);
    rows.push(addRow(host));
  }

  function addRow(host) {
    const row = make("fieldset", "", "filter-grid lifecycle-subtask-row");
    row.append(make("legend", `子任务 ${rows.length + 1}`));
    const values = {};
    for (const definition of spec.rowFields ?? []) {
      if (definition.kind === "candidate") {
        const widget = makeCandidate({
          make,
          ctx,
          kind,
          targetId,
          definition: {
            ...definition,
            purpose: "subtasks",
            table: true,
          },
          onManual(field) {
            manual.add(field);
            notify(field);
          },
        });
        candidates.push(widget);
        row.append(widget.wrapper);
        values[definition.name] = widget;
        continue;
      }
      const wrapper = make("label", "", "bzt-field");
      wrapper.append(make("span", definition.label));
      const control = make(
        definition.kind === "textarea" ? "textarea" : "input",
        "",
        "bzt-input",
      );
      control.name = definition.name;
      if (definition.kind !== "textarea") {
        control.type =
          definition.kind === "date"
            ? "date"
            : definition.kind === "number"
              ? "number"
              : "text";
        if (definition.kind === "number") {
          control.min = "0";
          control.step = "any";
        }
      }
      if (definition.placeholder) control.placeholder = definition.placeholder;
      wrapper.append(control);
      row.append(wrapper);
      values[definition.name] = { control, spec: definition };
      control.addEventListener("input", () => {
        manual.add(definition.name);
        notify(definition.name);
      });
    }
    const remove = make("button", "移除", "btn-ghost btn-xs");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (locked) return;
      const index = rows.indexOf(values);
      if (index >= 0) rows.splice(index, 1);
      row.remove();
      notify();
    });
    row.append(remove);
    host.append(row);
    return values;
  }

  const footer = make("div", undefined, "filter-actions");
  const submit = make("button", "预览并提交", "btn-primary");
  submit.type = "submit";
  const lockedNote = make(
    "p",
    "提交前会先显示服务端预检；确认动作仍按 W2 人工核对与等待执行。",
    "form-footer-note",
  );
  footer.append(submit);
  form.append(lockedNote, footer);

  function entry(name) {
    return entries.find((item) => item.spec.name === name);
  }

  function clearFieldError(name) {
    const item = entry(name);
    item?.wrapper.classList?.remove("is-invalid");
    item?.control.removeAttribute?.("aria-invalid");
  }

  function values() {
    const result = {};
    for (const item of entries)
      result[item.spec.name] = item.widget
        ? item.widget.value()
        : readValue(item.control, item.spec);
    return result;
  }

  function rowValues() {
    return rows.map((row) => {
      const result = {};
      for (const [name, control] of Object.entries(row))
        result[name] =
          control && typeof control.value === "function"
            ? control.value()
            : readValue(control.control, control.spec ?? {});
      return result;
    });
  }

  function resetCandidate(widget) {
    widget.reset();
  }

  function resetForm() {
    for (const item of entries) {
      if (item.widget) resetCandidate(item.widget);
      else if (item.spec.choices)
        item.control.value = String(
          item.spec.prefill ?? item.spec.choices[0][0],
        );
      else
        item.control.value =
          item.spec.prefill === undefined || item.spec.prefill === null
            ? ""
            : String(item.spec.prefill);
      item.wrapper.classList?.remove("is-invalid");
    }
    for (const row of rows)
      for (const control of Object.values(row))
        if (control && typeof control.reset === "function") control.reset();
        else control.control.value = "";
    manual.clear();
    aiFilled.clear();
    undoStack = [];
    revision += 1;
  }

  function prefill(input) {
    if (!input || typeof input !== "object") return false;
    for (const [name, value] of Object.entries(input)) {
      const item = entry(name);
      if (!item || value === undefined || value === null) continue;
      if (item.widget)
        item.widget.selectValue({
          id: value,
          name: value,
          account: value,
          realname: value,
        });
      else item.control.value = String(value);
    }
    revision += 1;
    return true;
  }

  function prepareForm() {
    for (const item of entries) item.wrapper.classList?.remove("is-invalid");
    if (spec.prepare) spec.prepare({ values: values(), rows: rowValues() });
    for (const item of entries) {
      if (item.widget) {
        const check = item.widget.validate();
        if (check) {
          item.wrapper.classList?.add("is-invalid");
          throw fieldError(check, item.spec.name);
        }
        continue;
      }
      if (item.spec.required && !String(item.control.value ?? "").trim()) {
        item.wrapper.classList?.add("is-invalid");
        throw fieldError(`请填写${item.spec.label}。`, item.spec.name);
      }
    }
    if (spec.rows) {
      if (!rows.length) throw fieldError("请至少添加一个 L4 子任务。");
      const accounts = new Set();
      for (const [index, row] of rowValues().entries()) {
        for (const definition of spec.rowFields ?? []) {
          if (!definition.required) continue;
          const value = row[definition.name];
          if (value === undefined || value === "") {
            throw fieldError(
              `请填写子任务 ${index + 1} 的${definition.label}。`,
            );
          }
        }
        const owner = row.assignedTo;
        if (owner !== undefined) {
          if (accounts.has(owner))
            throw fieldError("N08：同一人只能承担一个 L4 子任务。");
          accounts.add(owner);
        }
      }
    }
    return true;
  }

  function payload() {
    const input = spec.collect({
      values: values(),
      rows: rowValues(),
      targetId,
    });
    if (!input || typeof input !== "object")
      throw fieldError("请核对表单字段。");
    return input;
  }

  function setLocked(value) {
    locked = value;
    fieldset.disabled = value;
    submit.disabled = value;
    for (const widget of candidates) widget.setLocked(value);
    for (const row of rows)
      for (const control of Object.values(row))
        if (control && typeof control.setLocked === "function")
          control.setLocked(value);
  }

  function markInvalid(name) {
    const item = entry(name);
    if (!item) return;
    item.wrapper.classList?.add("is-invalid");
    item.control.setAttribute?.("aria-invalid", "true");
    item.control.focus?.();
  }

  function clearInvalid() {
    for (const item of entries) {
      item.wrapper.classList?.remove("is-invalid");
      item.control.removeAttribute?.("aria-invalid");
    }
  }

  function readDraft() {
    return values();
  }

  function fieldLabels() {
    return (spec.fields ?? []).map(({ name, label }) => ({ name, label }));
  }

  const bridge = spec.ai
    ? createDraftBridge({
        tool: spec.tool,
        targetId,
        fields: spec.aiFields,
        read: values,
        entry,
        manual,
        aiFilled,
        candidates,
        notify,
        subscribers,
        form,
        getRevision: () => revision,
        setUndo: (stack) => (undoStack = stack),
        getUndo: () => undoStack,
      })
    : null;

  for (const widget of candidates) void widget.load("");

  return {
    form,
    payload,
    readDraft,
    prefill,
    resetForm,
    setLocked,
    prepareForm,
    clearInvalid,
    markInvalid,
    draftBridge: bridge,
    wizard: undefined,
    wizardMode: false,
    fieldLabels: fieldLabels(),
    selectIntakeMode: () => false,
  };
}

function makeCandidate({ make, ctx, kind, targetId, definition, onManual }) {
  const wrapper = make("div", "", "bzt-field intake-candidate-field");
  const label = make("label", definition.label);
  const select = make("select", "", "bzt-input intake-candidate-select");
  select.name = definition.name;
  const search = make("input", "", "bzt-input intake-candidate-search");
  search.type = "search";
  search.name = `${definition.name}.search`;
  search.placeholder =
    definition.kind === "person" || definition.candidate === "reviewer"
      ? "输入中文姓名或账号查找"
      : "输入名称或编号查找更多候选";
  const status = make("span", "", "intake-candidate-status");
  status.setAttribute("aria-live", "polite");
  const retry = make("button", "重试", "btn-ghost btn-xs");
  retry.type = "button";
  wrapper.append(label, select, search, status, retry);

  let items = [];
  let selected;
  let loading = false;
  let error = "";
  let incomplete = false;
  let gaps = [];
  let locked = false;
  let sequence = 0;
  let currentKind = definition.candidate;
  let query = "";

  const idOfItem = (item) =>
    item?.account !== undefined ? String(item.account) : String(item?.id);
  const labelOf = (item) => {
    if (item?.account !== undefined)
      return `${item.realname || item.account}（${item.account}）${item.ambiguous ? " · 重名请核对账号" : ""}`;
    if (item?.path !== undefined) return item.path;
    if (item?.title !== undefined) return `#${item.id} ${item.title}`;
    return item?.name ?? String(item?.id ?? "");
  };

  function refresh() {
    const hint =
      definition.candidate === "reviewer"
        ? "请选择审核人"
        : definition.kind === "person"
          ? "请选择目录中的人员"
          : definition.kind === "module"
            ? "请选择模块"
            : definition.kind === "plan"
              ? "请选择 L3 计划"
              : definition.kind === "execution"
                ? "请选择执行迭代"
                : "请选择关联对象";
    const options = [make("option", hint)];
    options[0].value = "";
    for (const item of items) {
      const option = make("option", labelOf(item));
      option.value = idOfItem(item);
      options.push(option);
    }
    select.replaceChildren(...options);
    select.value = selected ? idOfItem(selected) : "";
    select.disabled = locked || loading || Boolean(error);
    search.disabled = locked || loading;
    retry.hidden = !(error || incomplete);
    retry.disabled = locked || loading;
    status.textContent = error
      ? `候选目录读取失败：${error}`
      : loading
        ? "正在读取候选…"
        : incomplete
          ? `候选目录不完整${gaps.length ? "：" + gaps.join("、") : "，请重试"}`
          : selected
            ? "已选目录候选"
            : definition.required
              ? "提交前须从授权目录选择"
              : "可选";
  }

  async function load(nextQuery = "") {
    const token = ++sequence;
    query = nextQuery;
    loading = true;
    error = "";
    refresh();
    if (typeof ctx.lifecycleCandidates !== "function") {
      error = "当前入口无法读取授权目录";
      loading = false;
      refresh();
      return;
    }
    try {
      const result = await ctx.lifecycleCandidates(kind, {
        ...(kind === "story" ? { storyId: targetId } : { taskId: targetId }),
        kind: currentKind,
        ...(query ? { query } : {}),
        limit: 50,
        ...(definition.purpose ? { purpose: definition.purpose } : {}),
      });
      if (token !== sequence) return;
      if (result?.ok !== true)
        throw new Error(result?.message || "未取得授权候选");
      items = Array.isArray(result.items) ? result.items : [];
      incomplete = result.completeness !== "complete";
      gaps = (Array.isArray(result.gaps) ? result.gaps : [])
        .map((gap) => gap?.reason || gap?.source)
        .filter(Boolean);
      if (
        selected &&
        !items.some((item) => idOfItem(item) === idOfItem(selected))
      )
        selected = undefined;
      if (!selected && definition.prefill !== undefined) {
        const wanted = String(definition.prefill);
        const match = items.find((item) => idOfItem(item) === wanted);
        if (match) selected = match;
      }
    } catch (failure) {
      if (token !== sequence) return;
      items = [];
      error = failure?.message || "候选目录暂不可用";
    } finally {
      if (token === sequence) {
        loading = false;
        refresh();
      }
    }
  }

  async function resolve(value) {
    const wanted = String(value ?? "").trim();
    if (!wanted) return undefined;
    const local = items.find(
      (item) =>
        idOfItem(item) === wanted ||
        [item.realname, item.name, item.path, item.title].includes(wanted),
    );
    if (local) return local;
    if (typeof ctx.lifecycleCandidates !== "function") return undefined;
    try {
      const result = await ctx.lifecycleCandidates(kind, {
        ...(kind === "story" ? { storyId: targetId } : { taskId: targetId }),
        kind: currentKind,
        query: wanted,
        limit: 50,
        ...(definition.purpose ? { purpose: definition.purpose } : {}),
      });
      if (result?.ok !== true || result.completeness !== "complete")
        return undefined;
      const found = Array.isArray(result.items) ? result.items : [];
      const byId = found.find((item) => idOfItem(item) === wanted);
      if (byId) return byId;
      const byName = found.filter((item) =>
        [item.realname, item.name, item.path, item.title].includes(wanted),
      );
      return byName.length === 1 ? byName[0] : undefined;
    } catch {
      return undefined;
    }
  }

  function selectItem(item) {
    selected = item;
    if (item && !items.some((entry) => idOfItem(entry) === idOfItem(item)))
      items.push(item);
    refresh();
  }

  select.addEventListener("change", () => {
    if (locked) return;
    const item = items.find((entry) => idOfItem(entry) === select.value);
    selected = item;
    onManual(definition.name);
    refresh();
  });
  search.addEventListener("input", () => {
    if (locked) return;
    const value = search.value.trim();
    clearTimeout(search.timer);
    search.timer = setTimeout(() => void load(value), 200);
  });
  retry.addEventListener("click", () => {
    if (!locked) void load(query);
  });

  return {
    wrapper,
    control: select,
    value: () => (selected ? idOfItem(selected) : ""),
    item: () => selected,
    validate() {
      if (loading) return "正在核对候选，请稍候。";
      if (error) return error;
      if (definition.required && !selected)
        return incomplete
          ? "候选目录不完整，请重试或从候选中选择。"
          : `请从授权目录选择${definition.label}。`;
      return undefined;
    },
    load,
    resolve,
    selectItem,
    selectValue(item) {
      selectItem(item);
    },
    clear() {
      selected = undefined;
      search.value = "";
      refresh();
    },
    setLocked(value) {
      locked = value;
      refresh();
    },
    setKind(next) {
      currentKind = next;
      selected = undefined;
      items = [];
      void load("");
    },
    reset() {
      selected = undefined;
      items = [];
      error = "";
      incomplete = false;
      gaps = [];
      search.value = "";
      void load("");
    },
  };
}

export function createDraftBridge({
  tool,
  targetId,
  formId = `${tool}:${targetId}`,
  fields,
  guard,
  read,
  entry,
  manual,
  aiFilled,
  candidates,
  notify,
  subscribers,
  form,
  getRevision,
  getUndo,
  setUndo,
}) {
  const allowed = new Set(fields ?? []);
  let resolved = new Map();
  const currentSuggestions = new Map();

  const snapshot = () => ({
    formId,
    tool,
    targetObjectId: targetId,
    revision: getRevision(),
    fields: read(),
    userEditedFields: [...manual],
  });

  function candidateFor(name) {
    return candidates.find((widget) => widget.control.name === name);
  }

  async function resolvePatch(name, value) {
    const widget = candidateFor(name);
    if (!widget) return { value, resolved: true };
    const item = await widget.resolve(value);
    return item ? { value, item, resolved: true } : { value, resolved: false };
  }

  function apply(name, value, item) {
    const target = entry(name);
    if (!target) return false;
    if (target.widget && item) target.widget.selectItem?.(item);
    else if (target.widget) return false;
    else target.control.value = value === undefined ? "" : String(value);
    aiFilled.add(name);
    return true;
  }

  function pushUndo(records) {
    setUndo([...getUndo(), { records }]);
  }

  return {
    getDraftSnapshot: snapshot,
    async prepareAiProposal(proposal) {
      resolved = new Map();
      for (const patch of proposal?.patches ?? []) {
        if (!allowed.has(patch.field)) continue;
        resolved.set(patch.field, await resolvePatch(patch.field, patch.value));
      }
    },
    applyAiPatch(proposal) {
      if (
        !proposal ||
        (guard && !guard.isCurrent()) ||
        proposal.formId !== formId ||
        proposal.tool !== tool ||
        proposal.targetObjectId !== targetId ||
        proposal.baseRevision !== getRevision()
      )
        return {
          stale: true,
          applied: 0,
          conflicts: [],
          revision: getRevision(),
        };
      let applied = 0;
      const conflicts = [];
      const records = [];
      currentSuggestions.clear();
      for (const patch of proposal.patches ?? []) {
        if (
          !allowed.has(patch.field) ||
          (guard && !guard.canApply(patch.field, patch.value))
        )
          continue;
        const target = entry(patch.field);
        if (!target) continue;
        const checked = resolved.get(patch.field);
        const current = target.widget
          ? target.widget.value() === undefined
            ? ""
            : String(target.widget.value())
          : readValue(target.control, target.spec);
        const empty = current === "";
        const same = String(current) === String(patch.value);
        if (patch.mode === "fill_empty" && empty && !manual.has(patch.field)) {
          if (!checked?.resolved || (target.widget && !checked.item)) {
            conflicts.push({
              field: patch.field,
              label: target.spec.label,
              currentValue: current,
              proposedValue: String(patch.value),
              rawProposedValue: patch.value,
              blocked: true,
              rationale:
                "AI 建议的实体未唯一匹配当前授权候选，请在表单中手动选择。",
            });
            continue;
          }
          if (apply(patch.field, patch.value, checked.item)) {
            records.push({
              field: patch.field,
              before: current,
              beforeItem: target.widget?.item?.() ?? undefined,
              after: target.widget
                ? String(target.widget.value())
                : String(patch.value),
            });
            applied += 1;
          }
        } else if (!same) {
          if (guard) currentSuggestions.set(patch.field, patch.value);
          conflicts.push({
            field: patch.field,
            label: target.spec.label,
            currentValue: current,
            proposedValue: String(patch.value),
            rawProposedValue: patch.value,
            rationale: patch.rationale || "AI 建议优化该字段",
          });
        }
      }
      if (applied > 0) {
        pushUndo(records);
        notify();
        form.dispatchEvent?.(new Event("change"));
      }
      return {
        stale: false,
        applied,
        conflicts,
        revision: getRevision(),
      };
    },
    acceptAiSuggestion(name, value) {
      const target = entry(name);
      if (!target || !allowed.has(name)) return false;
      if (
        guard &&
        (!guard.isCurrent() ||
          currentSuggestions.get(name) !== value ||
          !guard.canApply(name, value))
      )
        return false;
      currentSuggestions.delete(name);
      if (target.widget) {
        const checked = resolved.get(name);
        if (!checked?.resolved || !checked.item) return false;
        const beforeItem = target.widget.item?.();
        target.widget.selectItem(checked.item);
        pushUndo([
          {
            field: name,
            before: beforeItem ? target.widget.control.value : "",
            beforeItem,
          },
        ]);
        aiFilled.add(name);
        notify(name);
        form.dispatchEvent?.(new Event("change"));
        return true;
      }
      const before = readValue(target.control, target.spec);
      if (String(before) === String(value)) return false;
      target.control.value = String(value);
      aiFilled.add(name);
      pushUndo([
        { field: name, before, after: String(value), beforeItem: undefined },
      ]);
      notify(name);
      form.dispatchEvent?.(new Event("change"));
      return true;
    },
    invalidateAiSuggestions(name) {
      if (name === undefined) currentSuggestions.clear();
      else currentSuggestions.delete(name);
    },
    undoLastAiPatch() {
      if (guard && !guard.isCurrent()) return false;
      currentSuggestions.clear();
      const frame = getUndo().pop();
      setUndo(getUndo());
      if (!frame) return false;
      let restored = 0;
      for (const record of [...frame.records].reverse()) {
        const target = entry(record.field);
        if (!target) continue;
        if (target.widget) {
          if (record.beforeItem) target.widget.selectItem?.(record.beforeItem);
          else target.widget.clear?.();
        } else {
          target.control.value =
            record.before === undefined ? "" : String(record.before);
        }
        aiFilled.delete(record.field);
        restored += 1;
      }
      notify();
      form.dispatchEvent?.(new Event("change"));
      return restored > 0;
    },
    hasAiUndo: () => getUndo().length > 0,
    getWizardMeta: () => null,
    onExternalPrefill: () => {},
    subscribe(listener, onStepChange) {
      subscribers.add(listener);
      if (onStepChange) subscribers.add(onStepChange);
      return () => {
        subscribers.delete(listener);
        if (onStepChange) subscribers.delete(onStepChange);
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* 动作字段与提交载荷                                                  */
/* ------------------------------------------------------------------ */

function allowedSet(names, allowed) {
  if (!Array.isArray(allowed) || !allowed.length) return new Set(names);
  return new Set(names.filter((name) => allowed.includes(name)));
}

function createSpec({ kind, action, entry, data, targetId, allowed }) {
  if (kind === "story") {
    if (action === "edit") return storyEditSpec(data, targetId, allowed);
    if (action === "change") return storyChangeSpec(data, targetId, allowed);
    if (action === "submit-review")
      return storySubmitReviewSpec(data, targetId, entry);
    if (action === "review") return storyReviewSpec(data, targetId, entry);
    if (action === "transition")
      return storyTransitionSpec(data, targetId, entry);
    if (action === "comment") return storyCommentSpec(targetId);
    if (action === "link") return storyLinkSpec(data, targetId, entry);
    if (action === "unlink") return storyUnlinkSpec(data, targetId, entry);
    return undefined;
  }
  if (action === "edit") return taskEditSpec(data, targetId, allowed);
  if (action === "assign") return taskAssignSpec(data, targetId);
  if (action === "transition") return taskTransitionSpec(data, targetId, entry);
  if (action === "comment") return taskCommentSpec(targetId);
  if (action === "create-subtasks") return taskSubtaskSpec(data, targetId);
  if (action === "record-effort") return taskEffortSpec(targetId);
  return undefined;
}

function storyEditSpec(data, storyId, allowed) {
  const fields = allowedSet(
    ["title", "pri", "module", "plan", "version"],
    allowed,
  );
  const definitions = [
    {
      name: "title",
      label: "需求标题",
      kind: "text",
      placeholder: "留空表示不修改",
    },
    {
      name: "pri",
      label: "优先级",
      kind: "select",
      choices: [
        ["", "不修改"],
        ["1", "1"],
        ["2", "2"],
        ["3", "3"],
        ["4", "4"],
      ],
    },
    {
      name: "module",
      label: "所属模块",
      kind: "candidate",
      candidate: "module",
      prefill: idOf(data?.module),
    },
    {
      name: "plan",
      label: "L3 计划",
      kind: "candidate",
      candidate: "plan",
      prefill: Array.isArray(data?.plan) ? data.plan[0] : data?.plan,
    },
    {
      name: "version",
      label: "版本标签",
      kind: "text",
      placeholder: data?.versionTag
        ? `当前 ${data.versionTag}`
        : "留空表示不修改",
    },
  ].filter((definition) => fields.has(definition.name));
  return {
    tool: "story_edit",
    targetId: storyId,
    title: "编辑常规字段",
    hint:
      fields.size < 5
        ? `服务端当前只允许修改：${definitions.map((item) => item.label).join("、")}。未列出的字段受能力或职责限制。`
        : "只填写需要修改的字段；留空表示保持不变。模块与 L3 计划从此对象可用的授权目录选择。",
    ai: true,
    aiFields: definitions.map((item) => item.name),
    fields: definitions.map((definition) => ({
      ...definition,
      ...(definition.kind === "candidate"
        ? { required: false, prefill: definition.prefill }
        : {}),
    })),
    prepare({ values }) {
      if (
        !values.title &&
        !values.pri &&
        !values.module &&
        !values.plan &&
        !values.version
      )
        throw fieldError("至少填写一个要修改的字段。", "title");
    },
    collect({ values }) {
      const input = { storyId };
      if (values.title) input.title = values.title;
      if (values.pri) input.pri = Number(values.pri);
      if (values.module) input.module = Number(values.module);
      if (values.plan) input.plan = Number(values.plan);
      if (values.version) input.version = values.version;
      return input;
    },
  };
}

function storyChangeSpec(data, storyId, allowed) {
  const fields = allowedSet(
    [
      "title",
      "spec.background",
      "spec.scope",
      "spec.notInScope",
      "spec.designRef.doc",
      "spec.designRef.section",
      "spec.designRef.version",
      "verify",
      "comment",
    ],
    allowed,
  );
  const definitions = [
    {
      name: "title",
      label: "需求标题",
      kind: "text",
      placeholder: "留空表示不修改",
    },
    {
      name: "spec.background",
      label: "背景与问题",
      kind: "textarea",
      placeholder: "留空表示不修改该章节",
    },
    {
      name: "spec.scope",
      label: "本次实现范围",
      kind: "textarea",
      placeholder: "留空表示不修改该章节",
    },
    {
      name: "spec.notInScope",
      label: "不做 / 已实现",
      kind: "textarea",
      placeholder: "留空表示不修改该章节",
    },
    {
      name: "spec.designRef.doc",
      label: "设计文档名称",
      kind: "text",
      placeholder: "例如《权限系统架构详设》",
    },
    {
      name: "spec.designRef.section",
      label: "设计文档章节",
      kind: "text",
      placeholder: "例如 §3.2",
    },
    {
      name: "spec.designRef.version",
      label: "设计文档版本",
      kind: "text",
      placeholder: "可选",
    },
    {
      name: "verify",
      label: "验收标准",
      kind: "textarea",
      placeholder: "留空表示不修改",
    },
    {
      name: "comment",
      label: "变更说明",
      kind: "textarea",
      placeholder: "记录本次变更原因，可选",
    },
  ].filter((definition) => fields.has(definition.name));
  return {
    tool: "story_change",
    targetId: storyId,
    title: "提交正式需求变更",
    hint: "正式变更会递增禅道修订号；当前正文只读展示在上方，此处填写替换内容。变更能力需服务端标记可执行。",
    ai: true,
    aiFields: definitions.map((item) => item.name),
    fields: definitions,
    prepare({ values }) {
      const hasSpec =
        values["spec.background"] ||
        values["spec.scope"] ||
        values["spec.notInScope"] ||
        values["spec.designRef.doc"] ||
        values["spec.designRef.section"];
      if (!values.title && !hasSpec && !values.verify)
        throw fieldError("至少填写标题、正文变更或验收标准之一。", "title");
      const doc = values["spec.designRef.doc"];
      const section = values["spec.designRef.section"];
      if ((doc && !section) || (!doc && section))
        throw fieldError(
          "设计文档名称与章节需同时填写或同时留空。",
          "spec.designRef.section",
        );
      if (values.comment && /\[bzt:/iu.test(values.comment))
        throw fieldError("变更说明不能包含保留前缀 [bzt:。", "comment");
    },
    collect({ values }) {
      const input = { storyId };
      if (values.title) input.title = values.title;
      const spec = {};
      for (const key of ["background", "scope", "notInScope"])
        if (values[`spec.${key}`]) spec[key] = values[`spec.${key}`];
      const doc = values["spec.designRef.doc"];
      const section = values["spec.designRef.section"];
      if (doc && section)
        spec.designRef = {
          doc,
          section,
          ...(values["spec.designRef.version"]
            ? { version: values["spec.designRef.version"] }
            : {}),
        };
      if (Object.keys(spec).length) input.spec = spec;
      if (values.verify) input.verify = values.verify;
      if (values.comment) input.comment = values.comment;
      return input;
    },
  };
}

function storySubmitReviewSpec(data, storyId, entry) {
  return {
    tool: "story_submit_review",
    targetId: storyId,
    title: "提交需求送审",
    hint: `当前原生状态：${storyStatus[data?.nativeStatus] ?? text(data?.nativeStatus, "未知")}。请选择当前需求的有效审核人。`,
    ai: false,
    fields: [
      {
        name: "reviewer",
        label: "审核人",
        kind: "candidate",
        candidate: "reviewer",
        required: true,
        prefill: entry?.defaultReviewer,
      },
    ],
    prepare({ values }) {
      if (!values.reviewer)
        throw fieldError("请选择当前需求的审核人。", "reviewer");
    },
    collect({ values }) {
      return { storyId, reviewer: values.reviewer };
    },
  };
}

function storyUnlinkSpec(data, storyId, entry) {
  const links = currentLinks(data).filter(
    (link) => !entry?.kind || link.type === entry.kind,
  );
  if (!links.length) return undefined;
  const typeLabel = (type) =>
    type === "requirement" ? "用户需求" : "研发需求";
  return {
    tool: "story_unlink",
    targetId: storyId,
    title: "解除现有需求关联",
    hint: "只能解除当前详情中已存在的具体关系；不会搜索或解除任意目标。服务端会再次复核权限与边是否存在。解除是否生效只以回执与回读为准。",
    notice:
      "该能力若标记为未验证，请先在禅道网页手工解除关联；工作台不会推断已解除。",
    ai: false,
    fields: [
      {
        name: "target",
        label: "当前关联",
        kind: "select",
        required: true,
        choices: [
          ["", "请选择当前已存在的关联"],
          ...links.map((link) => [
            `${link.type}:${link.id}`,
            `${typeLabel(link.type)} #${link.id}${link.title ? ` ${link.title}` : ""}`,
          ]),
        ],
      },
    ],
    prepare({ values }) {
      if (!values.target)
        throw fieldError("请选择当前已存在的关联。", "target");
      if (!links.some((link) => `${link.type}:${link.id}` === values.target))
        throw fieldError("目标不在当前详情已存在的关联中。", "target");
    },
    collect({ values }) {
      const [kindValue, id] = String(values.target).split(":");
      return { storyId, kind: kindValue, targetId: Number(id) };
    },
  };
}

function storyReviewSpec(data, storyId, entry) {
  const results = (Array.isArray(entry?.results) ? entry.results : []).filter(
    (result) => result === "pass" || result === "clarify",
  );
  if (!results.length) return undefined;
  return {
    tool: "story_review",
    targetId: storyId,
    title: "登记审核结论",
    hint: `当前原生状态：${storyStatus[data?.nativeStatus] ?? text(data?.nativeStatus, "未知")}。审核结论与意见属于事实性字段，只能由有权人员本人录入。`,
    notice:
      "退回会撤回已保存的版本。拒绝涉及关闭和重复需求关系。这两类结论请在禅道处理。",
    factual: true,
    ai: false,
    fields: [
      {
        name: "result",
        label: "审核结论",
        kind: "select",
        required: true,
        choices: [
          ["", "请选择审核结论"],
          ...results.map((value) => [value, reviewLabels[value]]),
        ],
      },
      {
        name: "comment",
        label: "审核意见",
        kind: "textarea",
        required: true,
        placeholder: "请填写实际依据。",
      },
    ],
    prepare({ values }) {
      if (!values.result) throw fieldError("请选择审核结论。", "result");
      if (!values.comment) throw fieldError("请填写审核意见。", "comment");
      if (/\[bzt:/iu.test(values.comment))
        throw fieldError("审核意见不能包含保留前缀 [bzt:。", "comment");
    },
    collect({ values }) {
      return { storyId, result: values.result, comment: values.comment };
    },
  };
}

function storyTransitionSpec(data, storyId, entry) {
  const action =
    entry?.transition === "activate" || entry?.transition === "reopen"
      ? entry.transition
      : data?.nativeStatus === "draft"
        ? "activate"
        : data?.nativeStatus === "closed"
          ? "reopen"
          : undefined;
  if (!action) return undefined;
  return {
    tool: "story_transition",
    targetId: storyId,
    title: `需求流转 · ${transitionLabels[action]}`,
    hint:
      action === "activate"
        ? "激活草稿需求：服务端会再次校验实现范围、研发接收人与权限；预览中的指派为规则推导结果。"
        : "重开已关闭需求：服务端会再次校验状态机与权限。",
    ai: false,
    fields: [],
    collect() {
      return { storyId, action };
    },
  };
}

function storyCommentSpec(storyId) {
  return {
    tool: "story_comment",
    targetId: storyId,
    title: "添加需求备注",
    hint: "普通备注会作为不可信文本展示；不能携带 [bzt: 结构化前缀伪造元数据。",
    ai: true,
    aiFields: ["comment"],
    fields: [
      {
        name: "comment",
        label: "备注内容",
        kind: "textarea",
        required: true,
        placeholder: "写清本次沟通、催办或补充信息。",
      },
    ],
    prepare({ values }) {
      if (!values.comment) throw fieldError("请填写备注内容。", "comment");
      if (/\[bzt:/iu.test(values.comment))
        throw fieldError("备注不能包含保留前缀 [bzt:。", "comment");
    },
    collect({ values }) {
      return { storyId, comment: values.comment };
    },
  };
}

function storyLinkSpec(data, storyId, entry) {
  const fixedKind =
    entry?.kind === "story" || entry?.kind === "requirement"
      ? entry.kind
      : undefined;
  const kindField = {
    name: "kind",
    label: "关联类型",
    kind: "select",
    required: true,
    choices: [
      ["story", "研发需求"],
      ["requirement", "用户需求"],
    ],
    prefill: fixedKind ?? "story",
    disabled: Boolean(fixedKind),
  };
  const targetField = {
    name: "targetId",
    label: "关联对象",
    kind: "candidate",
    candidate: fixedKind ?? "story",
    required: true,
  };
  return {
    tool: "story_link",
    targetId: storyId,
    title: fixedKind
      ? `关联${fixedKind === "requirement" ? "用户需求" : "研发需求"}`
      : "建立需求关联",
    hint: "关联对象只能从当前需求可用的授权目录选择；不能关联自身。",
    ai: false,
    fields: fixedKind ? [targetField] : [kindField, targetField],
    prepare({ values }) {
      const kindValue = fixedKind ?? values.kind;
      if (!kindValue) throw fieldError("请选择关联类型。", "kind");
      if (!values.targetId)
        throw fieldError("请从授权目录选择关联对象。", "targetId");
      if (Number(values.targetId) === storyId)
        throw fieldError("不能把需求关联到自身。", "targetId");
    },
    collect({ values }) {
      const kindValue = fixedKind ?? values.kind;
      return {
        storyId,
        kind: kindValue,
        targetId: Number(values.targetId),
      };
    },
    onChange({ name, value, setCandidateKind }) {
      if (name === "kind" && !fixedKind) setCandidateKind("targetId", value);
    },
  };
}

function taskEditSpec(data, taskId, allowed) {
  const fields = allowedSet(
    [
      "name",
      "estStarted",
      "deadline",
      "estimate",
      "pri",
      "module",
      "execution",
    ],
    allowed,
  );
  const definitions = [
    {
      name: "name",
      label: "任务名称",
      kind: "text",
      prefill: data?.name,
    },
    {
      name: "estStarted",
      label: "预计开始",
      kind: "date",
      prefill: data?.estStarted ?? "",
    },
    {
      name: "deadline",
      label: "截止日期",
      kind: "date",
      prefill: data?.deadline ?? "",
    },
    {
      name: "estimate",
      label: "预计工时",
      kind: "number",
      min: 0,
      prefill: data?.effort?.estimate,
    },
    {
      name: "pri",
      label: "优先级",
      kind: "select",
      choices: [
        ["", "不修改"],
        ["1", "1"],
        ["2", "2"],
        ["3", "3"],
        ["4", "4"],
      ],
      prefill:
        data?.pri === undefined || data?.pri === null ? "" : String(data.pri),
    },
    {
      name: "module",
      label: "所属模块",
      kind: "candidate",
      candidate: "module",
      prefill: idOf(data?.module),
    },
    {
      name: "execution",
      label: "执行迭代",
      kind: "candidate",
      candidate: "execution",
      prefill: idOf(data?.execution),
    },
  ].filter((definition) => fields.has(definition.name));
  return {
    tool: "task_edit",
    targetId: taskId,
    title: "编辑任务与排期",
    hint: "只提交实际修改的字段；日期顺序与工时由服务端再次校验。",
    ai: true,
    aiFields: definitions
      .map((definition) => definition.name)
      .filter((name) =>
        ["name", "estStarted", "deadline", "estimate", "pri"].includes(name),
      ),
    fields: definitions,
    prepare({ values }) {
      const original = {
        name: data?.name ?? "",
        estStarted: data?.estStarted ?? "",
        deadline: data?.deadline ?? "",
        estimate:
          data?.effort?.estimate === undefined
            ? ""
            : String(data.effort.estimate),
        pri:
          data?.pri === undefined || data?.pri === null ? "" : String(data.pri),
        module:
          idOf(data?.module) === undefined ? "" : String(idOf(data?.module)),
        execution:
          idOf(data?.execution) === undefined
            ? ""
            : String(idOf(data?.execution)),
      };
      const changed = Object.entries(original).some(
        ([name, value]) =>
          values[name] !== undefined &&
          String(values[name] ?? "") !== String(value),
      );
      if (!changed) throw fieldError("至少修改一个字段。", "name");
      if (
        values.estStarted &&
        values.deadline &&
        values.estStarted > values.deadline
      )
        throw fieldError("预计开始不能晚于截止日期。", "deadline");
      if (values.estimate !== undefined && values.estimate !== "") {
        const estimate = Number(values.estimate);
        if (!Number.isFinite(estimate) || estimate < 0)
          throw fieldError("预计工时应为非负数字。", "estimate");
      }
    },
    collect({ values }) {
      const input = { taskId };
      const original = {
        name: data?.name ?? "",
        estStarted: data?.estStarted ?? "",
        deadline: data?.deadline ?? "",
        estimate:
          data?.effort?.estimate === undefined
            ? ""
            : String(data.effort.estimate),
        pri:
          data?.pri === undefined || data?.pri === null ? "" : String(data.pri),
        module:
          idOf(data?.module) === undefined ? "" : String(idOf(data?.module)),
        execution:
          idOf(data?.execution) === undefined
            ? ""
            : String(idOf(data?.execution)),
      };
      for (const name of ["name", "estStarted", "deadline"])
        if (values[name] !== undefined && values[name] !== original[name])
          input[name] = values[name];
      if (
        values.estimate !== undefined &&
        String(values.estimate) !== original.estimate
      )
        input.estimate = Number(values.estimate);
      if (values.pri && values.pri !== original.pri)
        input.pri = Number(values.pri);
      if (values.module && values.module !== original.module)
        input.module = Number(values.module);
      if (values.execution && values.execution !== original.execution)
        input.execution = Number(values.execution);
      return input;
    },
  };
}

function taskAssignSpec(data, taskId) {
  return {
    tool: "task_assign",
    targetId: taskId,
    title: "指派任务",
    hint: "任务只能指定一个负责人（N08）；候选人来自该执行迭代的授权团队目录，重名时按账号选择。",
    ai: true,
    aiFields: ["assignedTo"],
    fields: [
      {
        name: "assignedTo",
        label: "负责人",
        kind: "candidate",
        candidate: "person",
        required: true,
        prefill: account(data?.assignedTo) || undefined,
      },
    ],
    prepare({ values }) {
      if (!values.assignedTo)
        throw fieldError("请从授权目录选择负责人。", "assignedTo");
    },
    collect({ values }) {
      return { taskId, assignedTo: values.assignedTo };
    },
  };
}

function taskTransitionSpec(data, taskId, entry) {
  const action = entry?.transition;
  if (!action) return undefined;
  const allowed = new Set(Array.isArray(entry.fields) ? entry.fields : []);
  const required = new Set(
    Array.isArray(entry.requiredFields) ? entry.requiredFields : [],
  );
  const fields = [];
  if (action === "start" && allowed.has("realStarted"))
    fields.push({
      name: "realStarted",
      label: "实际开始",
      kind: "text",
      placeholder: "YYYY-MM-DD HH:mm:ss",
      required: required.has("realStarted"),
    });
  const statuses = Array.isArray(entry.activateStatuses)
    ? entry.activateStatuses.filter(
        (status) => status === "wait" || status === "doing",
      )
    : [];
  if (action === "activate") {
    if (!allowed.has("activateTo") || !statuses.length) return undefined;
    fields.push({
      name: "activateTo",
      label: "恢复为",
      kind: "select",
      choices: statuses.map((status) => [status, taskStatus[status]]),
      required: true,
    });
  }
  if (allowed.has("left"))
    fields.push({
      name: "left",
      label: "剩余工时",
      kind: "number",
      step: "0.01",
      min: 0.01,
      required: required.has("left"),
      placeholder: required.has("left")
        ? undefined
        : `留空沿用 ${hours(data?.effort?.left)}`,
    });
  const startHint =
    typeof entry.recordedStart === "string"
      ? `沿用禅道记录的实际开始 ${entry.recordedStart}。`
      : allowed.has("realStarted")
        ? `请按业务时区 ${text(entry.timezone)} 填写实际开始。`
        : "";
  return {
    tool: "task_transition",
    targetId: taskId,
    title: `任务流转 · ${transitionLabels[action] ?? action}`,
    hint: `当前状态：${taskStatus[data?.status] ?? text(data?.status, "未知")}。${startHint}`,
    ai: false,
    fields,
    prepare({ values }) {
      if (
        values.realStarted &&
        !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(values.realStarted)
      )
        throw fieldError(
          "请按 YYYY-MM-DD HH:mm:ss 填写实际开始。",
          "realStarted",
        );
      if (
        values.left &&
        (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/u.test(values.left) ||
          !Number.isFinite(Number(values.left)) ||
          Number(values.left) <= 0)
      )
        throw fieldError("剩余工时须为正数，最多两位小数。", "left");
    },
    collect({ values }) {
      return {
        taskId,
        action,
        ...(values.realStarted ? { realStarted: values.realStarted } : {}),
        ...(values.activateTo ? { activateTo: values.activateTo } : {}),
        ...(values.left ? { left: Number(values.left) } : {}),
      };
    },
  };
}

function taskCommentSpec(taskId) {
  return {
    tool: "task_comment",
    targetId: taskId,
    title: "添加任务备注",
    hint: "普通备注按不可信文本展示；不能携带 [bzt: 结构化前缀。",
    ai: true,
    aiFields: ["comment"],
    fields: [
      {
        name: "comment",
        label: "备注内容",
        kind: "textarea",
        required: true,
      },
    ],
    prepare({ values }) {
      if (!values.comment) throw fieldError("请填写备注内容。", "comment");
      if (/\[bzt:/iu.test(values.comment))
        throw fieldError("备注不能包含保留前缀 [bzt:。", "comment");
    },
    collect({ values }) {
      return { taskId, comment: values.comment };
    },
  };
}

function taskSubtaskSpec(data, taskId) {
  return {
    tool: "task_create_subtasks",
    targetId: taskId,
    title: "创建 L4 子任务",
    hint: "仅能在已关联迭代、阶段明确的一级任务下创建；每个子任务只有一个负责人（N08），负责人从该执行团队授权目录选择。能力需服务端标记可执行。",
    ai: false,
    fields: [],
    rows: true,
    rowFields: [
      {
        name: "name",
        label: "子任务名称",
        kind: "text",
        required: true,
      },
      {
        name: "assignedTo",
        label: "负责人",
        kind: "candidate",
        candidate: "person",
        required: true,
      },
      {
        name: "estStarted",
        label: "预计开始",
        kind: "date",
        required: true,
      },
      {
        name: "deadline",
        label: "截止日期",
        kind: "date",
        required: true,
      },
      {
        name: "estimate",
        label: "预计工时",
        kind: "number",
        required: false,
      },
    ],
    prepare({ rows }) {
      for (const [index, row] of rows.entries()) {
        if (row.estStarted && row.deadline && row.estStarted > row.deadline)
          throw fieldError(`子任务 ${index + 1} 的预计开始不能晚于截止日期。`);
        if (row.estimate !== undefined && row.estimate !== "") {
          const estimate = Number(row.estimate);
          if (!Number.isFinite(estimate) || estimate < 0)
            throw fieldError(`子任务 ${index + 1} 的预计工时应为非负数字。`);
        }
      }
    },
    collect({ rows }) {
      return {
        parentId: taskId,
        subtasks: rows.map((row) => ({
          name: row.name,
          assignedTo: row.assignedTo,
          estStarted: row.estStarted,
          deadline: row.deadline,
          ...(row.estimate !== undefined && row.estimate !== ""
            ? { estimate: Number(row.estimate) }
            : {}),
        })),
      };
    },
  };
}

function taskEffortSpec(taskId) {
  return {
    tool: "task_record_effort",
    targetId: taskId,
    title: "登记人工工时",
    hint: "实际工时、日期与剩余工时是事实性字段，只能由本人按实际发生情况填写。当前规范下该能力仅限人工 CLI 登记；若服务端标记不可用，请使用 CLI 并按提示核对。",
    factual: true,
    ai: false,
    fields: [
      {
        name: "date",
        label: "工作日期",
        kind: "date",
        required: true,
      },
      {
        name: "consumed",
        label: "本次消耗工时",
        kind: "number",
        min: 0,
        required: true,
      },
      {
        name: "left",
        label: "剩余工时",
        kind: "number",
        min: 0,
        required: true,
      },
      {
        name: "work",
        label: "工作内容",
        kind: "textarea",
        placeholder: "可选：记录本次实际完成的工作。",
      },
    ],
    prepare({ values }) {
      if (!values.date) throw fieldError("请填写工作日期。", "date");
      const consumed = Number(values.consumed);
      if (!Number.isFinite(consumed) || consumed <= 0)
        throw fieldError("本次消耗工时须为正数。", "consumed");
      const left = Number(values.left);
      if (!Number.isFinite(left) || left < 0)
        throw fieldError("剩余工时须为非负数。", "left");
      if (values.work && /\[bzt:/iu.test(values.work))
        throw fieldError("工作内容不能包含保留前缀 [bzt:。", "work");
    },
    collect({ values }) {
      return {
        taskId,
        date: values.date,
        consumed: Number(values.consumed),
        left: Number(values.left),
        ...(values.work ? { work: values.work } : {}),
      };
    },
  };
}

// 供测试或其它入口复用的纯辅助函数。
export { createSpec as lifecycleFormSpec };
