import {
  add,
  addIcon,
  badge,
  button,
  count,
  externalLink,
  pendingBlock,
  person,
  progressTitle,
} from "./meridian-home-controls.js";
import { pendingItems } from "./workbench-skeleton.js";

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

const timeStates = [
  {
    key: "overdue",
    label: "已逾期",
    heading: "已逾期任务",
    tone: "danger",
    rank: 0,
  },
  {
    key: "due_today",
    label: "今日到期",
    heading: "今日到期（不算逾期）",
    tone: "warn",
    rank: 1,
  },
  {
    key: "due_soon",
    label: "临近截止",
    heading: "临近截止",
    tone: "primary",
    rank: 2,
  },
  {
    key: "unscheduled",
    label: "缺少排期",
    heading: "缺少排期",
    tone: "muted",
    rank: 3,
  },
  {
    key: "on_track",
    label: "按期推进",
    heading: "按期推进",
    tone: "success",
    rank: 4,
  },
];
const timeStateMap = new Map(timeStates.map((entry) => [entry.key, entry]));

const stageLabels = {
  design: "方案设计",
  review: "方案评审",
  handoff: "传递设计方案",
  dev: "功能研发",
  interface: "接口联调",
  test: "功能测试",
  acceptance: "产品验收",
  delivery: "交付使用",
};

const toolSummaries = {
  get_my_work: "按单一职责查看该职责下的个人待办与风险明细",
  query_stories: "按关键词、产品、模块或月份检索可访问的禅道需求",
  get_story_progress: "用需求编号或来源编号查看阶段进度与研发范围",
  get_team_work: "查看授权团队或成员的未完成、逾期与临期任务",
  get_member_schedule: "查看成员周/日排期，试算拟增任务的工时负荷",
  get_plan_progress: "查看月度计划交付、月度承诺、迭代与发布门禁",
  get_monthly_dev_queue: "查看本月待接收、开发中与结转的研发队列",
  scan_workflow_risks: "巡检授权范围内的流程断点、逾期与发布风险",
  create_story: "按协作规范草拟需求，生成操作预览后确认写入",
  import_stories: "批量导入需求草稿并逐行核对字段预览",
  assign_story: "指派或调整需求当前处理人（生成操作预览）",
  decompose_stories: "按标准阶段模板为需求拆解阶段任务",
  handoff_story: "完成评审后将设计方案移交至研发侧",
  reschedule_story: "登记需求挪月调整与变更原因",
  close_stories: "对已完成验收的需求执行收尾关闭",
  set_story_meta: "登记发布门禁例外说明与审批依据",
};

const taskListLimit = 8;

function storyOf(item) {
  return typeof item?.title === "string";
}

function titleOf(item) {
  return (
    item?.title ??
    item?.name ??
    item?.task?.name ??
    item?.object?.title ??
    (item?.id ? "#" + item.id : "未命名事项")
  );
}

function emptyLabel(source, subject) {
  const scope = source.completeness === "partial" ? "已读取范围内" : "当前";
  return scope + "暂无" + subject + "。";
}

function uniqueByEntity(items = []) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item || typeof item.id !== "number") return Boolean(item);
    const key = (storyOf(item) ? "story:" : "task:") + item.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueById(items = []) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item) return false;
    if (typeof item.id !== "number") return true;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

const emptyData = () => ({
  action: {
    overdue: [],
    dueToday: [],
    dueSoon: [],
    unscheduled: [],
    toReceive: [],
    toReview: [],
  },
  new: [],
  waiting_ready: [],
  maintained: [],
  raised: [],
  can_start: {
    tests: [],
    upcomingTests: [],
    acceptDeliver: [],
  },
  parentRisks: [],
});

const concatTyped = (left, right) =>
  uniqueByEntity([...(left ?? []), ...(right ?? [])]);
const concatById = (left, right) =>
  uniqueById([...(left ?? []), ...(right ?? [])]);

function merge(target, data) {
  const action = data.action ?? {};
  for (const key of ["overdue", "dueToday", "dueSoon", "unscheduled"]) {
    target.action[key] = concatById(target.action[key], action[key]);
  }
  target.new = concatTyped(target.new, data.new);
  for (const key of ["toReceive", "toReview"]) {
    target.action[key] = concatById(target.action[key], action[key]);
  }
  for (const key of ["waiting_ready", "maintained", "raised"]) {
    target[key] = concatById(target[key], data[key]);
  }
  for (const key of ["tests", "upcomingTests", "acceptDeliver"]) {
    target.can_start[key] = concatById(
      target.can_start[key],
      data.can_start?.[key],
    );
  }
  const riskSeen = new Set();
  const combinedRisks = [];
  for (const risk of [...target.parentRisks, ...(data.parentRisks ?? [])]) {
    const riskId = risk?.task?.id ?? risk?.object?.id;
    const key =
      typeof riskId === "number"
        ? "id:" + riskId
        : "raw:" + (risk?.reason ?? "");
    if (riskSeen.has(key)) continue;
    riskSeen.add(key);
    combinedRisks.push(risk);
  }
  target.parentRisks = combinedRisks;
  return target;
}

function taskPriorityRank(task) {
  return timeStateMap.get(task?.timeState)?.rank ?? 3;
}

