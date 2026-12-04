import type { z } from "zod";
import {
  bugDetailDtoFor,
  bugDtoFor,
  bugLifecycleDtoFor,
  bugPreviewDtoFor,
  type Bug,
  type BugDetail,
  type BugLifecycleRow,
  type BugPreviewRow,
} from "../core/dto/bug.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

export interface BugReadBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
}

export interface BugLifecycleListOptions extends BugReadBoundary {
  readonly maxPages?: number;
}

export async function listProductBugs(
  client: ZentaoReadClient,
  productId: number,
): Promise<{ items: Bug[]; truncated: boolean }> {
  const { http, timezone } = getReadClient(client);
  const result = await paginate(
    http,
    {
      pathTemplate: "/api.php/v1/products/{id}/bugs",
      params: { id: productId },
      objectId: productId,
      query: { status: "unclosed" },
      schemaFields: ["bugs", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: pageSchema("bugs", bugDtoFor(timezone)),
    },
  );
  // 先按服务端的总数判断分页完成，再剔除服务端可能混返的关闭项。
  return {
    ...result,
    items: result.items.filter(({ status }) => status !== "closed"),
  };
}

/**
 * 生命周期发现用 `status=all`：22.6 的 status 是浏览类型白名单，
 * `resolved`/`closed` 会得到 HTTP 200 空列表，只有 `all` 能包含已解决与已关闭项。
 * 产品不存在时禅道会静默换成首个可见产品，因此逐行核对 product 归属。
 */
export async function listProductBugsForLifecycle(
  client: ZentaoReadClient,
  productId: number,
  options: BugLifecycleListOptions = {},
): Promise<{
  items: BugLifecycleRow[];
  truncated: boolean;
  productMismatch: boolean;
}> {
  return readLifecycleRows(client, productId, options, bugLifecycleDtoFor);
}

export async function listProductBugsForPreview(
  client: ZentaoReadClient,
  productId: number,
  options: BugLifecycleListOptions = {},
): Promise<{
  items: BugPreviewRow[];
  truncated: boolean;
  productMismatch: boolean;
}> {
  return readLifecycleRows(client, productId, options, bugPreviewDtoFor);
}

async function readLifecycleRows<T extends { id: number; product: number }>(
  client: ZentaoReadClient,
  productId: number,
  options: BugLifecycleListOptions,
  dto: (timezone: string) => z.ZodType<T>,
) {
  const { http, timezone } = getReadClient(client);
  const { maxPages = 50, signal, isAuthorized, roundDeadline } = options;
  const result = await paginate(
    http,
    {
      pathTemplate: "/api.php/v1/products/{id}/bugs",
      params: { id: productId },
      objectId: productId,
      query: { status: "all" },
      schemaFields: ["bugs", "total", "pager"],
      signal,
      isAuthorized,
      roundDeadline,
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: pageSchema("bugs", dto(timezone), false, true),
      stableScope: { maxPages, identity: (bug) => bug.id },
    },
  );
  return {
    items: result.items.filter(({ product }) => product === productId),
    truncated: result.truncated,
    productMismatch: result.items.some(({ product }) => product !== productId),
  };
}

export async function getBugDetail(
  client: ZentaoReadClient,
  bugId: number,
  options: BugReadBoundary = {},
): Promise<BugDetail> {
  const { http, timezone } = getReadClient(client);
  return http.read(
    {
      pathTemplate: "/api.php/v1/bugs/{id}",
      params: { id: bugId },
      objectId: bugId,
      schemaFields: [
        "id",
        "product",
        "status",
        "resolution",
        "resolvedBuild",
        "feedbackBy",
        "resolvedBy",
        "closedBy",
        "lastEditedDate",
        "deleted",
      ],
      ...options,
    },
    bugDetailDtoFor(timezone),
  );
}

export async function listProjectBugs(
  client: ZentaoReadClient,
  projectId: number,
): Promise<{ items: Bug[]; truncated: boolean }> {
  const { http, timezone } = getReadClient(client);
  return paginate(
    http,
    {
      pathTemplate: "/api.php/v1/projects/{id}/bugs",
      params: { id: projectId },
      objectId: projectId,
      schemaFields: ["bugs", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: pageSchema("bugs", bugDtoFor(timezone)),
    },
  );
}
