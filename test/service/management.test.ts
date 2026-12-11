import { expect, it, vi } from "vitest";
import type { BusinessBatchReads } from "../../src/api/business-batch-read.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { getPlanProgressOutputSchema } from "../../src/contracts/tools/get_plan_progress.ts";
import { createPartitionedReadPool } from "../../src/core/http-policy.ts";
import { getMonthlyDevQueueOutputSchema } from "../../src/contracts/tools/get_monthly_dev_queue.ts";
import { parseZentaoDateTime } from "../../src/core/calendar.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { storyDtoFor } from "../../src/core/dto/story.ts";
import { BztError } from "../../src/core/errors.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { DirectoryService } from "../../src/services/directory.ts";
import { ManagementService } from "../../src/services/management.ts";
import { mockReadClient } from "../contract/read-fixture.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const baseUrl = "https://zentao.fixture.test/zentao/";
const clock = () =>
  parseZentaoDateTime("2026-11-26 12:00:00", "Asia/Shanghai") ?? 0;
const config = teamConfigSchema.parse({
  products: {
    29: { name: "产品甲", state: "runtime", projects: [8] },
    30: { name: "产品乙", state: "runtime", projects: [8] },
  },
  teams: { dev: { name: "研发团队", lead: "dev", members: [] } },
  roles: { PM: ["pm"] },
  rules: { R06: { enabled: true }, R13: { enabled: true } },
  releaseCalendar: [
    { product: 29, version: "V7.0.3", date: "2026-11-30", owner: "pm" },
  ],
});
const execution = {
  id: 7,
  project: 8,
  name: "【产品甲】【研发】2026年11月迭代",
  type: "sprint",
  status: "doing",
  begin: "2026-11-01",
  end: "2026-11-30",
};
const plan = {
  id: 22,
  product: 29,
  parent: 21,
  title: "查询计划",
  status: "wait",
  begin: "2026-11-01",
  end: "2026-11-30",
  deleted: false,
};
const story = {
  id: 31,
  type: "story",
  category: "feature",
  product: 29,
  module: 2,
  title: "查询能力",
  status: "active",
  openedBy: "pm",
  assignedTo: "dev",
  assignedDate: "2026-11-20 10:00:00",
  plan: "22",
  executions: [execution],
  keywords: "版本:V7.0.3",
  spec: "<p>正文私有示例</p>",
  password: "omit",
};
const testTask = {
  id: 11,
  name: "【测试】查询",
  type: "devel",
  execution: 7,
  story: 31,
  parent: 0,
  isParent: false,
  mode: "",
  status: "wait",
  assignedTo: "dev",
  estStarted: "2026-11-24",
  deadline: "2026-12-01",
  openedDate: "2026-11-23 10:00:00",
  estimate: 2,
  consumed: 1,
  left: 1,
};
const bug = {
  id: 81,
  product: 29,
  story: 31,
  severity: 2,
  status: "active",
  title: "质量问题",
};