function compareTasks(left, right) {
  const rankDiff = taskPriorityRank(left) - taskPriorityRank(right);
  if (rankDiff !== 0) return rankDiff;
  if (left?.timeState === "overdue" && right?.timeState === "overdue") {
    const daysDiff = (right.overdueDays ?? 0) - (left.overdueDays ?? 0);
    if (daysDiff !== 0) return daysDiff;
  }
  const deadlineDiff = (left?.deadline ?? "9999-99-99").localeCompare(
    right?.deadline ?? "9999-99-99",
  );
  if (deadlineDiff !== 0) return deadlineDiff;
  return (left?.id ?? 0) - (right?.id ?? 0);
}

function timeStateLabel(task) {
  const meta = timeStateMap.get(task?.timeState);
  if (!meta) return { label: "待安排", tone: "muted" };
  if (
    task.timeState === "overdue" &&
    typeof task.overdueDays === "number" &&
    task.overdueDays > 0
  ) {
    return {
      label: "已逾期 " + task.overdueDays + " 天",
      tone: meta.tone,
    };
  }
  return { label: meta.label, tone: meta.tone };
}

function collectTasks(data) {
  const action = data.action ?? {};
  const newTasks = (data.new ?? []).filter((item) => !storyOf(item));
  const raw = uniqueById([
    ...(action.overdue ?? []),
    ...(action.dueToday ?? []),
    ...(action.dueSoon ?? []),
    ...(action.unscheduled ?? []),
    ...newTasks,
  ]).filter((item) => !item.isParent);
  const storyTitles = new Map();
  for (const story of [
    ...action.toReceive,
    ...action.toReview,
    ...data.waiting_ready,
    ...data.maintained,
    ...data.raised,
    ...data.new.filter(storyOf),
  ]) {
    if (typeof story?.id === "number" && story.title)
      storyTitles.set(story.id, story.title);
  }
  return raw
    .map((task) => {
      const title = storyTitles.get(task.story?.id);
      return title && !task.story.title
        ? { ...task, story: { ...task.story, title } }
        : task;
    })
    .sort(compareTasks);
}

function groupNavigation(items = []) {
  const map = new Map();
  for (const item of items) {
    if (!item?.tool) continue;
    let group = map.get(item.tool);
    if (!group) {
      group = {
        tool: item.tool,
        label: item.label || item.tool,
        kind: item.kind || "read",
        summary: toolSummaries[item.tool] || "",
        entries: [],
      };
      map.set(item.tool, group);
    }
    if (
      !group.entries.some(
        (existing) =>
          existing.roleId === item.roleId && existing.tool === item.tool,
      )
    ) {
      group.entries.push(item);
    }
  }
  const all = [...map.values()];
  return {
    reads: all.filter(
      (group) => group.kind === "read" && group.tool !== "get_my_work",
    ),
    writes: all.filter((group) => group.kind === "write"),
    workByRole: all.find((group) => group.tool === "get_my_work"),
  };
}

function renderStoryRelation(parent, story, ctx) {
  const box = add(parent, "div", undefined, "ph-task-relation");
  if (story && typeof story.id === "number") {
    add(box, "span", "所属需求", "ph-rel-label");
    const label = `#${story.id} ${story.title || "未命名需求"}`.trim();
    if (ctx.openStory) {
      button(
        box,
        label,
        () => ctx.openStory(story.id),
        "link-inline ph-story-link",
      );
    } else {
      add(box, "span", label, "ph-rel-text");
    }
  } else {
    add(box, "span", "未关联需求", "ph-rel-unlinked");
  }
}

function renderTaskRow(list, task, { isNew, ctx, sourceBadge }) {
  const row = add(list, "li", undefined, "item-row ph-task-row");
  const main = add(row, "div", undefined, "item-row-main");
  const titleRow = add(main, "div", undefined, "item-row-title");
  if (sourceBadge) {
    badge(titleRow, sourceBadge.label, sourceBadge.tone);
  } else {
    const state = timeStateLabel(task);
    badge(titleRow, state.label, state.tone);
  }
  if (isNew) badge(titleRow, "新到", "primary");
  if (typeof task.id === "number") {
    add(titleRow, "span", "#" + task.id, "mono req-id");
  }
  add(titleRow, "span", titleOf(task), "ph-item-name");
  if (task.stage && stageLabels[task.stage]) {
    badge(
      titleRow,
      stageLabels[task.stage] +
        (task.stageLevel === "inferred" ? "（推测）" : ""),
      "muted",
    );
  }
  renderStoryRelation(main, task.story, ctx);
  const metaParts = [
    task.execution?.name ? "迭代：" + task.execution.name : "",
    "截止 " + (task.deadline || "未设定"),
    typeof task.left === "number" ? "剩余 " + task.left + "h" : "",
  ].filter(Boolean);
  add(main, "span", metaParts.join(" · "), "item-row-sub");

  const actions = add(row, "div", undefined, "row-actions");
  if (
    !task.isParent &&
    typeof task.id === "number" &&
    typeof ctx.openDeadlineAdjust === "function"
  ) {
    button(
      actions,
      "调整截止日期",
      () => ctx.openDeadlineAdjust(task.id),
      "btn-secondary btn-sm",
    );
  }
  if (task.url) {
    externalLink(actions, "在禅道查看", task.url, "btn-ghost btn-sm");
  }
  return row;
}

