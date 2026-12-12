import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { BztError } from "../core/errors.ts";
import type { Story } from "../core/dto/story.ts";
import {
  planDetailDtoFor,
  planStoryPageDtoFor,
  productPlanDto,
  walkProductPlans,
} from "../core/dto/plan.ts";
import type { PlanDetail, ProductPlan } from "../core/dto/plan.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { clientSchema, getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

const planPage = pageSchema("plans", productPlanDto);

export async function listProductPlans(
  client: ZentaoReadClient,
  productId: number,
): Promise<{ items: ProductPlan[]; truncated: boolean }> {
  const schema = planPage.refine(
    ({ items }) =>
      Array.from(walkProductPlans(items)).every(
        (plan) => plan.product === productId,
      ),
    { path: ["plans", "product"] },
  );
  return paginate(
    getReadClient(client).http,
    {
      pathTemplate: "/api.php/v1/products/{id}/plans",
      params: { id: productId },
      objectId: productId,
      schemaFields: ["plans", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema,
      // docs/06 §5.2 的分页总数包含嵌套的 L3 行。
      countItems: (items) => Array.from(walkProductPlans(items)).length,
    },
  );
}

export async function getPlanDetail(
  client: ZentaoReadClient,
  planId: number,
): Promise<PlanDetail> {
  const { http, timezone } = getReadClient(client);
  const schema = planDetailDtoFor(timezone).refine(
    (detail) => detail.plan.id === planId,
    { path: ["plan", "id"] },
  );
  return http.read(
    {
      pathTemplate: "/api.php/v2/productplan/view",
      query: { planID: planId },
      objectId: planId,
      schemaFields: Object.keys(schema.in.shape),
    },
    schema,
  );
}

const deniedPlan = z.object({ status: z.enum(["fail", "failed", "error"]) });
const pageSize = 100;
const planStoryPage = clientSchema((timezone) =>
  z.preprocess((payload) => {
    if (deniedPlan.safeParse(payload).success)
      throw new BztError("PERMISSION_DENIED", "禅道未确认当前计划可读。");
    return payload;
  }, planStoryPageDtoFor(timezone)),
);

export async function listPlanStories(
  client: ZentaoReadClient,
  plan: Pick<ProductPlan, "id" | "product">,
): Promise<{ items: Story[]; truncated: boolean }> {
  const state = getReadClient(client);
  const { http } = state;
  const schema = planStoryPage(state);
  const rows = new Map<number, Story>();
  let total: number | undefined;
  const mismatch = () =>
    new BztError("ZENTAO_SCHEMA_MISMATCH", "计划关联分页或归属不一致。");
  // 22.6 通常省略 storyPager，满页时必须继续，包括恰好 100 条。
  for (let pageID = 1; pageID <= 20; pageID++) {
    const {
      plan: current,
      product,
      planStories,
      storyPager,
    } = await http.read(
      {
        pathTemplate: "/api.php/v2/productplan/view",
        query: { planID: plan.id, pageID, recPerPage: pageSize },
        objectId: plan.id,
        schemaFields: ["plan", "product", "planStories", "storyPager"],
      },
      schema,
    );
    if (
      current.id !== plan.id ||
      current.product !== plan.product ||
      current.deleted ||
      (product && (product.id !== plan.product || product.deleted)) ||
      planStories.length > pageSize
    )
      throw mismatch();
    if (storyPager) {
      if (
        (storyPager.pageID !== undefined && storyPager.pageID !== pageID) ||
        (storyPager.recPerPage !== undefined &&
          storyPager.recPerPage !== pageSize) ||
        (total !== undefined && total !== storyPager.recTotal)
      )
        throw mismatch();
      total = storyPager.recTotal;
    }
    // 22.6 的 story.plan 可能为空或保留历史值，关系以回显计划下的 planStories 为准。
    const pageRows = new Map<number, Story>();
    for (const row of planStories) {
      const prior = pageRows.get(row.id);
      if (
        row.product !== plan.product ||
        row.deleted ||
        rows.has(row.id) ||
        (prior && !isDeepStrictEqual(prior, row))
      )
        throw mismatch();
      pageRows.set(row.id, row);
    }
    for (const [id, row] of pageRows) rows.set(id, row);
    const received = (pageID - 1) * pageSize + planStories.length;
    if (total !== undefined && received > total) throw mismatch();
    if (planStories.length < pageSize) {
      if (total !== undefined && received !== total) throw mismatch();
      return { items: [...rows.values()], truncated: false };
    }
  }
  return { items: [], truncated: true };
}
