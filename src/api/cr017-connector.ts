import { z } from "zod";
import { zCount } from "../core/dto/common.ts";
import { storyDtoFor } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";

// CR-017 POC: called with the same current employee client used for native API reads.
export async function readConnectorPlan(
  client: ZentaoReadClient,
  selection: { readonly productId: number; readonly planId: number },
  scope: {
    readonly account: string;
    readonly signal?: AbortSignal;
    readonly roundDeadline?: number;
    assertCurrent(): void;
  },
) {
  const source = getReadClient(client);
  if (source.collector || source.account !== scope.account)
    throw new BztError("PERMISSION_DENIED", "连接器需要当前员工的原生会话。");
  const storyDto = storyDtoFor(source.timezone);
  const row = z.looseObject({ branch: zCount }).transform((data, context) => {
    const story = storyDto.safeParse(data);
    if (
      !story.success ||
      story.data.product !== selection.productId ||
      story.data.deleted
    ) {
      context.addIssue({
        code: "custom",
        message: "计划需求结构或归属不一致。",
      });
      return z.NEVER;
    }
    return { branch: data.branch, story: story.data };
  });
  const result = z
    .object({
      version: z.literal(1),
      completeness: z.literal("complete"),
      coverage: z.literal("planStories"),
      scope: z.object({
        productId: z.literal(selection.productId),
        planId: z.literal(selection.planId),
      }),
      rows: z.array(row).max(2_000),
    })
    .refine(
      ({ rows }) =>
        new Set(rows.map(({ story }) => story.id)).size === rows.length,
    );
  const schema = z.union([
    result,
    z.object({ data: result }).transform(({ data }) => data),
  ]);
  const batch = await source.http.read(
    {
      pathTemplate: "/api.php/v2/productplan/bztcr017",
      query: { productId: selection.productId, planId: selection.planId },
      freshAuthorization: true,
      isAuthorized: () => {
        scope.assertCurrent();
        return true;
      },
      signal: scope.signal,
      roundDeadline: scope.roundDeadline,
      schemaFields: ["version", "completeness", "coverage", "scope", "rows"],
    },
    schema,
  );
  return batch.rows;
}
