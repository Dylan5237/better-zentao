/**
 * Reproducible synthetic scenarios. Each check is authored from docs/04 and
 * docs/09 AC-20/23/24/26/30/60/61; none is derived from baseline output.
 */
import {
  cloneDataset,
  loadSyntheticDataset,
  withMyWorkTaskCount,
  withExecutionTaskCount,
  withPlanStories,
  type Scenario,
} from "./dataset.ts";
import type { LedgerEntry } from "./fake-zentao.ts";
import type { MyWorkSummary, PlanSummary } from "./summary.ts";

export type CheckStatus = "pass" | "fail" | "gap" | "skip";

export interface CheckOutcome {
  readonly id: string;
  readonly ac: string;
  readonly description: string;
  readonly assertion: "synthetic-fake" | "live-native";
  readonly status: CheckStatus;
  readonly detail?: string;
}

export interface CheckContext {
  readonly evidence: "synthetic-fake" | "live-native";
  readonly myWork: MyWorkSummary;
  readonly plan: PlanSummary;
  readonly ledger: readonly LedgerEntry[];
  readonly related?: Readonly<Record<string, unknown>>;
}

export interface HarnessScenario extends Scenario {
  readonly verify: (context: CheckContext) => readonly CheckOutcome[];
  readonly secondaryPlanInput?: Record<string, unknown>;
}

const base = loadSyntheticDataset();

function ids(summary: MyWorkSummary, group: string) {
  return (summary.groups[group] ?? []).map(({ id }) => id);
}

function outcome(
  id: string,
  ac: string,
  description: string,
  status: CheckStatus,
  detail?: string,
): CheckOutcome {
  return {
    id,
    ac,
    description,
    assertion: "synthetic-fake",
    status,
    ...(detail ? { detail } : {}),
  };
}

function equal(
  id: string,
  ac: string,
  description: string,
  actual: unknown,
  expected: unknown,
): CheckOutcome {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  return outcome(
    id,
    ac,
    description,
    actualJson === expectedJson ? "pass" : "fail",
    actualJson === expectedJson
      ? undefined
      : `actual=${actualJson} expected=${expectedJson}`,
  );
}

function pageRequests(ledger: readonly LedgerEntry[], path: string, page: number) {
  return ledger.filter(
    (entry) => entry.path === path && entry.page === page,
  ).length;
}