function renderNavigationCard(root, ctx) {
  const { reads, writes, workByRole } = groupNavigation(ctx.navigation ?? []);
  const section = add(root, "section", undefined, "panel-card ph-nav-hub");
  const head = add(section, "div", undefined, "panel-head");
  const copy = add(head, "div", undefined, "workbench-panel-heading");
  add(copy, "h2", "工作入口", "panel-title");
  add(
    copy,
    "p",
    "同名能力已合并去重；多职责共享时按对应职责独立授权执行，不切换当前页面视角。",
    "panel-sub",
  );

  if (!reads.length && !writes.length && !workByRole?.entries.length) {
    add(section, "p", "当前账号暂无额外可用工作入口。", "empty-inline");
    return;
  }

  function renderGroup(title, groups) {
    if (!groups.length) return;
    const block = add(section, "div", undefined, "ph-nav-group");
    add(block, "h3", title, "ph-nav-group-title");
    const grid = add(block, "div", undefined, "ph-nav-grid");
    for (const group of groups) {
      const tile = add(grid, "div", undefined, "ph-nav-tile");
      const info = add(tile, "div", undefined, "ph-nav-tile-info");
      add(info, "strong", group.label, "ph-nav-tile-title");
      if (group.summary) {
        add(info, "p", group.summary, "ph-nav-tile-sub");
      }
      const actions = add(tile, "div", undefined, "ph-nav-roles");
      if (group.entries.length === 1) {
        const entry = group.entries[0];
        const control = button(
          actions,
          group.label,
          () => ctx.openRoleTool?.(entry.roleId, entry.tool),
          group.kind === "write"
            ? "btn-primary btn-sm"
            : "btn-secondary btn-sm",
        );
        if (control) {
          control.title = "以「" + entry.roleLabel + "」授权打开";
          control.setAttribute(
            "aria-label",
            group.label + "（" + entry.roleLabel + "）",
          );
        }
        add(info, "span", "授权：" + entry.roleLabel, "ph-nav-role-note");
      } else {
        for (const entry of group.entries) {
          const control = button(
            actions,
            entry.roleLabel,
            () => ctx.openRoleTool?.(entry.roleId, entry.tool),
            "btn-secondary btn-sm",
          );
          if (control) {
            control.title =
              "仅本次操作使用「" + entry.roleLabel + "」授权，不切换当前页面";
            control.setAttribute(
              "aria-label",
              group.label + "（" + entry.roleLabel + "）",
            );
          }
        }
      }
    }
  }

  renderGroup("查询与协作工作台", reads);
  renderGroup("受控写入操作", writes);

  if (workByRole?.entries.length) {
    const secondary = add(section, "div", undefined, "ph-nav-secondary");
    add(
      secondary,
      "span",
      "按单一职责查看工作明细：",
      "ph-nav-secondary-label",
    );
    const list = add(secondary, "div", undefined, "ph-nav-roles");
    for (const entry of workByRole.entries) {
      const control = button(
        list,
        entry.roleLabel,
        () => ctx.openRoleTool?.(entry.roleId, entry.tool),
        "btn-ghost btn-sm",
      );
      if (control) {
        control.title = "查看「" + entry.roleLabel + "」职责下的工作明细";
        control.setAttribute(
          "aria-label",
          workByRole.label + "（" + entry.roleLabel + "）",
        );
      }
    }
  }
}

