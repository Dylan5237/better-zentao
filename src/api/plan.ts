import { z } from "zod";
import { zCollection, zCount } from "../core/dto/common.ts";
import {
  planDetailDtoFor,
  productPlanDto,
  walkProductPlans,
} from "../core/dto/plan.ts";
import type { PlanDetail, ProductPlan } from "../core/dto/plan.ts";
import { storyDtoFor, type Story } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import type { NativePlanReadScope } from "./business-batch-read.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

const planPage = pageSchema("plans", productPlanDto);
const unavailablePlan = z.object({ status: z.literal("fail") });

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
  plan: { readonly id: number; readonly product: number },
): Promise<{ items: Story[]; truncated: boolean }> {
  const page = await readPlanStoryRows(client, plan);
  return {
    items: page.items.map(({ story }) => story),
    truncated: page.truncated,
  };
}

export async function readNativePlanProof(
  client: ZentaoReadClient,
  selection: { readonly productId: number; readonly planId: number },
  scope: NativePlanReadScope,
): Promise<{ story: Story; branch: number }[] | undefined> {
  const source = getReadClient(client);
  if (source.collector || source.account !== scope.account)
    throw new BztError("PERMISSION_DENIED", "原生证明需要当前员工的会话。");
  const page = await readPlanStoryRows(
    client,
    { id: selection.planId, product: selection.productId },
    scope,
  );
  if (
    page.truncated ||
    new Set(page.items.map(({ story }) => story.id)).size !== page.items.length
  )
    return undefined;
  const verified: { story: Story; branch: number }[] = [];
  for (const row of page.items) {
    if (row.branch === undefined) return undefined;
    verified.push({ story: row.story, branch: row.branch });
  }
  return verified;
}

async function readPlanStoryRows(
  client: ZentaoReadClient,
  plan: { readonly id: number; readonly product: number },
  scope?: NativePlanReadScope,
) {
  const { http, timezone } = getReadClient(client);
  const pageSize = 100;
  const seen = new Set<number>();
  const storyDto = storyDtoFor(timezone);
  const planStory = z
    .looseObject({ branch: z.unknown().optional() })
    .transform((row, context) => {
      const result = storyDto.safeParse(row);
      if (!result.success) {
        context.addIssue({ code: "custom", message: "计划需求字段不合法。" });
        return z.NEVER;
      }
      return { story: result.data, branch: zCount.safeParse(row.branch).data };
    });
  const planPageDto = z
    .object({
      plan: productPlanDto,
      planStories: zCollection(planStory),
    })
    .transform((detail, context) => {
      const items = detail.planStories;
      if (
        detail.plan.id !== plan.id ||
        detail.plan.product !== plan.product ||
        detail.plan.deleted ||
        items.length > pageSize ||
        items.some(
          ({ story }) => seen.has(story.id) || story.product !== plan.product,
        )
      ) {
        context.addIssue({
          code: "custom",
          message: "计划关联分页或归属不一致。",
        });
        return z.NEVER;
      }
      for (const { story } of items) seen.add(story.id);
      return { items };
    });
  const schema = z.preprocess((payload) => {
    // 22.6 can reject private products in a successful HTTP response.
    if (unavailablePlan.safeParse(payload).success)
      throw new BztError("PERMISSION_DENIED", "禅道未确认当前计划可读。");
    return payload;
  }, planPageDto);
  // 22.6 的 JSON 详情省略 storyPager。满页时继续读取，包括恰好 100 条的情况。
  return paginate(
    http,
    {
      pathTemplate: "/api.php/v2/productplan/view",
      query: { planID: plan.id },
      objectId: plan.id,
      ...(scope && {
        freshAuthorization: true,
        signal: scope.signal,
        roundDeadline: scope.roundDeadline,
        isAuthorized: () => {
          scope.assertCurrent();
          return true;
        },
      }),
      schemaFields: ["plan", "planStories"],
    },
    { mode: "v2", pageSize, maxPages: 20, schema },
  );
}