export const scenarios: readonly HarnessScenario[] = [
  {
    id: "normal",
    title: "正常账号：待办分组、父子、串行多人、历史完成与两个分母",
    account: "dev",
    notes:
      "docs/09 AC-20/23/24/60/61；父任务单列、linear 只算当前顺位人、完成/关闭任务计入历史证据。",
    dataset: cloneDataset(base),
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "overdue-leaves", ac: "AC-20/AC-24", description: "逾期只含叶子任务的当前顺位人" },
      { id: "parent-risk", ac: "AC-23", description: "父任务只进 parentRisks" },
      { id: "unscheduled", ac: "AC-25", description: "无截止日期进入未排期" },
      { id: "waiting", ac: "AC-22", description: "草稿指派进入 waiting_ready" },
      { id: "dedup-leaf", ac: "AC-60", description: "重复计划行去重、父需求不进分母" },
      { id: "two-denominators", ac: "AC-60/61", description: "交付率与任务完成率独立分母" },
      { id: "history", ac: "AC-60", description: "done/closed 任务提供历史完成证据" },
    ],
    verify(context) {
      const { myWork, plan } = context;
      return [
        equal("overdue-leaves", "AC-20/AC-24", "逾期只含叶子任务的当前顺位人", ids(myWork, "action.overdue"), [11, 15]),
        equal("parent-risk", "AC-23", "父任务只进 parentRisks", myWork.parentRisks.map(({ id }) => id), [12]),
        equal("unscheduled", "AC-25", "无截止日期进入未排期", ids(myWork, "action.unscheduled"), [17]),
        equal("due-today", "AC-20", "今日到期", ids(myWork, "action.dueToday"), [13]),
        equal("due-soon", "AC-20", "临期", ids(myWork, "action.dueSoon"), [14]),
        equal("waiting", "AC-22", "草稿指派进入 waiting_ready", ids(myWork, "waiting_ready"), [42]),
        equal("review", "AC-20", "待评审事项", ids(myWork, "action.toReview"), [44]),
        equal("raised", "AC-20", "本人提出", ids(myWork, "raised"), [45]),
        outcome(
          "mywork-complete",
          "AC-26",
          "正常读取完整性为 complete",
          myWork.completeness === "complete" ? "pass" : "fail",
          myWork.completeness,
        ),
        equal("plan-total", "AC-60", "去重后叶子需求数", plan.total, 5),
        equal("plan-counts", "AC-60", "需求进展桶", plan.counts, {
          completed: 1,
          inProgress: 2,
          toReceive: 1,
          notReady: 0,
          cancelled: 1,
          unknown: 0,
        }),
        equal("story-rate", "AC-60", "需求交付率分母排除已取消", plan.storyDeliveryRate, {
          numerator: 1,
          denominator: 4,
          rate: 0.25,
        }),
        equal("task-rate", "AC-60", "任务完成率用叶子任务独立分母", plan.taskCompletionRate, {
          numerator: 7,
          denominator: 14,
          rate: 0.5,
        }),
        outcome(
          "plan-complete",
          "AC-60",
          "正常计划读取完整性",
          plan.completeness === "complete" ? "pass" : "fail",
          plan.completeness,
        ),
        equal(
          "groups-sum",
          "AC-60",
          "分组需求数合计等于总数",
          plan.groups.reduce((sum, group) => sum + group.total, 0),
          plan.total,
        ),
        outcome(
          "history",
          "AC-60",
          "历史完成需求进入 completed 桶",
          plan.counts.completed === 1 ? "pass" : "fail",
          String(plan.counts.completed),
        ),
      ];
    },
  },
  {
    id: "my-work-fast",
    title: "本人待办：原生 my/work 快路径 vs 逐执行扫描",
    account: "dev",
    notes:
      "M2 首载优化走 /v2/my/work；同一数据的逐执行扫描结果必须与快路径一致。",
    dataset: cloneDataset(base),
    myWorkInput: {
      groups: ["action", "new"],
      markSeen: false,
      since: "2026-11-20T00:00:00.000Z",
    },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "fast-vs-scan", ac: "AC-20/26", description: "快路径与逐执行扫描对象集合一致" },
      { id: "fast-requests", ac: "AC-20", description: "记录快路径请求构成" },
    ],
    verify(context) {
      const scan = context.related?.scanMyWork as MyWorkSummary | undefined;
      if (!scan)
        return [
          outcome(
            "fast-vs-scan",
            "AC-20/26",
            "快路径与逐执行扫描对象集合一致",
            "skip",
            "缺少对照扫描结果",
          ),
        ];
      const groups = [
        "new",
        "action.overdue",
        "action.dueToday",
        "action.dueSoon",
        "action.unscheduled",
      ];
      const diffs = groups.flatMap((group) =>
        JSON.stringify(context.myWork.groups[group]) ===
        JSON.stringify(scan.groups[group])
          ? []
          : [
              `${group}: fast=${JSON.stringify(context.myWork.groups[group])} scan=${JSON.stringify(scan.groups[group])}`,
            ],
      );
      return [
        outcome(
          "fast-vs-scan",
          "AC-20/26",
          "快路径与逐执行扫描对象集合一致",
          diffs.length === 0 ? "pass" : "fail",
          diffs.join(" | ") || undefined,
        ),
        outcome(
          "fast-requests",
          "AC-20",
          "快路径请求构成",
          "pass",
          JSON.stringify(context.myWork.counts),
        ),
      ];
    },
  },
  {
    id: "qa-can-start",
    title: "测试人员：研发完成后测试任务可开始",
    account: "qa",
    notes: "docs/09 AC-30。上游研发完成，测试任务进入 can_start.tests。",
    dataset: cloneDataset(base),
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "can-start-test", ac: "AC-30", description: "可开始测试任务出现" },
    ],
    verify(context) {
      return [
        equal(
          "can-start-test",
          "AC-30",
          "可开始测试任务出现",
          ids(context.myWork, "can_start.tests"),
          [196],
        ),
      ];
    },
  },
  {
    id: "restricted",
    title: "受限账号：只看到授权产品与执行",
    account: "peer",
    notes:
      "docs/09 AC-20/26。受限账号只见产品甲与共享执行；跨产品故事保持不可见。",
    dataset: (() => {
      const dataset = cloneDataset(base);
      dataset.tasks = dataset.tasks.filter((task) => task.id !== 19);
      dataset.stories = dataset.stories.filter(
        (story) => story.id !== 37 && story.id !== 36,
      );
      dataset.planStories["22"] = [];
      dataset.planStories["23"] = [];
      return dataset;
    })(),
    visibleProducts: [29],
    visibleExecutions: [7],
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "restricted-visible", ac: "AC-20/26", description: "只出现授权对象" },
      { id: "restricted-complete", ac: "AC-26", description: "授权范围内读取完整" },
    ],
    verify(context) {
      const allIds = Object.values(context.myWork.groups)
        .flat()
        .map(({ id }) => id);
      const visible = new Set([
        7, 11, 12, 13, 14, 15, 16, 17, 21, 31, 32, 33, 34, 35, 38, 39, 40,
        42, 43, 44, 45, 46, 121, 122, 181, 182, 183, 191, 192, 193, 194, 196,
      ]);
      const unexpected = [...new Set(allIds)].filter((id) => !visible.has(id));
      return [
        outcome(
          "restricted-visible",
          "AC-20/26",
          "只出现授权对象",
          unexpected.length === 0 ? "pass" : "fail",
          unexpected.length ? `unexpected=${unexpected.join(",")}` : undefined,
        ),
        outcome(
          "restricted-complete",
          "AC-26",
          "授权范围内读取完整",
          context.myWork.completeness === "complete" &&
            context.plan.completeness === "complete"
            ? "pass"
            : "fail",
          `${context.myWork.completeness}/${context.plan.completeness}`,
        ),
        equal("restricted-overdue", "AC-24", "受限账号逾期当前顺位", ids(context.myWork, "action.overdue"), [16]),
      ];
    },
  },
  {
    id: "denied",
    title: "无权账号：零结果必须是 partial，不能伪装完整空集",
    account: "outsider",
    notes:
      "docs/09 AC-26。所有业务读取 403；结果必须 partial 且带缺口，不能输出完整零。",
    dataset: cloneDataset(base),
    faults: [
      { path: "/api.php/v1/products", status: 403 },
      { path: "/api.php/v1/executions", status: 403 },
      { path: "/api.php/v1/products/29/plans", status: 403 },
      { path: "/api.php/v2/productplan/view", status: 403 },
      { path: "/api.php/v1/products/29/stories", status: 403 },
      { path: "/api.php/v1/products/30/stories", status: 403 },
      { path: "/api.php/v2/my/work", status: 403 },
      { path: "/api.php/v2/my/contribute", status: 403 },
      { path: "/api.php/v1/products/29/bugs", status: 403 },
    ],
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "denied-mywork", ac: "AC-26", description: "无权待办为 partial 且无事项" },
      { id: "denied-plan", ac: "AC-26/60", description: "无权计划零结果仍为 partial" },
    ],
    verify(context) {
      const myWorkItems = Object.values(context.myWork.groups).flat().length;
      return [
        outcome(
          "denied-mywork",
          "AC-26",
          "无权待办为 partial 且无事项",
          context.myWork.completeness === "partial" &&
            context.myWork.gaps.length > 0 &&
            myWorkItems === 0
            ? "pass"
            : "fail",
          `completeness=${context.myWork.completeness} gaps=${context.myWork.gaps.length} items=${myWorkItems}`,
        ),
        outcome(
          "denied-plan",
          "AC-26/60",
          "无权计划零结果仍为 partial",
          context.plan.completeness === "partial" &&
            context.plan.total === 0 &&
            context.plan.gaps.length > 0
            ? "pass"
            : "fail",
          `completeness=${context.plan.completeness} total=${context.plan.total} gaps=${JSON.stringify(context.plan.gaps)}`,
        ),
      ];
    },
  },
  {
    id: "private",
    title: "私有对象：详情拒绝进入缺口，不伪造数据",
    account: "dev",
    notes:
      "docs/09 AC-26。计划关联可见但对象详情 403；服务必须记录缺口并保持 partial。",
    dataset: withPlanStories(cloneDataset(base), 21, [
      31, 32, 32, 39, 33, 34, 35, 38, 31,
    ]),
    deniedStoryDetails: [38],
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "private-gap", ac: "AC-26", description: "对象详情拒绝记录 story:38 缺口" },
      { id: "private-partial", ac: "AC-26", description: "私有对象使计划 partial" },
    ],
    verify(context) {
      const gap = context.plan.gaps.find(({ source }) => source === "story:38");
      return [
        outcome(
          "private-gap",
          "AC-26",
          "对象详情拒绝记录 story:38 缺口",
          gap ? "pass" : "fail",
          gap?.reason,
        ),
        outcome(
          "private-partial",
          "AC-26",
          "私有对象使计划 partial",
          context.plan.completeness === "partial" ? "pass" : "fail",
          context.plan.completeness,
        ),
      ];
    },
  },
  {
    id: "cross-product",
    title: "跨产品：共享执行中的任务归属按具体需求产品",
    account: "peer",
    notes:
      "docs/09 AC-60。计划 23 属于产品乙；共享执行 7 的任务只能绑定产品乙需求。",
    dataset: cloneDataset(base),
    visibleProducts: [29, 30],
    visibleExecutions: [7, 8],
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "30", plan: "23", month: "2026-11" },
    secondaryPlanInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "cross-included", ac: "AC-60", description: "跨产品需求进入其自身产品计划" },
      { id: "cross-excluded", ac: "AC-60", description: "跨产品需求不进入另一产品计划" },
    ],
    verify(context) {
      const secondary = context.related?.secondaryPlan as PlanSummary | undefined;
      return [
        outcome(
          "cross-included",
          "AC-60",
          "跨产品需求进入其自身产品计划",
          context.plan.total === 1 &&
            context.plan.counts.inProgress === 1 &&
            context.plan.taskCompletionRate.denominator === 1
            ? "pass"
            : "fail",
          JSON.stringify({
            total: context.plan.total,
            counts: context.plan.counts,
            task: context.plan.taskCompletionRate,
          }),
        ),
        outcome(
          "cross-excluded",
          "AC-60",
          "跨产品需求不进入另一产品计划",
          secondary
            ? context.plan.planIds.length === 1 &&
              secondary.total === 5 &&
              secondary.counts.inProgress === 2
              ? "pass"
              : "fail"
            : "skip",
          secondary ? `secondary.total=${secondary.total}` : "no secondary run",
        ),
      ];
    },
  },
  {
    id: "zero-complete",
    title: "完整零集：空计划为 complete",
    account: "dev",
    notes: "docs/09 AC-60/61 与 AC-26：证明读取完整后，零结果才具有业务含义。",
    dataset: cloneDataset(base),
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "24", month: "2026-11" },
    checks: [
      { id: "zero-complete", ac: "AC-26", description: "空计划读取完整且总数为 0" },
    ],
    verify(context) {
      return [
        outcome(
          "zero-complete",
          "AC-26",
          "空计划读取完整且总数为 0",
          context.plan.completeness === "complete" &&
            context.plan.total === 0 &&
            context.plan.gaps.length === 0
            ? "pass"
            : "fail",
          `completeness=${context.plan.completeness} total=${context.plan.total} gaps=${context.plan.gaps.length}`,
        ),
      ];
    },
  },
  {
    id: "no-tasks",
    title: "无任务需求：不显示 100% 交付",
    account: "dev",
    notes: "docs/09 AC-61。需求无任务时任务完成率分母为 0，交付率不能靠空集变 100%。",
    dataset: withPlanStories(cloneDataset(base), 24, [34]),
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "24", month: "2026-11" },
    checks: [
      { id: "no-tasks-rate", ac: "AC-61", description: "无任务需求不显示 100% 交付" },
    ],
    verify(context) {
      return [
        equal("no-tasks-counts", "AC-61", "无任务需求进入待接收", context.plan.counts.toReceive, 1),
        equal("no-tasks-story-rate", "AC-61", "交付率 0/1", context.plan.storyDeliveryRate, {
          numerator: 0,
          denominator: 1,
          rate: 0,
        }),
        equal("no-tasks-task-rate", "AC-61", "任务完成率分母为 0", context.plan.taskCompletionRate, {
          numerator: 0,
          denominator: 0,
          rate: null,
        }),
      ];
    },
  },
  {
    id: "pagination-100",
    title: "分页边界：恰好 100 条不触发第二页",
    account: "dev",
    notes: "docs/09 AC-60；my/work 每页 100。",
    dataset: withMyWorkTaskCount(cloneDataset(base), 100),
    myWorkInput: {
      groups: ["new"],
      markSeen: false,
      since: "2026-11-18T00:00:00.000Z",
    },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "page-100", ac: "AC-60", description: "100 条单页读取完整且无第二页请求" },
    ],
    verify(context) {
      const pages = pageRequests(context.ledger, "/api.php/v2/my/work", 2);
      return [
        outcome(
          "page-100",
          "AC-60",
          "100 条单页读取完整且无第二页请求",
          context.myWork.completeness === "complete" && pages === 0
            ? "pass"
            : "fail",
          `completeness=${context.myWork.completeness} page2=${pages}`,
        ),
      ];
    },
  },
  {
    id: "pagination-101",
    title: "分页边界：101 条读取第二页",
    account: "dev",
    notes: "docs/09 AC-60；101 条必须请求第二页并合并。",
    dataset: withMyWorkTaskCount(cloneDataset(base), 101),
    myWorkInput: {
      groups: ["new"],
      markSeen: false,
      since: "2026-11-18T00:00:00.000Z",
    },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "page-101", ac: "AC-60", description: "101 条读取第二页且完整" },
    ],
    verify(context) {
      const pages = pageRequests(context.ledger, "/api.php/v2/my/work", 2);
      const newIds = ids(context.myWork, "new");
      return [
        outcome(
          "page-101",
          "AC-60",
          "101 条读取第二页且完整",
          context.myWork.completeness === "complete" &&
            pages > 0 &&
            newIds.includes(60100)
            ? "pass"
            : "fail",
          `completeness=${context.myWork.completeness} page2=${pages} last=${newIds.includes(60100)}`,
        ),
      ];
    },
  },
  {
    id: "plan-101",
    title: "分页边界：计划任务 101 条完整读取",
    account: "dev",
    notes: "执行任务分页每页 100；第二页成功时计划必须完整。",
    dataset: withExecutionTaskCount(cloneDataset(base), 101),
    myWorkInput: { groups: ["action"], markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "plan-101", ac: "AC-60", description: "101 条任务读取第二页且计划完整" },
    ],
    verify(context) {
      const pages = pageRequests(context.ledger, "/api.php/v1/executions/7/tasks", 2);
      return [
        outcome(
          "plan-101",
          "AC-60",
          "101 条任务读取第二页且计划完整",
          context.plan.completeness === "complete" && pages > 0
            ? "pass"
            : "fail",
          `completeness=${context.plan.completeness} page2=${pages}`,
        ),
      ];
    },
  },
  {
    id: "plan-101-partial",
    title: "分页边界：第二页失败必须 partial",
    account: "dev",
    notes: "docs/09 AC-26。第二页 500 时不得把第一页当完整数据。",
    dataset: withExecutionTaskCount(cloneDataset(base), 101),
    pageFaults: [
      { path: "/api.php/v1/executions/7/tasks", page: 2, status: 500 },
    ],
    myWorkInput: { groups: ["action"], markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "plan-partial", ac: "AC-26", description: "分页失败进入 partial 与缺口" },
    ],
    verify(context) {
      return [
        outcome(
          "plan-partial",
          "AC-26",
          "分页失败进入 partial 与缺口",
          context.plan.completeness === "partial" &&
            context.plan.gaps.some(({ source }) => source === "tasks:7")
            ? "pass"
            : "fail",
          `completeness=${context.plan.completeness} gaps=${JSON.stringify(context.plan.gaps)}`,
        ),
      ];
    },
  },
  {
    id: "revocation-query",
    title: "撤权：查询期间原生会话撤销",
    account: "dev",
    notes:
      "docs/09 AC-26 与 CR-017 §7：执行列表返回后撤权，后续读取不得交付。",
    dataset: cloneDataset(base),
    revocation: { path: "/api.php/v1/executions", when: "respond" },
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "revoked-partial", ac: "AC-26", description: "撤权后结果 partial 且有缺口" },
      { id: "revoked-no-unauthorized", ac: "AC-26", description: "撤权后不交付未完成段" },
    ],
    verify(context) {
      const items = Object.values(context.myWork.groups).flat().length;
      return [
        outcome(
          "revoked-partial",
          "AC-26",
          "撤权后结果 partial 且有缺口",
          context.myWork.completeness === "partial" &&
            context.myWork.gaps.length > 0
            ? "pass"
            : "fail",
          `completeness=${context.myWork.completeness} gaps=${context.myWork.gaps.length}`,
        ),
        outcome(
          "revoked-no-unauthorized",
          "AC-26",
          "撤权后不交付未完成段",
          items === 0 ? "pass" : "fail",
          `items=${items}`,
        ),
      ];
    },
  },
  {
    id: "queue-revocation",
    title: "撤权：排队等待期间撤销",
    account: "dev",
    notes:
      "CR-017 §7、docs/09 AC-26：读取池排队期间撤权，排队读取不得发出。",
    dataset: cloneDataset(base),
    special: "queue-revocation",
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "queued-read-blocked", ac: "AC-26", description: "排队读取在撤权后拒绝且未发出" },
    ],
    verify(context) {
      const queue = context.related?.queue as
        | {
            firstRejected: boolean;
            secondRejected: boolean;
            secondDispatched: boolean;
            secondItems: number;
          }
        | undefined;
      return [
        outcome(
          "queued-read-blocked",
          "AC-26",
          "排队读取在撤权后拒绝且未发出",
          queue &&
            queue.firstRejected &&
            queue.secondRejected &&
            !queue.secondDispatched &&
            queue.secondItems === 0
            ? "pass"
            : "fail",
          queue ? JSON.stringify(queue) : "no queue probe",
        ),
      ];
    },
  },
  {
    id: "verify-rejection",
    title: "批读回执核验失败：整段不得发布",
    account: "dev",
    notes:
      "CR-017 §7：verify() 拒绝表示整段不可交付；候选集合不能进入业务输出。",
    dataset: cloneDataset(base),
    special: "verify-rejection",
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "verify-blocks", ac: "AC-26", description: "verify 拒绝时批读结果标记为不可交付" },
    ],
    verify(context) {
      const verify = context.related?.verifyRejection as
        | { rejectedKinds: readonly string[]; acceptedKinds: readonly string[] }
        | undefined;
      return [
        outcome(
          "verify-blocks",
          "AC-26",
          "verify 拒绝时批读结果标记为不可交付",
          verify &&
            verify.rejectedKinds.length === 3 &&
            verify.acceptedKinds.length === 0
            ? "pass"
            : "fail",
          verify ? JSON.stringify(verify) : "no verify probe",
        ),
      ];
    },
  },
  {
    id: "revocation-late",
    title: "撤权：响应迟到，不得发布",
    account: "dev",
    notes:
      "docs/09 AC-26；http 层 ensureReadable 在迟到响应后复核。",
    dataset: cloneDataset(base),
    revocation: { path: "/api.php/v1/user", when: "respond", gated: true },
    myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
    planInput: { view: "plan", product: "29", plan: "21", month: "2026-11" },
    checks: [
      { id: "late-discarded", ac: "AC-26", description: "迟到响应被丢弃并记录 me 缺口" },
    ],
    verify(context) {
      const gap = context.myWork.gaps.some(({ source }) => source === "me");
      const items = Object.values(context.myWork.groups).flat().length;
      return [
        outcome(
          "late-discarded",
          "AC-26",
          "迟到响应被丢弃并记录 me 缺口",
          context.myWork.completeness === "partial" && gap && items === 0
            ? "pass"
            : "fail",
          `completeness=${context.myWork.completeness} gap=${gap} items=${items}`,
        ),
      ];
    },
  },
];

export function scenarioById(id: string): HarnessScenario | undefined {
  return scenarios.find((scenario) => scenario.id === id);
}

export function defaultScenarios(): readonly HarnessScenario[] {
  return scenarios.filter(
    (scenario) =>
      !scenario.id.startsWith("plan-101") &&
      !scenario.id.startsWith("revocation-"),
  );
}
