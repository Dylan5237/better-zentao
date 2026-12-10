import { add, button } from "./meridian-home-controls.js";

function titleOf(item) {
  return (
    item?.title ??
    item?.name ??
    item?.object?.title ??
    (item?.id ? "#" + item.id : "未命名事项")
  );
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

function panelView(root, title, ctx, empty) {
  const section = add(root, "section", undefined, "panel-card");
  return {
    set(items, note) {
      section.replaceChildren();
      const head = add(section, "div", undefined, "page-head");
      add(head, "h2", title, "page-title");
      add(head, "span", String(items.length), "bzt-badge tabular");
      if (note) add(section, "p", note, "page-sub");
      else if (!items.length) add(section, "p", empty, "page-sub");
      else {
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
          else if (item?.reason) add(row, "span", item.reason, "page-sub");
          if (
            !storyOf(item) &&
            typeof item.id === "number" &&
            ctx.openDeadlineAdjust
          )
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
    },
  };
}

// 首屏只取任务相关分组（服务端读“指派给我”的清单，不扫描全部执行与需求）；
// 需求与测试等区块随后独立补齐。
const firstGroups = ["action", "new"];
const restGroups = [
  "maintained",
  "raised",
  "waiting_ready",
  "can_start",
  "new",
];
const emptyData = () => ({
  action: {},
  new: [],
  waiting_ready: [],
  maintained: [],
  raised: [],
  can_start: {},
  parentRisks: [],
});
const concat = (left, right) => unique([...(left ?? []), ...(right ?? [])]);
function merge(target, data) {
  const action = data.action ?? {};
  for (const key of ["overdue", "dueToday", "dueSoon", "unscheduled"])
    target.action[key] = concat(target.action[key], action[key]);
  target.new = concat(target.new, data.new);
  for (const key of ["toReceive", "toReview"])
    target.action[key] = concat(target.action[key], action[key]);
  for (const key of ["waiting_ready", "maintained", "raised"])
    target[key] = concat(target[key], data[key]);
  for (const key of ["tests", "upcomingTests", "acceptDeliver"])
    target.can_start[key] = concat(
      target.can_start[key],
      data.can_start?.[key],
    );
  target.parentRisks = concat(target.parentRisks, data.parentRisks);
  return target;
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

  const read = (groups) => ctx.call("get_my_work", { groups, markSeen: false });
  const tasks = panelView(root, "我的任务", ctx, "当前没有需要处理的任务。");
  const toHandle = panelView(
    root,
    "待接收与评审",
    ctx,
    "当前没有待接收或待评审的事项。",
  );
  const stories = panelView(
    root,
    "我的需求",
    ctx,
    "当前没有维护或提出的需求。",
  );
  const testing = panelView(root, "测试与验收", ctx, "");
  const risks = panelView(root, "父任务风险", ctx, "");
  for (const view of [tasks, toHandle, stories, testing, risks])
    view.set([], "正在读取…");

  const data = emptyData();
  const draw = () => {
    const action = data.action;
    tasks.set(
      unique([
        ...(action.overdue ?? []),
        ...(action.dueToday ?? []),
        ...(action.dueSoon ?? []),
        ...(action.unscheduled ?? []),
        ...data.new.filter((item) => !storyOf(item)),
      ]),
    );
    toHandle.set(
      unique([
        ...(action.toReceive ?? []),
        ...(action.toReview ?? []),
        ...data.waiting_ready,
      ]),
    );
    stories.set(
      unique([...data.new.filter(storyOf), ...data.maintained, ...data.raised]),
    );
    testing.set(
      unique([
        ...(data.can_start.tests ?? []),
        ...(data.can_start.upcomingTests ?? []),
        ...(data.can_start.acceptDeliver ?? []),
      ]),
    );
    risks.set(data.parentRisks.slice(0, 6));
  };

  let first;
  try {
    first = await read(firstGroups);
  } catch (error) {
    add(
      root,
      "p",
      error?.message ?? "个人待办读取失败。",
      "bzt-alert tone-warn",
    );
    return;
  }
  if (ctx.current && !ctx.current()) return;
  merge(data, first?.data ?? {});
  draw();
  // 首屏核心业务数据（本人任务、待接收与评审、父任务风险）已完整可用。
  root.setAttribute("data-home-ready", "true");
  if (first?.completeness === "partial")
    add(
      root,
      "p",
      "任务数据不完整，以上仅覆盖已读取的范围。",
      "bzt-alert tone-warn",
    );

  stories.set([], "正在读取需求…");
  try {
    const rest = await read(restGroups);
    if (ctx.current && !ctx.current()) return;
    merge(data, rest?.data ?? {});
    draw();
    root.setAttribute("data-home-complete", "true");
    if (rest?.completeness === "partial")
      add(
        root,
        "p",
        "需求数据不完整，以上仅覆盖已读取的范围。",
        "bzt-alert tone-warn",
      );
  } catch (error) {
    if (ctx.current && !ctx.current()) return;
    stories.set([], "需求读取失败，请稍后重试。");
    testing.set([], "需求读取失败，请稍后重试。");
    add(
      root,
      "p",
      error?.message ?? "需求区块读取失败。",
      "bzt-alert tone-warn",
    );
  }
}