function setup({
  teamConfig = config,
  stories = [story],
  planned = stories.filter(({ plan }) => plan === "22"),
  tasks = [testTask],
  executions = [execution],
  bugs = [bug],
  failure,
  store,
  useDirectory = false,
  batchReads,
  laterPlanPageStatus = 200,
  planModulePairs = [],
}: {
  teamConfig?: typeof config;
  stories?: (typeof story & {
    actions?: unknown[];
    closedReason?: string;
    linkStories?: string;
    lastEditedDate?: string;
  })[];
  planned?: (typeof story)[];
  tasks?: (typeof testTask & { finishedDate?: string; realStarted?: string })[];
  executions?: (typeof execution)[];
  bugs?: (typeof bug)[];
  failure?: "tasks" | "truncated";
  store?: ReturnType<typeof openLocalStore>;
  useDirectory?: boolean;
  batchReads?: BusinessBatchReads;
  laterPlanPageStatus?: number;
  planModulePairs?: string[];
} = {}) {
  const { client, fetch: requests } = mockReadClient((url) => {
    const path = url.pathname.replace("/zentao", "");
    if (path.startsWith("/api.php/v1/stories/")) {
      const row = stories.find(
        ({ id }) => id === Number(path.split("/").at(-1)),
      );
      return Response.json(row ?? {}, { status: row ? 200 : 404 });
    }
    if (failure === "tasks" && path.endsWith("/tasks"))
      return Response.json({}, { status: 403 });
    if (path === "/api.php/v2/productplan/view") {
      const page = Number(url.searchParams.get("pageID") ?? 1);
      if (page > 1 && laterPlanPageStatus !== 200)
        return Response.json({}, { status: laterPlanPageStatus });
      return Response.json({
        plan,
        planStories: planned.slice((page - 1) * 100, page * 100),
        modulePairs: planModulePairs,
      });
    }
    const rows: Record<string, unknown> = {
      "/api.php/v1/user": {
        profile: {
          id: 1,
          account: "dev",
          realname: "研发",
          role: "dev",
          dept: 0,
        },
      },
      "/api.php/v2/users": {
        users: [
          {
            id: 1,
            account: "dev",
            realname: "研发负责人",
            role: "dev",
            dept: 0,
            deleted: false,
          },
          {
            id: 2,
            account: "peer",
            realname: "跨产品同事",
            role: "dev",
            dept: 0,
            deleted: false,
          },
        ],
      },
      "/api.php/v1/executions": { executions },
      "/api.php/v1/products/29/plans": { plans: [plan] },
      "/api.php/v1/products/30/plans": { plans: [] },
      "/api.php/v1/products/29/stories": {
        stories: stories.filter(({ product }) => product === 29),
      },
      "/api.php/v1/products/30/stories": {
        stories: stories.filter(({ product }) => product === 30),
      },
      "/api.php/v1/products/29/bugs": { bugs },
      "/api.php/v1/products/30/bugs": { bugs: [] },
      ...Object.fromEntries(
        executions.map(({ id }) => {
          const rows = tasks.filter(({ execution }) => execution === id);
          return [
            `/api.php/v1/executions/${id}/tasks`,
            failure === "truncated"
              ? { tasks: rows, total: rows.length + 1 }
              : { tasks: rows },
          ];
        }),
      ),
    };
    return Response.json(rows[path] ?? {}, { status: rows[path] ? 200 : 404 });
  });
  return {
    service: new ManagementService({
      client,
      config: teamConfig,
      clock,
      baseUrl,
      batchReads,
      ...(store ? { store } : {}),
      ...(useDirectory
        ? {
            directory: new DirectoryService({
              client,
              config: teamConfig,
              clock,
            }),
          }
        : {}),
    }),
    requests,
  };
}

it("AC-60/61 按负责人汇总，父任务和重复需求不进入分母，零有效任务没有完成率", async () => {
  const parent = { ...testTask, id: 12, isParent: true, status: "done" };
  const { service, requests } = setup({
    planned: [story, story],
    tasks: [parent, { ...testTask, parent: 12 }],
  });
  const output = getPlanProgressOutputSchema.parse(
    await service.getPlanProgress({
      view: "plan",
      month: "本月",
      product: "29",
    }),
  );
  expect(output.data).toMatchObject({
    view: "plan",
    total: 1,
    groups: [{ key: "dev" }],
    storyDeliveryRate: { numerator: 0, denominator: 1 },
    taskCompletionRate: { numerator: 0, denominator: 1 },
  });
  expect(
    requests.mock.calls.filter(([url]) => String(url).includes("/tasks")),
  ).toHaveLength(1);
  for (const tasks of [[], [{ ...testTask, status: "cancel" }]]) {
    const next = setup({ stories: [{ ...story, status: "closed" }], tasks });
    expect(
      (
        await next.service.getPlanProgress({
          view: "plan",
          plan: "22",
          product: "产品甲",
        })
      ).data,
    ).toMatchObject({
      storyDeliveryRate: { rate: 0 },
      taskCompletionRate: { rate: null },
    });
  }
});

