import { add, button } from "./meridian-home-controls.js";

const allGroups = [
  "new",
  "action",
  "waiting_ready",
  "maintained",
  "raised",
  "can_start",
];

function titleOf(item) {
  return item?.title ?? item?.name ?? (item?.id ? "#" + item.id : "未命名事项");
}

function storyOf(item) {
  return typeof item?.title === "string";
}

function unique(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (typeof item?.id !== "number") return true;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function panel(root, title, items, ctx, empty) {
  const section = add(root, "section", undefined, "panel-card");
  const head = add(section, "div", undefined, "page-head");
  add(head, "h2", title, "page-title");
  add(head, "span", String(items.length), "bzt-badge tabular");
  if (!items.length) {
    add(section, "p", empty, "page-sub");
    return;
  }
  const list = add(section, "ul");
  for (const item of items.slice(0, 6)) {
    const row = add(list, "li");
    if (storyOf(item) && typeof item.id === "number" && ctx.openStory)
      button(
        row,
        titleOf(item),
        () => ctx.openStory(item.id),
        "btn-ghost btn-sm",
      );
    else add(row, "span", titleOf(item));
    if (item?.deadline) add(row, "span", item.deadline, "page-sub");
    if (!storyOf(item) && typeof item.id === "number" && ctx.openDeadlineAdjust)
      button(
        row,
        "调整截止日期",
        () => ctx.openDeadlineAdjust(item.id),
        "btn-ghost btn-sm",
      );
  }
  if (items.length > 6)
    add(
      section,
      "p",
      "另有 " + (items.length - 6) + " 项，进入对应工作台查看。",
      "page-sub",
    );
}

export async function renderPersonalHome(container, ctx) {
  container.replaceChildren();
  const root = add(container, "div", undefined, "bzt-page workbench-home");
  const head = add(root, "div", undefined, "page-head");
  add(head, "h1", "个人待办", "page-title");
  add(
    head,
    "p",
    ctx.displayName + " · 按全部有效授权聚合，无需切换角色",
    "page-sub",
  );

  const navSection = add(root, "section", undefined, "panel-card");
  add(navSection, "h2", "全部授权入口", "page-title");
  const nav = add(navSection, "div", undefined, "page-head-actions");
  for (const item of ctx.navigation) {
    button(
      nav,
      item.shared ? item.label + "（" + item.roleLabel + "）" : item.label,
      () => ctx.openRoleTool(item.roleId, item.tool),
      "btn-sm",
    );
  }

  let result;
  try {
    result = await ctx.call("get_my_work", {
      groups: allGroups,
      markSeen: false,
    });
  } catch (error) {
    add(
      root,
      "p",
      error?.message ?? "个人待办读取失败。",
      "bzt-alert tone-warn",
    );
    return;
  }
  const data = result?.data ?? {};
  const action = data.action ?? {};
  const tasks = unique([
    ...(action.overdue ?? []),
    ...(action.dueToday ?? []),
    ...(action.dueSoon ?? []),
    ...(action.unscheduled ?? []),
    ...(data.new ?? []).filter((item) => !storyOf(item)),
  ]);
  const toHandle = unique([
    ...(action.toReceive ?? []),
    ...(action.toReview ?? []),
    ...(data.waiting_ready ?? []),
  ]);
  const stories = unique([
    ...(data.new ?? []).filter(storyOf),
    ...(data.maintained ?? []),
    ...(data.raised ?? []),
  ]);
  const testing = unique([
    ...(data.can_start?.tests ?? []),
    ...(data.can_start?.upcomingTests ?? []),
    ...(data.can_start?.acceptDeliver ?? []),
  ]);
  panel(root, "我的任务", tasks, ctx, "当前没有需要处理的任务。");
  panel(root, "待接收与评审", toHandle, ctx, "当前没有待接收或待评审的事项。");
  panel(root, "我的需求", stories, ctx, "当前没有维护或提出的需求。");
  if (testing.length) panel(root, "测试与验收", testing, ctx, "");
  const parentRisks = data.parentRisks ?? [];
  if (parentRisks.length) {
    const risks = add(root, "section", undefined, "panel-card");
    add(risks, "h2", "父任务风险", "page-title");
    const list = add(risks, "ul");
    for (const risk of parentRisks.slice(0, 6)) {
      const row = add(list, "li");
      add(
        row,
        "span",
        risk.object?.title ?? "#" + String(risk.object?.id ?? "?"),
      );
      if (risk.reason) add(row, "span", risk.reason, "page-sub");
    }
  }
  if (result?.completeness === "partial")
    add(
      root,
      "p",
      "数据不完整，以上仅覆盖已读取的范围。",
      "bzt-alert tone-warn",
    );
}
