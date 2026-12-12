import { expect, it } from "vitest";
import { z } from "zod";
import {
  getPlanDetail,
  listPlanStories,
  listProductPlans,
} from "../../src/api/plan.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import {
  mockReadClient,
  mockReadFixture,
  readFixture,
} from "./read-fixture.ts";

it("Q11 两端均为待定的计划保留记录，但不推断日期", async () => {
  const { client } = mockReadFixture("product-plans", {
    transform: (body) => {
      const page = z
        .looseObject({ plans: z.array(z.looseObject({})) })
        .parse(body);
      return {
        ...page,
        plans: [
          { ...page.plans[0], begin: "待定", end: "待定" },
          ...page.plans.slice(1),
        ],
      };
    },
  });
  expect((await listProductPlans(client, 42)).items[0]).toMatchObject({
    begin: null,
    end: null,
  });
});

it("Q11 计划保留 L2 和 L3 层级、状态与日期，分页总数覆盖子计划", async () => {
  const { client } = mockReadFixture("product-plans", {
    path: "/api.php/v1/products/42/plans",
    query: { limit: "100", page: "1" },
  });
  const result = await listProductPlans(client, 42);
  expect(result.truncated).toBe(false);
  expect(result.items).toHaveLength(6);
  const first = result.items[0];
  expect(first).toMatchObject({
    id: 668,
    product: 42,
    parent: -1,
    status: "wait",
    begin: "2026-11-01",
    end: "2027-10-31",
    deleted: false,
  });
  expect(first?.children).toHaveLength(2);
  expect(first?.children[0]).toMatchObject({
    id: 707,
    parent: 668,
    status: "wait",
    begin: "2026-11-02",
    end: "2026-11-30",
    deleted: false,
    children: [],
  });
  assertNoSensitiveData(result);
});

it("Q11 计划空页不会掩盖仍有未读取的计划", async () => {
  const { client } = mockReadFixture("product-plans.empty");
  await expect(listProductPlans(client, 42)).resolves.toEqual({
    items: [],
    truncated: true,
  });
});

it("Q11 计划详情把数字键需求投影为数组，保留模块 ID 字典", async () => {
  const { client } = mockReadFixture("plan-detail", {
    path: "/api.php/v2/productplan/view",
    query: { planID: "707" },
  });
  const result = await getPlanDetail(client, 707);
  expect(result.plan).toMatchObject({ id: 707, product: 42, parent: 668 });
  expect(result.planStories).toMatchObject([
    { id: 3563, type: "story", status: "active" },
  ]);
  expect(result.modulePairs).toMatchObject({ "0": "/" });
  expect(result.modulePairs["546"]).toEqual(expect.any(String));
  expect(result.childrenPlans).toEqual([]);
  assertNoSensitiveData(result);
});

it("Q11 计划详情将 PHP 空模块数组投影为空字典", async () => {
  const { client } = mockReadFixture("plan-detail", {
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      modulePairs: [],
    }),
  });
  const result = await getPlanDetail(client, 707);
  expect(result.modulePairs).toStrictEqual({});
});

it("Q11 计划详情拒绝非空模块数组", async () => {
  const { client } = mockReadFixture("plan-detail", {
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      modulePairs: ["/"],
    }),
  });
  await expect(getPlanDetail(client, 707)).rejects.toHaveProperty(
    "code",
    "ZENTAO_SCHEMA_MISMATCH",
  );
});

it("Q11 计划详情兼容子计划和数组版需求集合", async () => {
  const { client } = mockReadFixture("plan-detail", {
    transform: (body) => {
      const detail = z
        .looseObject({
          planStories: z.record(z.string(), z.unknown()),
        })
        .parse(body);
      const { plans } = z
        .looseObject({ plans: z.array(z.unknown()) })
        .parse(readFixture("product-plans").body);
      const parent = z
        .looseObject({ children: z.array(z.looseObject({})) })
        .parse(plans[0]);
      return {
        ...detail,
        plan: parent,
        planStories: Object.values(detail.planStories),
        childrenPlans: parent.children.map((child) => ({
          ...child,
          status: "closed",
          deleted: "1",
        })),
      };
    },
  });
  await expect(getPlanDetail(client, 668)).resolves.toMatchObject({
    plan: { id: 668 },
    childrenPlans: [
      { id: 707, parent: 668, status: "closed", deleted: true },
      { id: 669, parent: 668, status: "closed", deleted: true },
    ],
    planStories: [{ id: 3563 }],
  });
});

