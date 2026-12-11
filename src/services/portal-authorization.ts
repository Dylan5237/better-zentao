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

export const productBoundPortalTools: ReadonlySet<string> = new Set([
  "query_stories",
  "assign_story",
]);

export async function selectPortalAuthorizationData(
  team: TeamConfig,
  access: {
    readonly account: string;
    readonly client: ZentaoReadClient;
    readonly boundary: TaskReadBoundary;
  },
  role: PortalRole,
  operation: string,
  input: unknown,
): Promise<AuthorizationSelection> {
  const self = usesPersonalSelection(role, operation);
  const fallback = self
    ? { kind: "self" as const }
    : { kind: "workspace" as const };
  const grant = effectiveRoleGrants(team, access.account).find(
    (entry) => entry.role === role,
  );
  if (!grant?.actions.some((action) => action === operation))
    throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
  if (!grant.productIds) return fallback;

  if (operation === "query_stories") {
    const parsed = allTools.query_stories.input.safeParse(input);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "请核对表单字段。");
    const raw = parsed.data.product;
    const id =
      raw !== undefined && /^[1-9][0-9]*$/u.test(raw) ? Number(raw) : undefined;
    if (id === undefined || !grant.productIds.includes(id)) return fallback;
    // 产品输入允许名称和编号。先验证确实存在同号可见产品，避免目录把失效编号当作名称。
    const { items } = await listProducts(access.client);
    if (!items.some((product) => product.id === id && !product.deleted))
      throw new BztError("PERMISSION_DENIED", "当前账号无法访问所选产品。");
    return { kind: "products", productIds: [id], self };
  }
  if (operation === "assign_story") {
    const parsed = allTools.assign_story.input.safeParse(input);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "请核对表单字段。");
    return selectStoryProducts(access, parsed.data.storyIds, grant.productIds);
  }
  return fallback;
}

export async function selectStoryProducts(
  {
    client,
    boundary,
  }: { readonly client: ZentaoReadClient; readonly boundary: TaskReadBoundary },
  storyIds: readonly number[],
  allowedProducts: readonly number[],
): Promise<AuthorizationSelection> {
  const productIds = new Set<number>();
  for (const id of new Set(storyIds)) {
    const story = await getStoryDetail(client, id, boundary);
    if (
      story.id !== id ||
      story.deleted ||
      !allowedProducts.includes(story.product)
    )
      throw new BztError("PERMISSION_DENIED", "当前职责无权操作所选需求。");
    productIds.add(story.product);
  }
  return { kind: "products", productIds: [...productIds] };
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
