import {
  add,
  addIcon,
  badge,
  button,
  count,
  externalLink,
  person,
  progressTitle,
  stageLabels,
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

// 时间和阶段是同一件事的两个侧面。复用任务编号合并，不凭标题去重。
function stageActions(data) {
  const byId = new Map();
  for (const [items, label, action] of [
    [data.can_start.tests, "可开测", "核对提测范围后，在禅道开始测试"],
    [data.can_start.upcomingTests, "即将开测", "等待上游完成，先准备用例"],
    [data.can_start.acceptDeliver, "待验收交付", "核对测试结果与验收条件"],
  ]) {
    for (const task of items ?? []) {
      if (typeof task?.id !== "number" || task.isParent || byId.has(task.id))
        continue;
      byId.set(task.id, { task, label, action });
    }
  }
  return byId;
}

function collectTasks(data) {
  const actions = stageActions(data);
  const action = data.action ?? {};
  const newTasks = (data.new ?? []).filter((item) => !storyOf(item));
  const raw = uniqueById([
    ...(action.overdue ?? []),
    ...(action.dueToday ?? []),
    ...(action.dueSoon ?? []),
    ...(action.unscheduled ?? []),
    ...newTasks,
    ...[...actions.values()].map(({ task }) => task),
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
      const phase = actions.get(task.id);
      if (phase)
        task = { ...task, phase: { label: phase.label, action: phase.action } };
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

const taskActions = new Map([
  ["wait", "核对前置条件，确认后在禅道开始"],
  ["doing", "进行中，在禅道更新进度"],
  ["pause", "已暂停，核对阻塞原因"],
]);
const storyActions = new Map([
  ["无法判断", "证据不足，请核对需求详情"],
  ["已关闭·证据缺失", "证据不足，请核对需求详情"],
  ["待传递", "核对评审结论与接收人，再移交研发"],
  ["待移交", "核对设计范围与验收条件，准备移交研发"],
  ["已移交", "打开关联研发需求，核对接收和测试进展"],
  ["待接收", "联系接收人核对拆解"],
  ["待验收", "按验收条件核对结果"],
  ["可关闭", "核对验收记录与关闭条件"],
  ["待交付", "核对交付范围与时间"],
]);

// 只用当前维护、提出与待处理列表。新到事件中的指派人可能已经变化。
function designWork(data, account) {
  const queue = [];
  const following = [];
  const seen = new Set();
  for (const [items, label, hint] of [
    [data.action.toReview, "待评审", "核对方案和验收条件，在禅道评审"],
    [data.action.toReceive, "待接收", "核对移交范围与阶段拆解"],
    [data.waiting_ready, "未就绪", "等待补齐材料"],
  ]) {
    for (const story of items) {
      if (seen.has(story.id)) continue;
      seen.add(story.id);
      queue.push({
        story,
        label,
        hint: story.waitingFor
          ? "等待 " + person(story.waitingFor) + " 补齐材料"
          : hint,
      });
    }
  }
  for (const story of uniqueById([...data.maintained, ...data.raised])) {
    if (story.status === "closed" || seen.has(story.id)) continue;
    const stage = story.progress?.value;
    const owner = story.currentOwner?.account;
    if (
      account &&
      owner === account &&
      story.category === "design" &&
      story.status === "active" &&
      ["待移交", "待传递"].includes(stage)
    ) {
      queue.push({
        story,
        label: progressTitle(story.progress),
        hint: storyActions.get(stage),
        transfer: true,
      });
    } else if ((owner && owner !== account) || stage === "已移交") {
      following.push({
        story,
        hint: ["待移交", "待传递"].includes(stage)
          ? "与当前处理人核对交接安排"
          : undefined,
      });
    }
  }
  // 刚移交的需求通常还没有任务日期。不让它排到所有按期推进的事项后面。
  function followRank(story) {
    const rank = timeStateMap.get(story.nextTimeState)?.rank ?? 5;
    return story.progress?.value === "待接收" ? Math.min(rank, 3) : rank;
  }
  following.sort(
    ({ story: a }, { story: b }) =>
      followRank(a) - followRank(b) ||
      (a.nextDeadline ?? "9999-12-31").localeCompare(
        b.nextDeadline ?? "9999-12-31",
      ) ||
      a.id - b.id,
  );
  return { queue, following };
}

function renderTaskRow(list, task, { isNew, ctx }) {
  const row = add(list, "li", undefined, "item-row ph-task-row");
  const main = add(row, "div", undefined, "item-row-main");
  const titleRow = add(main, "div", undefined, "item-row-title");
  const state = timeStateLabel(task);
  row.setAttribute("data-urgency", task.timeState ?? "unknown");
  badge(titleRow, state.label, state.tone);
  if (task.phase) badge(titleRow, task.phase.label, "primary");
  if (isNew) badge(titleRow, "新到", "primary");
  if (typeof task.id === "number") {
    add(titleRow, "span", "#" + task.id, "mono req-id");
  }
  add(titleRow, "span", titleOf(task), "ph-item-name");
  if (!task.phase && task.stage && stageLabels[task.stage]) {
    badge(
      titleRow,
      stageLabels[task.stage] +
        (task.stageLevel === "inferred" ? "（推测）" : ""),
      "muted",
    );
  }
  const action = task.phase?.action ?? taskActions.get(task.status);
  if (action) add(main, "span", action, "ph-action-line");
  renderStoryRelation(main, task.story, ctx);
  const metaParts = [
    "截止 " + (task.deadline || "未设定"),
    typeof task.left === "number" ? "剩余 " + task.left + "h" : "",
    task.execution?.name,
  ].filter(Boolean);
  add(main, "span", metaParts.join(" · "), "item-row-sub ph-task-dates");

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
  add(copy, "p", "选择要做的事，再按需要选择职责。", "panel-sub");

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
  const feedbackOnly = ctx.serverMode && ctx.role?.id === "FB";
  const designer = ["DS", "DM"].includes(ctx.role?.id);
  const staged = ctx.serverMode && !feedbackOnly;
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
  const priorityNote = add(titleWrap, "p", undefined, "ph-priority-note");
  priorityNote.setAttribute("aria-live", "polite");
  const headActions = add(head, "div", undefined, "page-head-actions");
  const jump = designer
    ? button(
        headActions,
        "交接与跟进",
        () => {
          toHandleCard.focus({ preventScroll: true });
          toHandleCard.scrollIntoView({ block: "start" });
        },
        "btn-secondary btn-sm ph-jump",
      )
    : undefined;
  const reloadBtn = button(
    headActions,
    "重新读取",
    () => {
      void loadAll("sync");
    },
    "btn-secondary btn-sm",
  );

  const statusHost = add(root, "div", undefined, "ph-status-host");
  const mainGrid = add(
    root,
    "div",
    undefined,
    feedbackOnly ? "ph-feedback-grid" : "ph-main-grid",
  );
  const primaryStack = add(mainGrid, "div", undefined, "ph-primary-stack");
  const tasksCard = add(
    primaryStack,
    "section",
    undefined,
    "panel-card ph-tasks-card",
  );
  const storiesCard = add(
    primaryStack,
    "section",
    undefined,
    "panel-card ph-stories-card",
  );
  const sideStack = add(mainGrid, "div", undefined, "ph-side-stack");
  const toHandleCard = add(
    sideStack,
    "section",
    undefined,
    "panel-card ph-handoff",
  );
  const risksCard = add(sideStack, "section", undefined, "panel-card ph-risks");
  if (designer) {
    toHandleCard.setAttribute("tabindex", "-1");
    toHandleCard.setAttribute("aria-label", "设计交接与跟进");
  }
  if (feedbackOnly) {
    primaryStack.replaceChildren(storiesCard);
    mainGrid.replaceChildren(primaryStack);
  }
  renderNavigationCard(root, ctx);

  let data = emptyData();
  const followUps = new Map();
  let maintenanceHint;
  function rememberEvidence(result) {
    maintenanceHint = undefined;
    for (const { field, level, basis } of result?.inferences ?? []) {
      if (field === "maintained" && !feedbackOnly)
        maintenanceHint =
          result.hints?.find((hint) => hint.startsWith("所选月有")) ??
          "部分未关闭需求的正文角色标签尚未核对，仅在正文指定你维护的需求可能漏列。";
      if (typeof field === "string" && field.endsWith(":followUp"))
        followUps.set(field, (level === "inferred" ? "推测：" : "") + basis);
    }
  }
  let stage1 = { status: "loading", gaps: [], errorMessage: "" };
  let stage2 = { status: "idle", gaps: [], errorMessage: "" };
  let activeFilter = "all";
  let taskViewMode = "priority";
  let tasksExpanded = false;
  let storiesExpanded = false;
  let incomingExpanded = false;
  let followingExpanded = false;
  let risksExpanded = false;
  let runId = 0;

  const inbox = () => [...data.action.toReceive, ...data.action.toReview];
  const isCurrent = () => (ctx.current ? ctx.current() : true);
  const read = (groups, mode) => {
    const input = staged
      ? {
          homeView: groups === firstGroups ? "priorities" : "full",
          markSeen: false,
        }
      : { groups: feedbackOnly ? ["raised"] : groups, markSeen: false };
    return mode
      ? ctx.call("get_my_work", input, mode)
      : ctx.call("get_my_work", input);
  };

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
        feedbackOnly
          ? "正在读取我提出的需求…"
          : staged && stage2.status === "loading"
            ? "正在核对交接、评审、测试和需求进展…"
            : stage1.status === "loading"
              ? "正在读取个人任务与待处理事项…"
              : "任务与风险已就绪，正在补充需求与测试区块…",
      );
      add(
        copy,
        "div",
        feedbackOnly
          ? "只显示本人提出且当前可见的需求。"
          : staged
            ? stage1.status === "loading"
              ? "先核对本人任务与父任务风险。"
              : inbox().length
                ? "可先打开已核实的评审或接收事项，其他需求仍在核对。"
                : "可先查看已核实的任务，其他事项仍在核对。"
            : stage1.status === "loading"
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

  function renderPriority(tasks, collaboration) {
    if (feedbackOnly) {
      priorityNote.textContent = "跟进你提出的需求，查看当前处理人和下一步。";
      return;
    }
    if (stage1.status === "loading") {
      priorityNote.textContent = "正在核对本人任务与交接…";
      return;
    }
    if (stage1.status === "error") {
      priorityNote.textContent = "任务读取失败，暂时无法判断优先顺序。";
      return;
    }
    const limited =
      stage1.status === "partial" ||
      ["error", "partial"].includes(stage2.status);
    const urgent = tasks.filter((t) => t.timeState === "overdue").length;
    const today = tasks.filter((t) => t.timeState === "due_today").length;
    const incoming = uniqueById(inbox()).length;
    const summary = [];
    if (urgent) summary.push("先跟进 " + urgent + " 项逾期任务");
    if (today) summary.push(today + " 项任务今天到期");
    if (incoming) summary.push(incoming + " 条需求待接收或评审");
    if (collaboration) {
      const pending = collaboration.queue.filter(
        ({ transfer }) => transfer,
      ).length;
      if (pending) summary.push(pending + " 条设计待交接");
    }
    if (!summary.length && tasks.length)
      summary.push("查看 " + tasks.length + " 项任务的下一步");
    if (!summary.length && data.waiting_ready.length)
      summary.push("跟进尚未就绪的需求");
    if (!summary.length && (data.maintained.length || data.raised.length))
      summary.push("查看你维护或提出的需求进展");
    priorityNote.textContent = summary.length
      ? (limited ? "已核实范围内，" : "") + summary.join("，") + "。"
      : limited
        ? "仅显示已核实内容，请先检查读取缺口。"
        : stage2.status !== "ready"
          ? "正在核对需求、测试与验收…"
          : "当前没有需要你处理的事项。";
  }

  function expandList(card, remaining, expanded, unit, onToggle) {
    if (remaining <= 0) return;
    const ctl = button(
      add(card, "div", undefined, "ph-list-footer"),
      expanded ? "收起" : "展开其余 " + remaining + unit,
      onToggle,
      "btn-ghost btn-sm",
    );
    ctl.setAttribute("aria-expanded", String(expanded));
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
      completeness:
        stage1.status === "partial" ||
        stage2.status === "partial" ||
        stage2.status === "error"
          ? "partial"
          : "complete",
    };
    badge(titleRow, count(s1Source, tasks.length, " 项"), "primary");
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
      quality: tasks.filter((t) => t.phase).length,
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
      ["quality", "测试与验收"],
    ]) {
      if (filterCounts[key] === 0 && key !== "all" && activeFilter !== key)
        continue;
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

    if (stage2.status === "partial" && !filterCounts.quality)
      add(
        tasksCard,
        "p",
        emptyLabel(
          { completeness: "partial" },
          "可开测、即将开测或待验收交付的事项",
        ),
        "empty-inline",
      );
    const filtered = tasks.filter((task) => {
      if (activeFilter === "all") return true;
      if (activeFilter === "new") return newTaskIds.has(task.id);
      if (activeFilter === "quality") return Boolean(task.phase);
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
        staged && stage2.status === "loading"
          ? "正在核对完整任务与阶段信息…"
          : emptyLabel(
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

  function renderDesignWork({ queue, following }, title) {
    const limited = stage1.status !== "ready" || stage2.status !== "ready";
    const source = { data, completeness: limited ? "partial" : "complete" };
    badge(title, count(source, queue.length, " 条"), "primary");
    if (limited)
      add(
        toHandleCard,
        "p",
        "仅显示已核实的事项，请查看读取缺口。",
        "panel-sub",
      );
    const list = (items, expanded, toggle) => {
      const ul = add(toHandleCard, "ul", undefined, "ph-collaboration");
      for (const { story, label, hint } of expanded
        ? items
        : items.slice(0, 4)) {
        const row = add(ul, "li");
        const line = add(row, "div", undefined, "item-row-title");
        const followUp = followUps.get("story:" + story.id + ":followUp");
        const timing = timeStateMap.get(story.nextTimeState);
        const stage = stageLabels[story.nextStage] || "下一项任务";
        if (label) badge(line, label, "primary");
        else if (
          !followUp ||
          !["测试中", "研发中", "待测试"].includes(story.progress?.value)
        )
          badge(line, progressTitle(story.progress), "muted");
        if (timing && story.nextTimeState !== "on_track")
          badge(line, stage + " · " + timing.label, timing.tone);
        add(line, "span", "#" + story.id, "mono req-id");
        if (ctx.openStory)
          button(
            row,
            titleOf(story),
            () => ctx.openStory(story.id),
            "title-link-btn",
          );
        else if (story.url)
          externalLink(row, titleOf(story), story.url, "ph-story-link");
        else add(row, "strong", titleOf(story));
        const details = [
          !label &&
          story.currentOwner?.account !== ctx.account &&
          story.currentOwner
            ? "当前处理人 " + person(story.currentOwner)
            : "",
          story.nextDeadline ? stage + "截止 " + story.nextDeadline : "",
        ].filter(Boolean);
        if (details.length)
          add(row, "span", details.join(" · "), "item-row-sub");
        const next =
          hint || followUp || storyActions.get(story.progress?.value);
        if (next) add(row, "span", next, "ph-action-line");
      }
      expandList(toHandleCard, items.length - 4, expanded, " 条", toggle);
    };
    if (queue.length)
      list(queue, incomingExpanded, () => {
        incomingExpanded = !incomingExpanded;
        renderToHandle();
      });
    else if (!limited)
      add(
        toHandleCard,
        "p",
        "暂时没有需要你接收、评审或移交的需求。",
        "panel-sub",
      );
    if (following.length) {
      const sub = add(toHandleCard, "div", undefined, "page-title-row");
      add(sub, "h2", "我在跟进", "panel-title");
      badge(sub, count(source, following.length, " 条"), "muted");
      list(following, followingExpanded, () => {
        followingExpanded = !followingExpanded;
        renderToHandle();
      });
    }
  }

  function renderToHandle(
    collaboration = designer ? designWork(data, ctx.account) : undefined,
  ) {
    toHandleCard.replaceChildren();
    const head = add(toHandleCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(titleRow, "h2", designer ? "设计交接" : "待接收与评审", "panel-title");

    if (stage1.status === "loading") {
      pendingItems(toHandleCard, { tag: true, actions: 0 });
      return;
    }
    if (stage1.status === "error") {
      add(toHandleCard, "p", "待接收与评审暂未能读取。", "empty-inline");
      return;
    }
    if (staged && stage2.status === "loading" && !inbox().length) {
      add(toHandleCard, "p", "正在核对交接与评审…", "panel-sub");
      pendingItems(toHandleCard, { tag: true, actions: 0 });
      return;
    }

    if (collaboration && ["ready", "partial"].includes(stage2.status)) {
      renderDesignWork(collaboration, titleRow);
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
      for (const { story, kindLabel, kindTone } of incomingExpanded
        ? combined
        : combined.slice(0, 6)) {
        const li = add(ul, "li", undefined, "item-row");
        const main = add(li, "div", undefined, "item-row-main");
        const rowTitle = add(main, "div", undefined, "item-row-title");
        badge(rowTitle, kindLabel, kindTone);
        if (data.maintained.some((s) => s.id === story.id))
          badge(rowTitle, "我维护", "muted");
        if (data.raised.some((s) => s.id === story.id))
          badge(rowTitle, "我提出", "muted");
        const note = followUps.get("story:" + story.id + ":followUp");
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
          story.product?.name,
          kindLabel === "待接收"
            ? "核对移交范围，按适用阶段拆解即接收"
            : kindLabel === "待评审"
              ? "核对范围与验收条件，在禅道评审"
              : "等待补齐材料后再启动",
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
        if (note) add(main, "span", note, "ph-action-line");
        if (story.url) {
          externalLink(
            add(li, "div", undefined, "row-actions"),
            "禅道",
            story.url,
            "btn-ghost btn-sm",
          );
        }
      }
      expandList(
        toHandleCard,
        combined.length - 6,
        incomingExpanded,
        " 条交接",
        () => {
          incomingExpanded = !incomingExpanded;
          renderToHandle();
        },
      );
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
    risksCard.hidden =
      designer && stage1.status === "ready" && !data.parentRisks.length;
    if (risksCard.hidden) return;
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
    for (const risk of risksExpanded ? risks : risks.slice(0, 6)) {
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
    expandList(risksCard, risks.length - 6, risksExpanded, " 项风险", () => {
      risksExpanded = !risksExpanded;
      renderParentRisks();
    });
  }

  function renderStories(tasks) {
    storiesCard.replaceChildren();
    const head = add(storiesCard, "div", undefined, "panel-head");
    const titleRow = add(head, "div", undefined, "page-title-row");
    add(
      titleRow,
      "h2",
      feedbackOnly ? "我提出的需求" : "我的需求",
      "panel-title",
    );

    if (stage1.status === "error") {
      add(storiesCard, "p", "请先重试读取个人待办。", "empty-inline");
      return;
    }
    if (
      stage1.status === "loading" ||
      stage2.status === "idle" ||
      stage2.status === "loading"
    ) {
      add(storiesCard, "p", "正在读取需求…", "panel-sub");
      pendingItems(storiesCard, { tag: true, actions: 0 });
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

    const incoming = new Set(
      [
        ...data.action.toReview,
        ...data.action.toReceive,
        ...data.waiting_ready,
      ].map((s) => s.id),
    );
    const rows = [...mergedStories.values()].filter(
      ({ story }) => !incoming.has(story.id),
    );
    const s2Source = {
      data,
      completeness:
        stage2.status === "partial" || maintenanceHint ? "partial" : "complete",
    };
    badge(titleRow, count(s2Source, rows.length, " 条"), "primary");
    if (maintenanceHint) {
      const note = add(storiesCard, "div", undefined, "empty-state-action");
      add(note, "p", maintenanceHint, "panel-sub");
      if (
        ctx.openRoleTool &&
        ctx.role?.id &&
        ctx.navigation?.some(
          (entry) =>
            entry.tool === "query_stories" &&
            entry.kind === "read" &&
            (!entry.roleId || entry.roleId === ctx.role.id),
        )
      )
        button(
          note,
          "核对我维护的需求",
          () =>
            ctx.openRoleTool(ctx.role.id, "query_stories", {
              role: "maintainer",
            }),
          "btn-secondary btn-sm",
        );
    }

    if (!rows.length) {
      add(
        storiesCard,
        "p",
        emptyLabel(
          s2Source,
          feedbackOnly ? "我提出的需求" : "维护或提出的需求",
        ),
        "empty-inline",
      );
      return;
    }

    const ul = add(storiesCard, "ul", undefined, "item-list");
    for (const { story, tags } of storiesExpanded ? rows : rows.slice(0, 6)) {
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
      const followUp = followUps.get("story:" + story.id + ":followUp");
      const progress = story.progress?.value;
      if (
        story.progress &&
        !(followUp && ["测试中", "研发中", "待测试"].includes(progress))
      ) {
        badge(rowTitle, progressTitle(story.progress), "muted");
      }
      if (followUp) add(main, "span", followUp, "item-row-sub");
      const guidance =
        (story.currentOwner?.account !== ctx.account &&
        ["待移交", "待传递"].includes(progress)
          ? "与当前处理人核对交接安排"
          : storyActions.get(progress)) ??
        (!followUp && progress === "测试中" ? "请核对测试任务与严重 Bug" : "");
      if (guidance) add(main, "span", guidance, "item-row-sub");
      if (story.url && !ctx.openStory)
        externalLink(
          add(li, "div", undefined, "row-actions"),
          "在禅道查看",
          story.url,
          "btn-ghost btn-sm",
        );
      const taskCount = linkedTaskCount.get(story.id) ?? 0;
      const subParts = [
        story.product?.name,
        story.currentOwner ? "当前跟进：" + person(story.currentOwner) : "",
        !story.currentOwner && tags.some(([label]) => label === "我提出")
          ? story.maintainer
            ? "向维护人咨询：" + person(story.maintainer)
            : "跟进人待确认"
          : "",
        story.nextStage
          ? "下一步：" +
            (stageLabels[story.nextStage] ?? "核对需求详情") +
            (story.nextDeadline ? "（" + story.nextDeadline + "）" : "")
          : "",
        taskCount > 0 ? "关联我的 " + taskCount + " 项任务" : "",
      ].filter(Boolean);
      if (subParts.length)
        add(main, "span", subParts.join(" · "), "item-row-sub");
    }
    expandList(storiesCard, rows.length - 6, storiesExpanded, " 条需求", () => {
      storiesExpanded = !storiesExpanded;
      renderStories(tasks);
    });
  }

  function redrawAll() {
    const tasks = collectTasks(data);
    const newTaskIds = new Set(
      (data.new ?? [])
        .filter((item) => !storyOf(item) && typeof item.id === "number")
        .map((item) => item.id),
    );
    renderStatusBanner();
    const collaboration =
      designer && ["ready", "partial"].includes(stage2.status)
        ? designWork(data, ctx.account)
        : undefined;
    if (jump) jump.disabled = !collaboration && !inbox().length;
    renderPriority(tasks, collaboration);
    if (!feedbackOnly) {
      renderTasks(tasks, newTaskIds);
      renderToHandle(collaboration);
      renderParentRisks();
    }
    renderStories(tasks);
  }

  async function loadStage2(currentRun, mode) {
    if (!isCurrent() || currentRun !== runId) return;
    stage2 = { status: "loading", gaps: [], errorMessage: "" };
    redrawAll();
    try {
      const rest = await read(restGroups, mode);
      if (!isCurrent() || currentRun !== runId) return;
      const gaps = Array.isArray(rest?.gaps) ? [...rest.gaps] : [];
      // 两次查询间可能发生改派或撤权，第二次只交付当前能证明的集合。
      if (staged) {
        const previous = collectTasks(data);
        const previousInbox = inbox();
        data = merge(emptyData(), rest?.data ?? {});
        followUps.clear();
        const current = new Set(collectTasks(data).map(({ id }) => id));
        const currentInbox = new Set(inbox().map(({ id }) => id));
        if (
          previous.some(({ id }) => !current.has(id)) ||
          previousInbox.some(({ id }) => !currentInbox.has(id))
        ) {
          gaps.push({
            reason:
              "两次核对的待办范围有变化，已移除未能再次核实的记录。请重新读取。",
          });
        }
      } else {
        merge(data, rest?.data ?? {});
      }
      rememberEvidence(rest);
      stage2 = {
        status:
          rest?.completeness === "partial" || gaps.length > 0
            ? "partial"
            : "ready",
        gaps,
        errorMessage: "",
      };
      if (staged) {
        stage1 = { ...stage2, gaps: [] };
        root.setAttribute("data-home-ready", "true");
      }
      root.setAttribute("data-home-complete", "true");
      redrawAll();
    } catch (error) {
      if (!isCurrent() || currentRun !== runId) return;
      if (staged) {
        data = emptyData();
        followUps.clear();
        root.removeAttribute("data-home-ready");
        stage1 = {
          status: "error",
          gaps: [],
          errorMessage: "无法重新核实本人待办，已清除先前的事项。请重新读取。",
        };
        stage2 = { status: "idle", gaps: [], errorMessage: "" };
        redrawAll();
        return;
      }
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
    root.removeAttribute?.("data-home-ready");
    root.removeAttribute?.("data-home-complete");
    maintenanceHint = undefined;
    data = emptyData();
    followUps.clear();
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
    rememberEvidence(first);
    const gaps = Array.isArray(first?.gaps) ? first.gaps : [];
    stage1 = {
      status:
        first?.completeness === "partial" || gaps.length > 0
          ? "partial"
          : "ready",
      gaps,
      errorMessage: "",
    };
    if (feedbackOnly) {
      stage2 = { ...stage1, gaps: [] };
      root.setAttribute("data-home-ready", "true");
      root.setAttribute("data-home-complete", "true");
      redrawAll();
      return;
    }
    // 空的首批结果不足以判断本人今天是否有事需要处理。
    if (
      !staged ||
      collectTasks(data).length ||
      data.parentRisks.length ||
      inbox().length
    )
      root.setAttribute("data-home-ready", "true");
    await loadStage2(currentRun, mode);
  }

  // 另一台设备或本地 Agent 可能已经移交、改派或改期。仅用详情判断是否失效，
  // 不把详情合进个人列表，返回时仍由服务端按本人最新的权限重新分组。
  function changedSinceHome(id, result) {
    if (
      !result?.ok ||
      result.completeness !== "complete" ||
      result.gaps?.length ||
      result.truncated ||
      result.snapshot?.retained
    )
      return true;
    const { story, progress, stages, related, people } = result.data;
    if (story?.id !== id) return false;
    const known = [
      ...data.maintained,
      ...data.raised,
      ...data.action.toReceive,
      ...data.action.toReview,
      ...data.waiting_ready,
      ...data.new.filter(storyOf),
    ];
    const previous = known.find((item) => item.id === id);
    // 从快速检索打开移交后才生成的需求，旧首页可能只包含原设计。
    // 仅在详情与本人或已有设计相关时刷新，不由客户端推断它应归入哪组。
    if (!previous) {
      if (known.some((item) => item.id === related?.derivesFrom)) return true;
      if (
        ctx.account &&
        ([story.maintainer, story.currentOwner, story.receiver].some(
          (p) => p?.account === ctx.account,
        ) ||
          people?.raisedBy === ctx.account ||
          stages?.some(({ tasks }) =>
            tasks.some((t) => t.assignedTo?.account === ctx.account),
          ))
      )
        return true;
    }
    if (
      previous &&
      (previous.status !== story.status ||
        previous.title !== story.title ||
        previous.currentOwner?.account !== story.currentOwner?.account ||
        previous.maintainer?.account !== story.maintainer?.account ||
        previous.receiver?.account !== story.receiver?.account ||
        previous.progress?.value !== (progress ?? story.progress)?.value ||
        previous.nextStage !== story.nextStage ||
        previous.nextDeadline !== story.nextDeadline)
    )
      return true;
    if (!stages) return false;
    const byId = new Map(
      stages.flatMap(({ tasks }) => tasks.map((t) => [t.id, t])),
    );
    return collectTasks(data).some((task) => {
      if (task.story?.id !== id) return false;
      const updated = byId.get(task.id);
      return (
        !updated ||
        updated.status !== task.status ||
        updated.deadline !== task.deadline ||
        updated.assignedTo?.account !== task.assignedTo?.account
      );
    });
  }
  ctx.onSync?.(() => loadAll("sync"), changedSinceHome);
  await loadAll();
}