const scope = { id: 707, product: 42 };
const nativePlan = {
  ...scope,
  deleted: false,
  parent: 668,
  title: "月计划",
  status: "wait",
  begin: null,
  end: null,
};
function relations(count: number, start = 1) {
  return Array.from({ length: count }, (_, i) => ({
    id: start + i,
    product: 42,
    plan: "708,707",
    type: "story",
    title: "需求",
    status: "active",
    deleted: false,
    spec: "omit",
  }));
}
it.each([0, 99, 100, 101, 200, 2000])(
  "CR-018 Q11 计划关系 %i 条按短页结束，上限丢弃未证集合",
  async (count) => {
    const pages: string[] = [];
    const { client } = mockReadClient((url) => {
      const page = Number(url.searchParams.get("pageID"));
      pages.push(
        [
          url.searchParams.get("planID"),
          url.searchParams.get("recPerPage"),
          page,
        ].join("/"),
      );
      const offset = (page - 1) * 100;
      return Response.json({
        plan: nativePlan,
        planStories: relations(Math.min(count - offset, 100), offset + 1),
        modulePairs: ["/"],
      });
    });
    const result = await listPlanStories(client, scope);
    expect(pages).toEqual(
      Array.from(
        { length: Math.min(20, Math.floor(count / 100) + 1) },
        (_, i) => "707/100/" + (i + 1),
      ),
    );
    expect(result.truncated).toBe(count === 2000);
    expect(result.items.map((row) => row.id)).toEqual(
      count === 2000 ? [] : relations(count).map((row) => row.id),
    );
    expect(result.items[0]).not.toEqual(
      expect.objectContaining({ spec: expect.anything() }),
    );
  },
);
it("CR-018 Q11 仅取计划标识及关系，兼容无反向计划字段的数字键需求", async () => {
  const { client } = mockReadClient(() =>
    Response.json({
      plan: { ...scope, deleted: 0 },
      planStories: { "1": { ...relations(1)[0], plan: undefined } },
      childrenPlans: "ignored",
    }),
  );
  await expect(listPlanStories(client, scope)).resolves.toMatchObject({
    items: [{ id: 1 }],
    truncated: false,
  });
});
it.each(["", "708"])(
  "CR-018 Q11 反向计划为 %s 时只采用当前计划返回的关联",
  async (plan) => {
    const { client } = mockReadClient(() =>
      Response.json({
        plan: nativePlan,
        planStories: [{ ...relations(1)[0], plan }],
      }),
    );
    await expect(listPlanStories(client, scope)).resolves.toMatchObject({
      items: [{ id: 1 }],
      truncated: false,
    });
  },
);

const second = {
  plan: nativePlan,
  planStories: relations(1, 101),
  modulePairs: {},
};
it.each([
  [
    "同页冲突",
    {
      planStories: [
        ...relations(1, 101),
        { ...relations(1, 101)[0], status: "closed" },
      ],
    },
  ],
  ["跨页重复", { planStories: relations(1) }],
  ["超长页", { planStories: relations(101, 101) }],
  ["计划漂移", { plan: { ...nativePlan, id: 708 } }],
  ["产品漂移", { plan: { ...nativePlan, product: 43 } }],
  ["产品上下文漂移", { product: { id: 43 } }],
  ["删除计划", { plan: { ...nativePlan, deleted: 1 } }],
  ["需求越界", { planStories: [{ ...relations(1, 101)[0], product: 43 }] }],
  ["删除需求", { planStories: [{ ...relations(1, 101)[0], deleted: 1 }] }],
  ["页码漂移", { storyPager: { pageID: 1, recTotal: 101 } }],
  ["短页缺失", { storyPager: { pageID: 2, recTotal: 102 } }],
] as const)("CR-018 Q11 第二页%s时拒绝整段", async (_, patch) => {
  const { client } = mockReadClient((url) =>
    Response.json(
      url.searchParams.get("pageID") === "1"
        ? { ...second, planStories: relations(100) }
        : { ...second, ...patch },
    ),
  );
  await expect(listPlanStories(client, scope)).rejects.toHaveProperty(
    "code",
    "ZENTAO_SCHEMA_MISMATCH",
  );
});
it.each([
  [403, "PERMISSION_DENIED"],
  [408, "ZENTAO_TIMEOUT"],
  [200, "PERMISSION_DENIED"],
] as const)(
  "CR-018 Q11 第二页 HTTP %i 失败不返回前页",
  async (status, code) => {
    const { client } = mockReadClient((url) =>
      url.searchParams.get("pageID") === "1"
        ? Response.json({ ...second, planStories: relations(100) })
        : Response.json({ ...second, status: "fail" }, { status }),
    );
    await expect(listPlanStories(client, scope)).rejects.toHaveProperty(
      "code",
      code,
    );
  },
);

it("CR-018 AC-60 同页完全重复只计一次，保留需求分支", async () => {
  const row = { ...relations(1)[0], branch: "2" };
  const { client } = mockReadClient(() =>
    Response.json({ ...second, planStories: [row, row] }),
  );
  await expect(listPlanStories(client, scope)).resolves.toMatchObject({
    items: [{ id: 1, branch: 2 }],
    truncated: false,
  });
});
it("CR-018 Q11 总数跨页变化时拒绝，即使末页数量吻合", async () => {
  const { client } = mockReadClient((url) =>
    Response.json(
      url.searchParams.get("pageID") === "1"
        ? {
            ...second,
            planStories: relations(100),
            storyPager: { recTotal: 102 },
          }
        : { ...second, storyPager: { recTotal: 101 } },
    ),
  );
  await expect(listPlanStories(client, scope)).rejects.toHaveProperty(
    "code",
    "ZENTAO_SCHEMA_MISMATCH",
  );
});