export async function renderPersonalHome(container, ctx) {
  container.replaceChildren();
  const root = add(
    container,
    "div",
    undefined,
    "bzt-page workbench-home ph-page",
  );

  const head = add(root, "header", undefined, "page-head");
  const titleWrap = add(head, "div");
  const titleRow = add(titleWrap, "div", undefined, "page-title-row");
  add(titleRow, "h1", "个人待办", "page-title");
  if (ctx.readOnly) badge(titleRow, "只读视图", "muted");
  add(
    titleWrap,
    "p",
    (ctx.displayName || "本人") +
      " · 汇总本人任务与需求，按动作入口自动使用对应授权职责",
    "page-sub",
  );
  const headActions = add(head, "div", undefined, "page-head-actions");
  const reloadBtn = button(
    headActions,
    "重新读取",
    () => {
      void loadAll("sync");
    },
    "btn-secondary btn-sm",
  );

  const statusHost = add(root, "div", undefined, "ph-status-host");
  const kpiHost = add(root, "div", undefined, "kpi-grid-4 ph-kpi-grid");
  const mainGrid = add(root, "div", undefined, "ph-main-grid");
  const tasksCard = add(
    mainGrid,
    "section",
    undefined,
    "panel-card ph-tasks-card",
  );
  const sideStack = add(mainGrid, "div", undefined, "ph-side-stack");
  const toHandleCard = add(sideStack, "section", undefined, "panel-card");
  const risksCard = add(sideStack, "section", undefined, "panel-card");

  const secondaryGrid = add(root, "div", undefined, "ph-secondary-grid");
  const storiesCard = add(secondaryGrid, "section", undefined, "panel-card");
  const testingCard = add(secondaryGrid, "section", undefined, "panel-card");

  renderNavigationCard(root, ctx);

  let data = emptyData();
  let stage1 = { status: "loading", gaps: [], errorMessage: "" };
  let stage2 = { status: "idle", gaps: [], errorMessage: "" };
  let activeFilter = "all";
  let taskViewMode = "priority";
  let tasksExpanded = false;
  let runId = 0;

  const isCurrent = () => (ctx.current ? ctx.current() : true);
  const read = (groups, mode) =>
    mode
      ? ctx.call("get_my_work", { groups, markSeen: false }, mode)
      : ctx.call("get_my_work", { groups, markSeen: false });

  function renderStatusBanner() {
    statusHost.replaceChildren();
    const busy = stage1.status === "loading" || stage2.status === "loading";
    if (reloadBtn) reloadBtn.disabled = busy;

    const allGaps = [...stage1.gaps, ...stage2.gaps];
    const hasPartial =
      stage1.status === "partial" ||
      stage2.status === "partial" ||
      allGaps.length > 0;
    const hasError = stage1.status === "error" || stage2.status === "error";

    if (!busy && !hasPartial && !hasError) {
      statusHost.hidden = true;
      return;
    }
    statusHost.hidden = false;

    if (busy) {
      const strip = add(
        statusHost,
        "div",
        undefined,
        "bzt-alert tone-info ph-phase-strip",
      );
      addIcon(strip, "Clock", 15);
      const copy = add(strip, "div", undefined, "bzt-alert-body");
      add(
        copy,
        "strong",
        stage1.status === "loading"
          ? "正在读取个人任务与待处理事项…"
          : "任务与风险已就绪，正在补充需求与测试区块…",
      );
      add(
        copy,
        "div",
        stage1.status === "loading"
          ? "首屏优先拉取本人任务、待接收/评审与父任务风险。"
          : "您可以直接处理上方任务，需求与测试稍后自动补齐。",
        "alert-sub",
      );
    }

    if (stage1.status === "error") {
      const alert = add(statusHost, "div", undefined, "bzt-alert tone-warn");
      addIcon(alert, "TriangleAlert", 15);
      const copy = add(alert, "div", undefined, "bzt-alert-body");
      add(copy, "strong", stage1.errorMessage || "个人待办读取失败。");
      add(copy, "div", "未能读取任务与待办清单，请重试。", "alert-sub");
      button(
        alert,
        "重试任务",
        () => {
          void loadAll("sync");
        },
        "btn-warn btn-sm",
      );
      return;
    }

    if (stage2.status === "error") {
      const alert = add(statusHost, "div", undefined, "bzt-alert tone-warn");
      addIcon(alert, "TriangleAlert", 15);
      const copy = add(alert, "div", undefined, "bzt-alert-body");
      add(copy, "strong", stage2.errorMessage || "需求与测试区块读取失败。");
      add(
        copy,
        "div",
        "任务与待评审事项不受影响，可点击右侧按钮单独重试补齐需求。",
        "alert-sub",
      );
      button(
        alert,
        "重试需求",
        () => {
          void loadStage2(runId, "sync");
        },
        "btn-warn btn-sm",
      );
    }

    if (hasPartial) {
      const alert = add(statusHost, "div", undefined, "bzt-alert tone-warn");
      addIcon(alert, "TriangleAlert", 15);
      const copy = add(alert, "div", undefined, "bzt-alert-body");
      add(copy, "strong", "部分数据未能完整读取，以下仅覆盖已读取的范围。");
      if (allGaps.length) {
        const detail = add(copy, "details", undefined, "ph-gaps-detail");
        add(detail, "summary", "查看缺口明细（" + allGaps.length + " 项）");
        const list = add(detail, "ul");
        for (const gap of allGaps) {
          add(list, "li", gap?.reason || gap?.source || "部分记录暂不可用。");
        }
      }
      button(
        alert,
        "重试补齐",
        () => {
          void loadAll("sync");
        },
        "btn-warn btn-sm",
      );
    }
  }

  function renderKpis(tasks, newTaskIds) {
    kpiHost.replaceChildren();
    const pending1 = stage1.status === "loading";
    const error1 = stage1.status === "error";
    const s1Source = {
      data: !pending1 && !error1 ? data : undefined,
      completeness: stage1.status === "partial" ? "partial" : "complete",
    };
    const combinedSource = {
      data: !pending1 && !error1 ? data : undefined,
      completeness:
        stage1.status === "partial" || stage2.status !== "ready"
          ? "partial"
          : "complete",
    };

    const overdueCount = tasks.filter((t) => t.timeState === "overdue").length;
    const dueTodayCount = tasks.filter(
      (t) => t.timeState === "due_today",
    ).length;
    const attentionCount = tasks.filter(
      (t) => t.timeState === "due_soon" || t.timeState === "unscheduled",
    ).length;
    const handleList = uniqueById([
      ...(data.action.toReceive ?? []),
      ...(data.action.toReview ?? []),
      ...(data.waiting_ready ?? []),
    ]);

    function addMetricCard(label, value, hint, { click, tone, pending } = {}) {
      const card = add(
        kpiHost,
        click ? "button" : "div",
        undefined,
        click ? "kpi-card is-clickable" : "kpi-card",
      );
      if (click) {
        card.type = "button";
        card.addEventListener("click", click);
      }
      add(card, "div", label, "kpi-label");
      const num = add(
        card,
        "div",
        pending ? undefined : value,
        tone ? "kpi-num tabular workbench-" + tone : "kpi-num tabular",
      );
      if (pending) pendingBlock(num, "value");
      const foot = add(card, "div", undefined, "kpi-foot");
      add(foot, "span", hint);
      if (click) addIcon(foot, "ArrowRight", 13);
    }

    const selectFilter = (next) => {
      activeFilter = next;
      tasksExpanded = false;
      renderTasks(tasks, newTaskIds);
    };

    addMetricCard(
      "已逾期",
      count(s1Source, overdueCount),
      overdueCount > 0 ? "优先处理逾期任务" : emptyLabel(s1Source, "逾期任务"),
      {
        pending: pending1,
        tone:
          pending1 || error1
            ? undefined
            : overdueCount > 0
              ? "danger"
              : "success",
        click: () => selectFilter("overdue"),
      },
    );
    addMetricCard(
      "今日到期",
      count(s1Source, dueTodayCount),
      "今日到期不算逾期",
      {
        pending: pending1,
        tone: pending1 || error1 || dueTodayCount === 0 ? undefined : "warn",
        click: () => selectFilter("due_today"),
      },
    );
    addMetricCard(
      "临近 / 缺少排期",
      count(s1Source, attentionCount),
      newTaskIds.size > 0
        ? "含新到任务 " + count(s1Source, newTaskIds.size) + " 项"
        : "临近截止与待设定日期",
      {
        pending: pending1,
        click: () => selectFilter("attention"),
      },
    );
    addMetricCard(
      "待接收与评审",
      count(combinedSource, handleList.length),
      stage2.status === "loading"
        ? "正在补充未就绪需求…"
        : "待接收 · 待评审 · 未就绪",
      {
        pending: pending1,
        tone:
          pending1 || error1 || handleList.length === 0 ? undefined : "warn",
      },
    );
  }

  function renderTasks(tasks, newTaskIds) {
    tasksCard.replaceChildren();
    const head = add(tasksCard, "div", undefined, "panel-head");
    const titleWrap = add(head, "div", undefined, "workbench-panel-heading");
    const titleRow = add(titleWrap, "div", undefined, "page-title-row");
    add(titleRow, "h2", "我的任务", "panel-title");
    const s1Source = {
      data:
        stage1.status !== "loading" && stage1.status !== "error"
          ? data
          : undefined,
      completeness: stage1.status === "partial" ? "partial" : "complete",
    };
    badge(titleRow, count(s1Source, tasks.length, " 项"), "primary");
    add(
      titleWrap,
      "p",
      "按服务端时间状态排优先级，明确每条任务的所属需求并直达详情或改期。",
      "panel-sub",
    );

    const seg = add(head, "div", undefined, "segmented-tabs");
    for (const [modeId, modeLabel] of [
      ["priority", "按优先级"],
      ["story", "按所属需求"],
    ]) {
      const btn = button(
        seg,
        modeLabel,
        () => {
          taskViewMode = modeId;
          renderTasks(tasks, newTaskIds);
        },
        "seg-tab" + (taskViewMode === modeId ? " is-active" : ""),
      );
      btn?.setAttribute("aria-pressed", String(taskViewMode === modeId));
    }

    if (stage1.status === "loading") {
      pendingItems(tasksCard, { group: true, tag: true, actions: 1 });
      return;
    }
    if (stage1.status === "error") {
      const box = add(tasksCard, "div", undefined, "empty-state-action");
      add(
        box,
        "p",
        stage1.errorMessage || "任务清单读取失败。",
        "empty-inline",
      );
      button(
        box,
        "重试任务",
        () => {
          void loadAll("sync");
        },
        "btn-secondary btn-sm",
      );
      return;
    }

    const filterCounts = {
      all: tasks.length,
      overdue: tasks.filter((t) => t.timeState === "overdue").length,
      due_today: tasks.filter((t) => t.timeState === "due_today").length,
      attention: tasks.filter(
        (t) => t.timeState === "due_soon" || t.timeState === "unscheduled",
      ).length,
      new: tasks.filter((t) => newTaskIds.has(t.id)).length,
    };

    const filterRow = add(tasksCard, "div", undefined, "filter-pills-row");
    for (const [key, label] of [
      ["all", "全部"],
      ["overdue", "已逾期"],
      ["due_today", "今日到期"],
      ["attention", "临近 / 未排期"],
      ["new", "新到达"],
    ]) {
      const control = button(
        filterRow,
        label + " (" + count(s1Source, filterCounts[key]) + ")",
        () => {
          activeFilter = key;
          tasksExpanded = false;
          renderTasks(tasks, newTaskIds);
        },
        "filter-pill-btn" + (activeFilter === key ? " is-active" : ""),
      );
      control?.setAttribute("aria-pressed", String(activeFilter === key));
    }

    const filtered = tasks.filter((task) => {
      if (activeFilter === "all") return true;
      if (activeFilter === "new") return newTaskIds.has(task.id);
      if (activeFilter === "attention") {
        return (
          task.timeState === "due_soon" || task.timeState === "unscheduled"
        );
      }
      return task.timeState === activeFilter;
    });

    if (!filtered.length) {
      const box = add(tasksCard, "div", undefined, "empty-state-action");
      add(
        box,
        "p",
        emptyLabel(
          s1Source,
          activeFilter === "all" ? "待处理任务" : "匹配任务",
        ),
        "empty-inline",
      );
      if (activeFilter !== "all") {
        button(
          box,
          "查看全部任务",
          () => {
            activeFilter = "all";
            renderTasks(tasks, newTaskIds);
          },
          "btn-secondary btn-sm",
        );
      }
      return;
    }

    const visible = tasksExpanded ? filtered : filtered.slice(0, taskListLimit);

    if (taskViewMode === "story") {
      const groups = new Map();
      for (const task of visible) {
        const key =
          typeof task.story?.id === "number"
            ? "story:" + task.story.id
            : "unlinked";
        let group = groups.get(key);
        if (!group) {
          group = {
            key,
            story: task.story,
            items: [],
            topRank: taskPriorityRank(task),
          };
          groups.set(key, group);
        }
        group.items.push(task);
        group.topRank = Math.min(group.topRank, taskPriorityRank(task));
      }
      const orderedGroups = [...groups.values()].sort((a, b) => {
        if (!a.story && b.story) return 1;
        if (a.story && !b.story) return -1;
        return a.topRank - b.topRank;
      });
      for (const group of orderedGroups) {
        const box = add(tasksCard, "div", undefined, "ph-story-group");
        const groupHead = add(box, "div", undefined, "ph-story-group-head");
        const left = add(groupHead, "div", undefined, "page-title-row");
        if (group.story) {
          add(left, "span", "#" + group.story.id, "mono req-id");
          add(left, "strong", group.story.title || "未命名需求");
        } else {
          add(left, "strong", "未关联需求的任务");
        }
        badge(left, group.items.length + " 项", "muted");
        if (group.story && ctx.openStory) {
          button(
            groupHead,
            "查看需求",
            () => ctx.openStory(group.story.id),
            "btn-ghost btn-sm",
          );
        }
        const ul = add(box, "ul", undefined, "item-list ph-task-list");
        for (const task of group.items) {
          renderTaskRow(ul, task, { isNew: newTaskIds.has(task.id), ctx });
        }
      }
    } else {
      const ul = add(tasksCard, "ul", undefined, "item-list ph-task-list");
      for (const task of visible) {
        renderTaskRow(ul, task, { isNew: newTaskIds.has(task.id), ctx });
      }
    }

    if (filtered.length > taskListLimit) {
      const foot = add(tasksCard, "div", undefined, "ph-list-footer");
      button(
        foot,
        tasksExpanded
          ? "收起部分任务"
          : "展开全部（共 " + filtered.length + " 项）",
        () => {
          tasksExpanded = !tasksExpanded;
          renderTasks(tasks, newTaskIds);
        },
        "btn-ghost btn-sm",
      );
    }
  }

  function renderToHandle() {
    toHandleCard.replaceChildren();
    const head = add(toHandleCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(titleRow, "h2", "待接收与评审", "panel-title");

    if (stage1.status === "loading") {
      pendingItems(toHandleCard, { tag: true, actions: 0 });
      return;
    }
    if (stage1.status === "error") {
      add(toHandleCard, "p", "待接收与评审暂未能读取。", "empty-inline");
      return;
    }

    const combined = [];
    const seen = new Set();
    const pushItem = (story, kindLabel, kindTone) => {
      if (!story || (typeof story.id === "number" && seen.has(story.id)))
        return;
      if (typeof story.id === "number") seen.add(story.id);
      combined.push({ story, kindLabel, kindTone });
    };
    for (const story of data.action.toReceive ?? [])
      pushItem(story, "待接收", "primary");
    for (const story of data.action.toReview ?? [])
      pushItem(story, "待评审", "purple");
    for (const story of data.waiting_ready ?? [])
      pushItem(story, "未就绪", "warn");

    const source = {
      data,
      completeness:
        stage1.status === "partial" || stage2.status !== "ready"
          ? "partial"
          : "complete",
    };
    badge(titleRow, count(source, combined.length, " 项"), "primary");
    if (stage2.status === "loading") {
      badge(head, "正在补充未就绪需求…", "muted");
    }

    if (!combined.length) {
      add(
        toHandleCard,
        "p",
        stage2.status === "loading"
          ? "正在检查未就绪需求…"
          : emptyLabel(source, "待接收或待评审事项"),
        "empty-inline",
      );
    } else {
      const ul = add(toHandleCard, "ul", undefined, "item-list");
      for (const { story, kindLabel, kindTone } of combined.slice(0, 6)) {
        const li = add(ul, "li", undefined, "item-row");
        const main = add(li, "div", undefined, "item-row-main");
        const rowTitle = add(main, "div", undefined, "item-row-title");
        badge(rowTitle, kindLabel, kindTone);
        if (typeof story.id === "number") {
          add(rowTitle, "span", "#" + story.id, "mono req-id");
        }
        if (typeof story.id === "number" && ctx.openStory) {
          button(
            rowTitle,
            titleOf(story),
            () => ctx.openStory(story.id),
            "title-link-btn",
          );
        } else {
          add(rowTitle, "span", titleOf(story));
        }
        const meta = [
          story.waitingFor
            ? "等待 " + person(story.waitingFor)
            : story.currentOwner
              ? "当前跟进 " + person(story.currentOwner)
              : "",
          story.feedbackBy ? "反馈：" + story.feedbackBy : "",
        ]
          .filter(Boolean)
          .join(" · ");
        if (meta) add(main, "span", meta, "item-row-sub");
        if (story.url) {
          externalLink(
            add(li, "div", undefined, "row-actions"),
            "禅道",
            story.url,
            "btn-ghost btn-sm",
          );
        }
      }
      if (combined.length > 6) {
        add(
          toHandleCard,
          "p",
          "另有 " + (combined.length - 6) + " 项，可在对应工作台查看。",
          "panel-sub",
        );
      }
    }

    if (stage2.status === "error") {
      const note = add(toHandleCard, "div", undefined, "ph-inline-retry");
      add(
        note,
        "span",
        "未就绪需求补充失败，以上为任务阶段已读条目。",
        "panel-sub",
      );
      button(
        note,
        "重试需求",
        () => {
          void loadStage2(runId, "sync");
        },
        "btn-ghost btn-sm",
      );
    }
  }

  function renderParentRisks() {
    risksCard.replaceChildren();
    const head = add(risksCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(titleRow, "h2", "父任务风险", "panel-title");

    if (stage1.status === "loading") {
      pendingItems(risksCard, { tag: false, actions: 0 });
      return;
    }
    if (stage1.status === "error") {
      add(risksCard, "p", "父任务风险暂未能读取。", "empty-inline");
      return;
    }

    const risks = data.parentRisks ?? [];
    const s1Source = {
      data,
      completeness: stage1.status === "partial" ? "partial" : "complete",
    };
    badge(
      titleRow,
      count(s1Source, risks.length, " 项"),
      risks.length ? "danger" : "success",
    );

    if (!risks.length) {
      add(risksCard, "p", emptyLabel(s1Source, "父任务风险"), "empty-inline");
      return;
    }
    const ul = add(risksCard, "ul", undefined, "item-list");
    for (const risk of risks.slice(0, 6)) {
      const task = risk?.task;
      const riskId = task?.id ?? risk?.object?.id;
      const riskUrl = task?.url;
      const li = add(ul, "li", undefined, "item-row");
      const main = add(li, "div", undefined, "item-row-main");
      const titleRowNode = add(main, "div", undefined, "item-row-title");
      badge(titleRowNode, "风险", "danger");
      if (typeof riskId === "number") {
        add(titleRowNode, "span", "#" + riskId, "mono req-id");
      }
      add(titleRowNode, "span", titleOf(risk));
      if (task?.story) renderStoryRelation(main, task.story, ctx);
      if (risk?.reason) add(main, "span", risk.reason, "item-row-sub");
      if (riskUrl) {
        externalLink(
          add(li, "div", undefined, "row-actions"),
          "禅道",
          riskUrl,
          "btn-ghost btn-sm",
        );
      }
    }
  }

  function renderStories(tasks) {
    storiesCard.replaceChildren();
    const head = add(storiesCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(titleRow, "h2", "我的需求", "panel-title");

    if (
      stage1.status === "loading" ||
      stage2.status === "idle" ||
      stage2.status === "loading"
    ) {
      add(storiesCard, "p", "正在读取需求…", "panel-sub");
      pendingItems(storiesCard, { tag: true, actions: 0 });
      return;
    }
    if (stage1.status === "error") {
      add(storiesCard, "p", "请先重试读取个人任务与待办。", "empty-inline");
      return;
    }
    if (stage2.status === "error") {
      const box = add(storiesCard, "div", undefined, "empty-state-action");
      add(box, "p", "需求读取失败，请稍后重试。", "empty-inline");
      button(
        box,
        "重试需求",
        () => {
          void loadStage2(runId, "sync");
        },
        "btn-secondary btn-sm",
      );
      return;
    }

    const linkedTaskCount = new Map();
    for (const task of tasks) {
      if (typeof task.story?.id === "number") {
        linkedTaskCount.set(
          task.story.id,
          (linkedTaskCount.get(task.story.id) ?? 0) + 1,
        );
      }
    }

    const mergedStories = new Map();
    const attach = (story, tagLabel, tagTone) => {
      if (!story || typeof story.id !== "number") return;
      const existing = mergedStories.get(story.id);
      if (existing) {
        if (!existing.tags.some(([label]) => label === tagLabel)) {
          existing.tags.push([tagLabel, tagTone]);
        }
      } else {
        mergedStories.set(story.id, { story, tags: [[tagLabel, tagTone]] });
      }
    };
    for (const story of data.new.filter(storyOf))
      attach(story, "新到", "primary");
    for (const story of data.maintained ?? [])
      attach(story, "我维护", "purple");
    for (const story of data.raised ?? []) attach(story, "我提出", "primary");

    const rows = [...mergedStories.values()];
    const s2Source = {
      data,
      completeness: stage2.status === "partial" ? "partial" : "complete",
    };
    badge(titleRow, count(s2Source, rows.length, " 条"), "primary");

    if (!rows.length) {
      add(
        storiesCard,
        "p",
        emptyLabel(s2Source, "维护或提出的需求"),
        "empty-inline",
      );
      return;
    }

    const ul = add(storiesCard, "ul", undefined, "item-list");
    for (const { story, tags } of rows.slice(0, 6)) {
      const li = add(ul, "li", undefined, "item-row");
      const main = add(li, "div", undefined, "item-row-main");
      const rowTitle = add(main, "div", undefined, "item-row-title");
      for (const [label, tone] of tags.slice(0, 2)) {
        badge(rowTitle, label, tone);
      }
      add(rowTitle, "span", "#" + story.id, "mono req-id");
      if (ctx.openStory) {
        button(
          rowTitle,
          titleOf(story),
          () => ctx.openStory(story.id),
          "title-link-btn",
        );
      } else {
        add(rowTitle, "span", titleOf(story));
      }
      if (story.progress) {
        badge(rowTitle, progressTitle(story.progress), "muted");
      }
      const taskCount = linkedTaskCount.get(story.id) ?? 0;
      const subParts = [
        story.currentOwner ? "当前跟进：" + person(story.currentOwner) : "",
        story.nextStage
          ? "下一步：" +
            story.nextStage +
            (story.nextDeadline ? "（" + story.nextDeadline + "）" : "")
          : "",
        taskCount > 0 ? "关联我的 " + taskCount + " 项任务" : "",
      ].filter(Boolean);
      if (subParts.length)
        add(main, "span", subParts.join(" · "), "item-row-sub");
    }
    if (rows.length > 6) {
      add(
        storiesCard,
        "p",
        "另有 " + (rows.length - 6) + " 条需求，可在对应工作台查看全部。",
        "panel-sub",
      );
    }
  }

  function renderTesting() {
    testingCard.replaceChildren();
    const head = add(testingCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(titleRow, "h2", "测试与验收", "panel-title");

    if (
      stage1.status === "loading" ||
      stage2.status === "idle" ||
      stage2.status === "loading"
    ) {
      add(testingCard, "p", "正在读取测试与验收…", "panel-sub");
      pendingItems(testingCard, { tag: true, actions: 0 });
      return;
    }
    if (stage1.status === "error") {
      add(testingCard, "p", "请先重试读取个人任务与待办。", "empty-inline");
      return;
    }
    if (stage2.status === "error") {
      const box = add(testingCard, "div", undefined, "empty-state-action");
      add(box, "p", "需求读取失败，请稍后重试。", "empty-inline");
      button(
        box,
        "重试需求",
        () => {
          void loadStage2(runId, "sync");
        },
        "btn-secondary btn-sm",
      );
      return;
    }

    const entries = [];
    const seen = new Set();
    const pushTask = (task, label, tone) => {
      if (!task || (typeof task.id === "number" && seen.has(task.id))) return;
      if (typeof task.id === "number") seen.add(task.id);
      entries.push({ task, label, tone });
    };
    for (const task of data.can_start.tests ?? [])
      pushTask(task, "可开测", "success");
    for (const task of data.can_start.upcomingTests ?? [])
      pushTask(task, "即将开测", "primary");
    for (const task of data.can_start.acceptDeliver ?? [])
      pushTask(task, "待验收交付", "warn");

    const s2Source = {
      data,
      completeness: stage2.status === "partial" ? "partial" : "complete",
    };
    badge(titleRow, count(s2Source, entries.length, " 项"), "primary");

    if (!entries.length) {
      add(
        testingCard,
        "p",
        emptyLabel(s2Source, "可开测、即将开测或待验收交付的事项"),
        "empty-inline",
      );
      return;
    }

    const ul = add(testingCard, "ul", undefined, "item-list");
    for (const { task, label, tone } of entries.slice(0, 6)) {
      renderTaskRow(ul, task, {
        isNew: false,
        ctx,
        sourceBadge: { label, tone },
      });
    }
    if (entries.length > 6) {
      add(
        testingCard,
        "p",
        "另有 " + (entries.length - 6) + " 项，进入对应工作台查看。",
        "panel-sub",
      );
    }
  }

  function redrawAll() {
    const tasks = collectTasks(data);
    const newTaskIds = new Set(
      (data.new ?? [])
        .filter((item) => !storyOf(item) && typeof item.id === "number")
        .map((item) => item.id),
    );
    renderStatusBanner();
    renderKpis(tasks, newTaskIds);
    renderTasks(tasks, newTaskIds);
    renderToHandle();
    renderParentRisks();
    renderStories(tasks);
    renderTesting();
  }

  async function loadStage2(currentRun, mode) {
    if (!isCurrent() || currentRun !== runId) return;
    stage2 = { status: "loading", gaps: [], errorMessage: "" };
    redrawAll();
    try {
      const rest = await read(restGroups, mode);
      if (!isCurrent() || currentRun !== runId) return;
      merge(data, rest?.data ?? {});
      const gaps = Array.isArray(rest?.gaps) ? rest.gaps : [];
      stage2 = {
        status:
          rest?.completeness === "partial" || gaps.length > 0
            ? "partial"
            : "ready",
        gaps,
        errorMessage: "",
      };
      root.setAttribute("data-home-complete", "true");
      redrawAll();
    } catch (error) {
      if (!isCurrent() || currentRun !== runId) return;
      stage2 = {
        status: "error",
        gaps: [],
        errorMessage: error?.message ?? "需求区块读取失败。",
      };
      redrawAll();
    }
  }

  async function loadAll(mode) {
    const currentRun = ++runId;
    data = emptyData();
    stage1 = { status: "loading", gaps: [], errorMessage: "" };
    stage2 = { status: "idle", gaps: [], errorMessage: "" };
    redrawAll();

    let first;
    try {
      first = await read(firstGroups, mode);
    } catch (error) {
      if (!isCurrent() || currentRun !== runId) return;
      stage1 = {
        status: "error",
        gaps: [],
        errorMessage: error?.message ?? "个人待办读取失败。",
      };
      stage2 = { status: "idle", gaps: [], errorMessage: "" };
      redrawAll();
      return;
    }
    if (!isCurrent() || currentRun !== runId) return;
    merge(data, first?.data ?? {});
    const gaps = Array.isArray(first?.gaps) ? first.gaps : [];
    stage1 = {
      status:
        first?.completeness === "partial" || gaps.length > 0
          ? "partial"
          : "ready",
      gaps,
      errorMessage: "",
    };
    // 首屏核心业务数据（本人任务、待接收与评审、父任务风险）已完整可用。
    root.setAttribute("data-home-ready", "true");
    await loadStage2(currentRun, mode);
  }

  ctx.onSync?.(() => loadAll("sync"));
  await loadAll();
}