it("CR-017 AC-60/61 已证完整的计划关系走同一聚合，回执前复核授权", async () => {
  const verify = vi.fn(async () => {});
  const planStories = vi.fn(async () => ({
    items: [storyDtoFor(config.timezone).parse(story)],
    verify,
  }));
  const baseline = setup();
  const candidate = setup({ planned: [], batchReads: { planStories } });
  const input = { view: "plan", product: "29", plan: "22" };
  expect(await candidate.service.getPlanProgress(input)).toEqual(
    await baseline.service.getPlanProgress(input),
  );
  expect(planStories).toHaveBeenCalledWith({ productId: 29, planId: 22 });
  expect(verify).toHaveBeenCalledOnce();
  expect(
    candidate.requests.mock.calls.some(([url]) =>
      String(url).includes("/productplan/view"),
    ),
  ).toBe(false);
  verify.mockRejectedValueOnce(
    new BztError("PERMISSION_DENIED", "权限已变更。"),
  );
  await expect(candidate.service.getPlanProgress(input)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
});

it("CR-017 计划段证明不足走原生；明确拒绝不重试该查询", async () => {
  const planStories = vi.fn(async (): Promise<undefined> => undefined);
  const candidate = setup({ batchReads: { planStories } });
  const input = { view: "plan", product: "29", plan: "22" };
  expect((await candidate.service.getPlanProgress(input)).data).toMatchObject({
    total: 1,
  });
  expect(planStories).toHaveBeenCalledOnce();
  candidate.requests.mockClear();
  planStories.mockRejectedValueOnce(
    new BztError("PERMISSION_DENIED", "计划不可见。"),
  );
  await expect(candidate.service.getPlanProgress(input)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  expect(
    candidate.requests.mock.calls.some(([url]) =>
      String(url).includes("/productplan/view"),
    ),
  ).toBe(false);
});

it.each([100, 101])(
  "CR-017 原生回退读取 %i 条计划关联，满页后继续读取",
  async (count) => {
    const planned = Array.from({ length: count }, (_, index) => ({
      ...story,
      id: 1000 + index,
      category: index >= 100 ? "feature" : "design",
    }));
    const { service, requests } = setup({ planned, stories: planned });
    const output = await service.getPlanProgress({
      view: "plan",
      product: "29",
      plan: "22",
    });
    expect(output.completeness).toBe("complete");
    expect(output.data).toMatchObject({ total: count === 101 ? 1 : 0 });
    const planRequests = requests.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter(({ pathname }) => pathname.endsWith("/productplan/view"));
    expect(
      planRequests.map(({ searchParams }) => searchParams.get("pageID")),
    ).toEqual(["1", "2"]);
  },
);

it("CR-017 原生回退后续页读取失败时，不用第一页生成计划统计", async () => {
  const planned = Array.from({ length: 101 }, (_, index) => ({
    ...story,
    id: 1000 + index,
  }));
  const { service } = setup({ planned, laterPlanPageStatus: 409 });
  const output = await service.getPlanProgress({
    view: "plan",
    product: "29",
    plan: "22",
  });
  expect(output.completeness).toBe("partial");
  expect(output.gaps).toEqual([expect.objectContaining({ source: "plan:22" })]);
  expect(output.data).toMatchObject({
    total: 0,
    storyDeliveryRate: { rate: null },
    taskCompletionRate: { rate: null },
  });
});

it("CR-017 原生分页在后续页明确撤权时，不返回已读计划和需求编号", async () => {
  const planned = Array.from({ length: 101 }, (_, index) => ({
    ...story,
    id: 1000 + index,
  }));
  const { service, requests } = setup({ planned, laterPlanPageStatus: 403 });
  await expect(
    service.getPlanProgress({ view: "plan", product: "29", plan: "22" }),
  ).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  expect(
    requests.mock.calls.some(([url]) => String(url).includes("/stories/")),
  ).toBe(false);
});

it("CR-017 原生计划关联读取兼容仅有根节点的模块菜单", async () => {
  const { service } = setup({ planModulePairs: ["/"] });
  const output = await service.getPlanProgress({
    view: "plan",
    product: "29",
    plan: "22",
  });
  expect(output.completeness).toBe("complete");
  expect(output.data).toMatchObject({ total: 1 });
});

it("M2 计划页需求与任务读取按批有界，不会一次打满上游读队列", async () => {
  const storyCount = 40;
  const executionCount = 20;
  const executions = Array.from({ length: executionCount }, (_, index) => ({
    ...execution,
    id: 100 + index,
    name: `【产品甲】【研发】2026年11月迭代${index + 1}`,
  }));
  const rowFor = (id: number) => {
    const linked = executions[id % executionCount];
    if (!linked) throw new Error("missing execution fixture");
    return { ...story, id, executions: [linked] };
  };
  const stories = Array.from({ length: storyCount }, (_, index) =>
    rowFor(1000 + index),
  );
  let inFlight = 0;
  let maxInFlight = 0;
  const send = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/zentao", "");
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 2));
    inFlight -= 1;
    if (path === "/api.php/v1/tokens")
      return Response.json({ token: "bounded-read-token" }, { status: 201 });
    if (path === "/api.php/v1/executions") return Response.json({ executions });
    if (path === "/api.php/v1/products/29/plans")
      return Response.json({ plans: [plan] });
    if (path === "/api.php/v2/productplan/view")
      return Response.json({
        plan,
        planStories: stories,
        modulePairs: [],
      });
    if (path.startsWith("/api.php/v1/executions/")) {
      const executionId = Number(path.split("/").at(-2));
      return Response.json({
        tasks: stories
          .filter(({ executions: linked }) =>
            linked.some(({ id }) => id === executionId),
          )
          .map(({ id }, index) => ({
            ...testTask,
            id: 5000 + index,
            story: id,
            execution: executionId,
          })),
      });
    }
    if (path.startsWith("/api.php/v1/stories/")) {
      const id = Number(path.split("/").at(-1));
      return Response.json(stories.find((row) => row.id === id) ?? {});
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", send);
  const client = createZentaoReadClient({
    baseUrl,
    account: "acct_fixture",
    password: "offline-contract-password",
    clock: () => 0,
    readPool: createPartitionedReadPool({
      perInstanceLimit: 16,
      perUserLimit: 1,
      authReserve: 2,
      maxQueueSize: 32,
    }),
    instanceHash: "bounded-read-fixture",
  });
  const service = new ManagementService({
    client,
    config,
    clock,
    baseUrl,
  });
  const output = getPlanProgressOutputSchema.parse(
    await service.getPlanProgress({
      view: "plan",
      month: "本月",
      product: "29",
      groupBy: "owner",
    }),
  );
  expect(output.data).toMatchObject({ view: "plan", total: storyCount });
  expect(output.completeness).toBe("complete");
  expect(output.gaps).toEqual([]);
  expect(maxInFlight).toBeLessThanOrEqual(16);
});

it("AC-62/64 产品 Bug 无执行仍阻塞发布，未验证发布读取按日历降级", async () => {
  const { service, requests } = setup({
    bugs: [bug, { ...bug, id: 82, story: 0 }],
  });
  const output = getPlanProgressOutputSchema.parse(
    await service.getPlanProgress({
      view: "release",
      product: "29",
      version: "V7.0.3",
    }),
  );
  expect(output.data).toMatchObject({
    gate: "blocked",
    dateSource: "calendar",
    testIncompleteStoryIds: [31],
    openSeriousBugs: [{ id: 81 }],
    unlinkedSeriousBugs: [{ id: 82 }],
    unlinkedBugIds: [82],
    lateLeafTasks: [{ taskId: 11 }],
    releaseWarningStoryIds: [31],
  });
  expect(
    requests.mock.calls.some(([url]) => String(url).includes("/releases")),
  ).toBe(false);
  expect(JSON.stringify(output)).not.toMatch(/正文私有示例|password/);
  assertNoSensitiveData(output);
});

it("AC-63 只有产品管理本人留痕的版本例外可以放行", async () => {
  for (const [actor, gate] of [
    ["pm", "waiver"],
    ["dev", "blocked"],
  ]) {
    const { service } = setup({
      stories: [
        {
          ...story,
          actions: [
            {
              id: 1,
              actor,
              action: "commented",
              date: "2026-11-25 10:00:00",
              comment: `[bzt:waiver v1] rule=R13 | version=V7.0.3 | approvedBy=${actor} | reason=紧急上线审批`,
            },
          ],
        },
      ],
    });
    expect(
      (
        await service.getPlanProgress({
          view: "release",
          product: "29",
          version: "V7.0.3",
        })
      ).data,
    ).toMatchObject({ gate });
  }
});

it("AC-65 对比导入快照、保留挪月理由，并提示无快照", async () => {
  const store = openLocalStore({
    dbPath: ":memory:",
    baseUrl,
    account: "dev",
    clock,
  });
  try {
    const { service } = setup({ store });
    expect(
      await service.getPlanProgress({
        view: "commitment",
        month: "上月",
        product: "29",
      }),
    ).toMatchObject({
      data: { snapshotAvailable: false },
      hints: expect.any(Array),
    });
    store.snapshots.createSnapshotWithItems(
      {
        snapId: "snap",
        month: "2026-11",
        productId: 29,
        source: "imported",
        takenAt: clock(),
        takenBy: "pm",
      },
      [
        {
          storyId: 35,
          planId: 22,
          executionId: null,
          progressAtSnap: "待接收",
        },
      ],
    );
    store.reschedules.append({
      storyId: 35,
      fromMonth: "2026-11",
      toMonth: "2026-12",
      reason: "依赖延期",
      by: "dev",
      at: clock(),
    });
    expect(
      (
        await service.getPlanProgress({
          view: "commitment",
          month: "本月",
          product: "29",
        })
      ).data,
    ).toMatchObject({
      snapshotAvailable: true,
      snapshots: [{ source: "imported" }],
      inserted: [31],
      carriedOver: [{ id: 35, reason: "依赖延期" }],
    });
  } finally {
    store.close();
  }
});

it("AC-66/67/68 迭代给出指标口径、负责人巡检和已关联的跨产品进展", async () => {
  const { service } = setup({
    stories: [
      { ...story, linkStories: "42" },
      {
        ...story,
        id: 42,
        product: 30,
        plan: "",
        executions: [],
        status: "draft",
      },
    ],
  });
  const output = await service.getPlanProgress({
    view: "iteration",
    product: "29",
    execution: "7",
  });
  expect(output.scope.timeBasis).toContain("禅道可见投入");
  expect(output.data).toMatchObject({
    snapshotAvailable: false,
    decompositionTimeliness: { numerator: 1, denominator: 1 },
    visibleHours: { consumed: 1 },
    complianceByOwner: [{ owner: "dev", counts: { R05: 1 } }],
    crossProduct: [{ stories: [{ id: 31 }, { id: 42 }] }],
  });
});

it("AC-54 五桶互斥、未就绪单列，月底提示未开始的需求", async () => {
  const { service } = setup({
    stories: [
      story,
      { ...story, id: 32, status: "draft" },
      { ...story, id: 33, plan: "" },
    ],
  });
  const output = getMonthlyDevQueueOutputSchema.parse(
    await service.getMonthlyDevQueue({
      team: "研发团队",
      includeNotReady: true,
    }),
  );
  const ids = Object.values(output.data.buckets)
    .flat()
    .map(({ id }) => id);
  expect(ids.sort()).toEqual([31, 33]);
  expect(output.data.notReady?.map(({ id }) => id)).toEqual([32]);
  expect(output.data.monthEndWarnings?.map(({ id }) => id).sort()).toEqual([
    31, 33,
  ]);
});

it.each(["tasks", "truncated"])(
  "执行任务读取 %s 时保留缺口与部分结果",
  async (failure) => {
    if (failure !== "tasks" && failure !== "truncated")
      throw new Error("测试参数无效");
    const { service } = setup({ failure });
    expect(
      await service.getPlanProgress({ view: "plan", product: "29" }),
    ).toMatchObject({
      completeness: "partial",
      gaps: expect.arrayContaining([
        expect.objectContaining({ source: "tasks:7" }),
      ]),
    });
  },
);

it("AC-62 完成测试且无严重 Bug 可以发布，执行证据缺失时门禁未知", async () => {
  const tasks = [{ ...testTask, status: "done" }];
  for (const [failure, gate] of [
    [undefined, "ready"],
    ["tasks", "unknown"],
  ]) {
    if (failure !== undefined && failure !== "tasks")
      throw new Error("测试参数无效");
    const { service } = setup({
      tasks,
      bugs: [],
      ...(failure ? { failure } : {}),
    });
    expect(
      await service.getPlanProgress({
        view: "release",
        product: "29",
        version: "V7.0.3",
      }),
    ).toMatchObject({
      data: { gate },
      completeness: failure ? "partial" : "complete",
    });
  }
});

it("AC-63 版本更换前的本地例外不能用于新版本", async () => {
  const store = openLocalStore({
    dbPath: ":memory:",
    baseUrl,
    account: "dev",
    clock,
  });
  try {
    const { service } = setup({
      stories: [{ ...story, lastEditedDate: "2026-11-25 12:00:00" }],
      store,
    });
    const query = { view: "release", product: "29", version: "V7.0.3" };
    store.waivers.upsert({
      ruleId: "R13",
      objectId: "31",
      approvedBy: "pm",
      reason: "旧版例外",
      at: clock() - 2 * 86_400_000,
    });
    expect((await service.getPlanProgress(query)).data).toMatchObject({
      gate: "blocked",
      waivers: [],
    });
    store.waivers.upsert({
      ruleId: "R13",
      objectId: "31",
      approvedBy: "pm",
      reason: "本版例外",
      at: clock(),
    });
    expect((await service.getPlanProgress(query)).data).toMatchObject({
      gate: "waiver",
      waivers: [{ reason: "本版例外" }],
    });
  } finally {
    store.close();
  }
});

it("AC-54 无快照时由共享挪月评论还原，遗留标记不造成重复计数", async () => {
  const actions = [
    {
      id: 1,
      actor: "dev",
      action: "commented",
      date: "2026-10-29 12:00:00",
      comment:
        '[bzt:reschedule v1 {"fromMonth":"2026-10","toMonth":"2026-11","reason":"上月依赖未完成"}]',
    },
  ];
  const { service } = setup({ stories: [{ ...story, actions }], bugs: [] });
  const output = await service.getMonthlyDevQueue({});
  expect(output).toMatchObject({
    scope: { filters: { teamIds: ["dev"] } },
    data: {
      carryOverSource: "history",
      buckets: { inDev: [{ id: 31, carriedOver: true }], carriedOver: [] },
      counts: { mainPool: 1, inDev: 1, carriedOver: 0 },
    },
  });
  expect(output.data).not.toHaveProperty("notReady");
});

it("AC-66 用实际开始和完成日期计算测试周期，统计历史逾期", async () => {
  const { service } = setup({
    tasks: [
      {
        ...testTask,
        status: "done",
        realStarted: "2026-11-23 10:00:00",
        finishedDate: "2026-11-25 18:00:00",
        deadline: "2026-11-24",
      },
    ],
  });
  const output = getPlanProgressOutputSchema.parse(
    await service.getPlanProgress({
      view: "iteration",
      product: "29",
      execution: "7",
    }),
  );
  expect(output.data).toMatchObject({
    overdueRate: { numerator: 1, denominator: 1 },
    testCycleMedianWorkdays: 2,
    testCycleSampleSize: 1,
  });
  assertNoSensitiveData(output);
});

it("AC-54 五个主桶各有独立归属，上月遗留不计作本月主池", async () => {
  const store = openLocalStore({
    dbPath: ":memory:",
    baseUrl,
    account: "dev",
    clock,
  });
  const otherExecution = {
    ...execution,
    id: 9,
    name: "【产品甲】【设计】2026年11月迭代",
  };
  const stories = [
    story,
    { ...story, id: 32, status: "draft" },
    { ...story, id: 33, plan: "" },
    { ...story, id: 35, plan: "", executions: [] },
    { ...story, id: 36, executions: [otherExecution] },
    { ...story, id: 37, plan: "" },
  ];
  const tasks = [
    testTask,
    { ...testTask, id: 12, story: 36, execution: 9, status: "done" },
    { ...testTask, id: 13, story: 37, status: "done" },
  ];
  try {
    store.snapshots.createSnapshotWithItems(
      {
        snapId: "previous",
        month: "2026-10",
        productId: 29,
        source: "local",
        takenAt: clock(),
        takenBy: "pm",
      },
      [
        {
          storyId: 35,
          planId: null,
          executionId: null,
          progressAtSnap: "待接收",
        },
      ],
    );
    const { service } = setup({
      stories,
      tasks,
      store,
      executions: [execution, otherExecution],
    });
    const output = getMonthlyDevQueueOutputSchema.parse(
      await service.getMonthlyDevQueue({ includeNotReady: true }),
    );
    expect(output.data).toMatchObject({
      buckets: {
        inDev: [{ id: 31 }],
        toReceive: [{ id: 33 }],
        carriedOver: [{ id: 35 }],
        planNoIteration: [{ id: 36 }],
        iterationNoPlan: [{ id: 37 }],
      },
      mainPoolIds: [31, 32, 36, 33, 37],
      counts: { mainPool: 5, notReady: 1, unbucketed: 0 },
      notReady: [{ id: 32 }],
    });
  } finally {
    store.close();
  }
});

it("AC-54 测试任务完成后，未关闭的严重 Bug 仍需要继续测试", async () => {
  const { service } = setup({ tasks: [{ ...testTask, status: "done" }] });
  expect(
    (await service.getMonthlyDevQueue({})).data.buckets.inDev,
  ).toMatchObject([{ id: 31, progress: { value: "测试中" } }]);
});

it("WP-38 父子需求均有直属任务时，计划和发布分母只计算子需求", async () => {
  const parentStory = { ...story, id: 34, isParent: true };
  const childStory = { ...story, id: 31, parent: 34, isParent: false };
  const { service } = setup({
    stories: [parentStory, childStory],
    tasks: [testTask, { ...testTask, id: 12, story: 34, status: "done" }],
    bugs: [],
  });
  const plan = await service.getPlanProgress({
    view: "plan",
    product: "29",
    plan: "22",
  });
  expect(plan.data).toMatchObject({
    total: 1,
    taskCompletionRate: { numerator: 0, denominator: 1 },
  });
  const release = await service.getPlanProgress({
    view: "release",
    product: "29",
    version: "V7.0.3",
  });
  expect(release.data).toMatchObject({
    storyIds: [31],
    testIncompleteStoryIds: [31],
  });
  expect(release.hints?.join()).toContain("父需求及其直属任务不计入");
});

it("WP-38 跨产品需求共享一次人员目录读取，巡检消费禅道豁免评论", async () => {
  const main = {
    ...story,
    linkStories: "42",
    actions: [
      {
        id: 1,
        actor: "module_owner",
        action: "commented",
        date: "2026-11-25 10:00:00",
        comment: '[bzt:waiver v1 {"rule":"R05","reason":"允许旧记录"}]',
      },
    ],
  };
  const { service, requests } = setup({
    teamConfig: teamConfigSchema.parse({
      ...config,
      modules: { "29:2": { name: "查询模块", designLead: "module_owner" } },
    }),
    useDirectory: true,
    stories: [
      main,
      {
        ...story,
        id: 42,
        product: 30,
        plan: "",
        executions: [],
        assignedTo: "peer",
      },
    ],
  });
  const result = await service.getPlanProgress({
    view: "iteration",
    product: "29",
    execution: "7",
  });
  expect(result.data).toMatchObject({
    complianceByOwner: [],
    crossProduct: [
      {
        stories: [
          { id: 31, currentOwner: { account: "dev", realname: "研发负责人" } },
          { id: 42, currentOwner: { account: "peer", realname: "跨产品同事" } },
        ],
      },
    ],
  });
  expect(
    requests.mock.calls.filter(([url]) => String(url).includes("/v2/users")),
  ).toHaveLength(1);
});

it("D-03 汇总视图（get_plan_progress）忽略未授权评论与未授权本地阶段要求缓存，采信有权作者", async () => {
  const store = openLocalStore({
    baseUrl,
    account: "dev",
    dbPath: ":memory:",
    clock,
  });
  try {
    store.stageRequirements.upsert({
      storyId: 31,
      stage: "acceptance",
      required: false,
      waiverReason: "未授权缓存",
      decidedBy: "stranger",
      decidedAt: clock(),
    });
    const doneTasks = [
      { ...testTask, id: 10, name: "【研发】查询", status: "done" },
      { ...testTask, id: 11, name: "【测试】查询", status: "done" },
    ];
    const unauthorizedStory = {
      ...story,
      status: "closed",
      closedReason: "done",
      actions: [
        {
          id: 1,
          actor: "stranger",
          action: "commented",
          date: "2026-11-25 10:00:00",
          comment:
            '[bzt:meta v1 {"stageRequirements":{"acceptance":{"required":false}}}]',
        },
      ],
    };
    const teamConfig = teamConfigSchema.parse({
      ...config,
      roles: { PM: ["pm_user"] },
      modules: { "29:2": { name: "查询模块", designLead: "module_owner" } },
    });
    const unauth = await setup({
      teamConfig,
      stories: [unauthorizedStory],
      tasks: doneTasks,
      bugs: [],
      store,
    }).service.getPlanProgress({
      view: "plan",
      product: "29",
      month: "2026-11",
    });
    expect(unauth.data).toMatchObject({
      counts: { completed: 0, unknown: 1 },
      storyDeliveryRate: { numerator: 0, denominator: 1, rate: 0 },
    });

    const authorizedStory = {
      ...unauthorizedStory,
      actions: [
        ...unauthorizedStory.actions,
        {
          id: 2,
          actor: "pm_user",
          action: "commented",
          date: "2026-11-25 10:05:00",
          comment:
            '[bzt:meta v1 {"stageRequirements":{"acceptance":{"required":false}}}]',
        },
      ],
    };
    const auth = await setup({
      teamConfig,
      stories: [authorizedStory],
      tasks: doneTasks,
      bugs: [],
      store,
    }).service.getPlanProgress({
      view: "plan",
      product: "29",
      month: "2026-11",
    });
    expect(auth.data).toMatchObject({
      counts: { completed: 1, unknown: 0 },
      storyDeliveryRate: { numerator: 1, denominator: 1, rate: 1 },
    });
  } finally {
    store.close();
  }
});
