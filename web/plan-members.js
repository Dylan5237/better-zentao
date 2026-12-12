import {
  add,
  button,
  externalLink,
  limited,
  storyAction,
} from "./meridian-home-controls.js";

const pageSize = 8;
const open = (row) => row.bucket !== "completed" && row.bucket !== "cancelled";
const unassigned = (row) => open(row) && (!row.owner || row.unassigned > 0);
const overdue = (row) => open(row) && row.overdue > 0;
const unknown = (row) => row.bucket === "unknown";
const priority = (row) =>
  overdue(row) ? 0 : unassigned(row) ? 1 : unknown(row) ? 2 : open(row) ? 3 : 4;
const filters = [
  ["待跟进", open],
  ["有逾期", overdue],
  ["待指派", unassigned],
  ["待核实", unknown],
  ["全部", () => true],
];

function nextStep(row) {
  if (!open(row)) return row.bucket === "completed" ? "已交付" : "已取消";
  const flags = [];
  if (row.overdue) flags.push(row.overdue + " 项逾期");
  if (row.earliestOverdue) {
    const { deadline, owner } = row.earliestOverdue;
    flags.push("最早 " + deadline.slice(5) + " 到期");
    flags.push(
      owner ? "找 " + owner + " 确认新的交付时间" : "先明确逾期任务负责人",
    );
  }
  if (!row.owner && !row.unassigned) flags.push("明确需求接收人");
  if (row.unassigned) flags.push(`${row.unassigned} 项任务待指派`);
  if (unknown(row)) flags.push("核实阶段记录");
  if (flags.length) return flags.join(" · ");
  if (row.bucket === "toReceive") return "联系接收人拆解";
  if (row.bucket === "notReady") return "补齐提报信息";
  return (
    {
      待测试: "核对测试安排",
      测试中: "核对测试记录",
      待验收: "确认验收安排",
      可关闭: "核对关单条件",
      待交付: "确认交付时间",
    }[row.progress] ?? "跟进任务进度"
  );
}

const moduleKey = (row) => row.product + ":" + (row.module ?? "none");
const moduleLabel = (row) =>
  row.moduleName || (row.module ? "模块 #" + row.module : "未归属模块");
const productLabel = (row) => row.productName || "产品 #" + row.product;

function renderRow(list, ctx, row) {
  const item = add(list, "li", undefined, "pm-follow-row");
  item.setAttribute(
    "data-priority",
    overdue(row)
      ? "late"
      : unassigned(row) || unknown(row)
        ? "check"
        : "normal",
  );
  const main = add(item, "div", undefined, "pm-follow-main");
  const openStory = storyAction(ctx, row.id);
  if (openStory) button(main, row.title, openStory, "pm-follow-title");
  else add(main, "span", row.title, "pm-follow-title");
  const module = moduleLabel(row);
  add(
    main,
    "span",
    `#${row.id} · ${productLabel(row)} · ${module}`,
    "pm-follow-meta",
  );
  const progress = add(item, "div", undefined, "pm-follow-main");
  add(
    progress,
    "span",
    row.phaseNote && ["测试中", "待测试"].includes(row.progress)
      ? row.phaseNote
      : row.progress,
    "pm-follow-stage",
  );
  if (row.phaseNote && !["测试中", "待测试"].includes(row.progress))
    add(progress, "span", row.phaseNote, "pm-follow-meta");
  add(
    progress,
    "span",
    row.leafTasks
      ? `任务 ${row.doneTasks}/${row.leafTasks}`
      : "暂无有效叶子任务",
    "pm-follow-meta",
  );
  const who = add(item, "div", undefined, "pm-follow-main");
  add(
    who,
    "span",
    row.owner ? "需求跟进 · " + row.owner : "需求待指派",
    "pm-follow-owner",
  );
  add(
    who,
    "span",
    nextStep(row),
    overdue(row)
      ? "pm-follow-late"
      : unassigned(row) || unknown(row)
        ? "pm-follow-check"
        : "pm-follow-meta",
  );
  externalLink(item, "禅道原单", row.url, "pm-original");
}

