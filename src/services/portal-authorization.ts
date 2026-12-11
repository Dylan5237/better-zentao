import { getStoryDetail } from "../api/story.ts";
import { listProducts } from "../api/product.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import type { TaskReadBoundary } from "../api/task.ts";
import { allTools } from "../contracts/tools/index.ts";
import type { TeamConfig } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import {
  effectiveRoleGrants,
  usesPersonalSelection,
  type AuthorizationSelection,
} from "./effective-authorization.ts";
import type { PortalRole } from "./portal.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";

type StoryAccess = {
  readonly client: ZentaoReadClient;
  readonly boundary: TaskReadBoundary;
};
export type ScopedStoryTargets = ReadonlyMap<number, number>;

export const productBoundPortalTools: ReadonlySet<string> = new Set([
  "query_stories",
  "assign_story",
]);

export async function selectPortalAuthorizationData(
  team: TeamConfig,
  access: StoryAccess & { readonly account: string },
  role: PortalRole,
  operation: string,
  input: unknown,
): Promise<{
  selection: AuthorizationSelection;
  storyTargets?: ScopedStoryTargets;
}> {
  const self = usesPersonalSelection(role, operation);
  const fallback = self
    ? { kind: "self" as const }
    : { kind: "workspace" as const };
  const grant = effectiveRoleGrants(team, access.account).find(
    (entry) => entry.role === role,
  );
  if (!grant?.actions.some((action) => action === operation))
    throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
  if (!grant.productIds) return { selection: fallback };

  if (operation === "query_stories") {
    const parsed = allTools.query_stories.input.safeParse(input);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "请核对表单字段。");
    const raw = parsed.data.product;
    const id =
      raw !== undefined && /^[1-9][0-9]*$/u.test(raw) ? Number(raw) : undefined;
    if (id === undefined || !grant.productIds.includes(id))
      return { selection: fallback };
    // 产品输入允许名称和编号。先验证确实存在同号可见产品，避免目录把失效编号当作名称。
    const { items } = await listProducts(access.client);
    if (!items.some((product) => product.id === id && !product.deleted))
      throw new BztError("PERMISSION_DENIED", "当前账号无法访问所选产品。");
    return { selection: { kind: "products", productIds: [id], self } };
  }
  if (operation === "assign_story") {
    const parsed = allTools.assign_story.input.safeParse(input);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "请核对表单字段。");
    const storyTargets = new Map<number, number>();
    for (const id of new Set(parsed.data.storyIds)) {
      const product = await readStoryProduct(access, id);
      if (!grant.productIds.includes(product)) throw storyTargetDenied();
      storyTargets.set(id, product);
    }
    return {
      selection: {
        kind: "products",
        productIds: [...new Set(storyTargets.values())],
      },
      storyTargets,
    };
  }
  return { selection: fallback };
}

function storyTargetDenied(): BztError {
  return new BztError(
    "PERMISSION_DENIED",
    "需求已超出本次指派的已核验产品范围。",
  );
}

async function readStoryProduct(
  { client, boundary }: StoryAccess,
  id: number,
): Promise<number> {
  const story = await getStoryDetail(client, id, boundary);
  if (story.id !== id || story.deleted) throw storyTargetDenied();
  return story.product;
}

function assignedStoryId(
  step: OperationStep,
  targets: ScopedStoryTargets,
): number {
  const { id, action, type, fromStep, product } = step;
  if (
    action !== "story.assign" ||
    type !== "story" ||
    fromStep !== undefined ||
    id === undefined ||
    targets.get(id) !== product
  )
    throw storyTargetDenied();
  return id;
}

export function assertScopedAssignmentPlan(
  plan: OperationPlan,
  targets: ScopedStoryTargets,
): void {
  if (
    plan.kind !== "assign_story" ||
    plan.steps.length !== targets.size ||
    new Set(plan.steps.map((step) => assignedStoryId(step, targets))).size !==
      targets.size
  )
    throw storyTargetDenied();
}

export async function assertCurrentStoryProduct(
  access: StoryAccess,
  id: number,
  product: number,
): Promise<void> {
  if ((await readStoryProduct(access, id)) !== product)
    throw storyTargetDenied();
}

export async function assertScopedAssignmentStep(
  access: StoryAccess,
  step: OperationStep,
  targets: ScopedStoryTargets,
): Promise<void> {
  await assertCurrentStoryProduct(
    access,
    assignedStoryId(step, targets),
    step.product,
  );
}

export function assertPortalQueryProducts(
  value: unknown,
  selected: readonly number[],
): void {
  // 缓存包装会附加快照元数据，实际报表仍须符合查询契约。
  const report = allTools.query_stories.output.strip().safeParse(value);
  const product = report.data?.scope.filters.product;
  if (
    !report.success ||
    typeof product !== "number" ||
    !selected.includes(product) ||
    report.data.data.items.some((item) => !selected.includes(item.product.id))
  )
    throw new BztError(
      "PERMISSION_DENIED",
      "查询返回的产品与本次授权范围不一致。",
    );
}
