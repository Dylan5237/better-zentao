import { z } from "zod";
import { zCollection } from "../core/dto/common.ts";
import {
  planDetailDtoFor,
  productPlanDto,
  walkProductPlans,
} from "../core/dto/plan.ts";
import type { PlanDetail, ProductPlan } from "../core/dto/plan.ts";
import { storyDtoFor } from "../core/dto/story.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { getReadClient } from "./internal/read-client.ts";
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

export async function listPlanStories(
  client: ZentaoReadClient,
  plan: Pick<ProductPlan, "id" | "product">,
) {
  const { http, timezone } = getReadClient(client);
  const pageSize = 100;
  const seen = new Set<number>();
  const schema = z
    .object({
      plan: productPlanDto,
      planStories: zCollection(storyDtoFor(timezone)),
    })
    .transform((detail, context) => {
      const items = detail.planStories;
      if (
        detail.plan.id !== plan.id ||
        detail.plan.product !== plan.product ||
        detail.plan.deleted ||
        items.length > pageSize ||
        items.some(
          ({ id, product }) => seen.has(id) || product !== plan.product,
        )
      ) {
        context.addIssue({
          code: "custom",
          message: "计划关联分页或归属不一致。",
        });
        return z.NEVER;
      }
      for (const { id } of items) seen.add(id);
      return { items };
    });
  // 22.6 的 JSON 详情省略 storyPager。满页时继续读取，包括恰好 100 条的情况。
  return paginate(
    http,
    {
      pathTemplate: "/api.php/v2/productplan/view",
      query: { planID: plan.id },
      objectId: plan.id,
      schemaFields: ["plan", "planStories"],
    },
    { mode: "v2", pageSize, maxPages: 20, schema },
  );
}