// 所有计数、搜索、模块过滤和分页共享服务端本次核实的同一成员集合。
export function renderPlanMembers(parent, ctx, report) {
  if (!Array.isArray(report?.data?.members)) return false;
  const rows = [...report.data.members].sort(
    (a, b) =>
      priority(a) - priority(b) ||
      (a.earliestOverdue?.deadline ?? "9999").localeCompare(
        b.earliestOverdue?.deadline ?? "9999",
      ) ||
      a.id - b.id,
  );
  const root = add(parent, "section", undefined, "pm-follow");
  root.setAttribute("aria-label", "按需求跟进月度计划");
  if (limited(report))
    add(
      root,
      "p",
      "仅显示已核实范围，缺失的记录不参与以下统计。",
      "pm-follow-warning",
    );
  const toolbar = add(root, "div", undefined, "pm-follow-toolbar");
  const tabs = add(toolbar, "div", undefined, "pm-follow-tabs");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "筛选计划内需求");
  const searchBar = add(toolbar, "div", undefined, "pm-follow-search");
  const module = add(searchBar, "select", undefined, "pm-module");
  module.setAttribute("aria-label", "筛选模块");
  add(module, "option", "全部模块").value = "";
  const multiProduct = new Set(rows.map((row) => row.product)).size > 1;
  for (const [key, row] of new Map(rows.map((row) => [moduleKey(row), row]))) {
    const label = multiProduct
      ? productLabel(row) + " · " + moduleLabel(row)
      : moduleLabel(row);
    add(module, "option", label).value = key;
  }
  const search = add(searchBar, "input", undefined, "pm-follow-input");
  search.type = "search";
  search.placeholder = "搜需求、编号或处理人";
  search.setAttribute("aria-label", "搜索计划内需求或处理人");
  const header = add(root, "div", undefined, "pm-follow-head");
  for (const title of ["需求", "进展（推断）", "当前处理人 · 下一步", "原单"])
    add(header, "span", title);
  const list = add(root, "ul", undefined, "pm-follow-list");
  const foot = add(root, "div", undefined, "pm-follow-footer");
  const summary = add(foot, "span");
  summary.setAttribute("aria-live", "polite");
  const nav = add(foot, "div", undefined, "pm-follow-nav");
  const prev = button(nav, "上一页", () => draw(page - 1), "btn-xs");
  const next = button(nav, "下一页", () => draw(page + 1), "btn-xs");
  let page = 0;
  let selected = 0;
  const options = filters.map(([name, match], index) => {
    const n = rows.filter(match).length;
    const label = name + " " + (limited(report) ? (n ? "≥" + n : "—") : n);
    return button(
      tabs,
      label,
      () => {
        selected = index;
        draw(0);
      },
      "pm-follow-filter",
    );
  });
  function draw(target) {
    if (!ctx.current()) return;
    options.forEach((entry, index) =>
      entry.setAttribute("aria-pressed", String(index === selected)),
    );
    const query = search.value.trim().toLocaleLowerCase();
    const found = rows.filter(
      (row) =>
        filters[selected][1](row) &&
        (!module.value || module.value === moduleKey(row)) &&
        (!query ||
          [row.title, "#" + row.id, row.owner, row.earliestOverdue?.owner].some(
            (value) => value?.toLocaleLowerCase().includes(query),
          )),
    );
    const pages = Math.max(1, Math.ceil(found.length / pageSize));
    page = Math.max(0, Math.min(target, pages - 1));
    list.replaceChildren();
    for (const row of found.slice(page * pageSize, (page + 1) * pageSize))
      renderRow(list, ctx, row);
    if (!found.length)
      add(
        list,
        "li",
        !rows.length && limited(report)
          ? "暂时无法核实计划成员，请检查数据缺口。"
          : "当前筛选范围暂无匹配需求。",
        "pm-follow-empty",
      );
    summary.textContent =
      (limited(report) ? "已核实范围 · " : "") +
      `筛选后 ${found.length} 条 · 第 ${page + 1} / ${pages} 页`;
    prev.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    nav.hidden = pages <= 1;
    list.scrollTop = 0;
  }
  module.addEventListener("change", () => draw(0));
  search.addEventListener("input", () => draw(0));
  draw(0);
  return true;
}
