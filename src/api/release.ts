import {
  mergeReleaseDetail,
  releaseDetailDto,
  releaseDto,
  type Release,
  type ReleaseDetail,
} from "../core/dto/release.ts";
import { BztError } from "../core/errors.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

const releases = pageSchema("releases", releaseDto);
const releaseDetails = pageSchema("releases", releaseDetailDto, false, true);

export interface ReleaseReadBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
}

export interface ReleaseListOptions extends ReleaseReadBoundary {
  readonly pageSize?: number;
  readonly maxPages?: number;
}

export async function listReleases(
  client: ZentaoReadClient,
  productId: number,
): Promise<{ items: Release[]; truncated: boolean }> {
  const { items, total } = await getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/products/{id}/releases",
      params: { id: productId },
      objectId: productId,
      schemaFields: ["releases", "total", "pager"],
    },
    releases,
  );
  return { items, truncated: total !== undefined && items.length < total };
}

/**
 * 发布列表按构建展开：同一发布 ID 会重复多行。这里按 ID 去重并合并 buildIds，
 * 完成判定只比较“不同发布数”与服务端 total，避免一条多构建发布提前结束分页。
 * 产品 ID 不存在时禅道会静默换产品，因此逐行断言 product 归属。
 */
export async function listProductReleases(
  client: ZentaoReadClient,
  productId: number,
  options: ReleaseListOptions = {},
): Promise<{ items: ReleaseDetail[]; truncated: boolean }> {
  const { http } = getReadClient(client);
  const {
    pageSize = 100,
    maxPages = 50,
    signal,
    isAuthorized,
    roundDeadline,
  } = options;
  const limit = Math.min(Math.max(Math.trunc(pageSize), 1), 100);
  const pages = Math.min(Math.max(Math.trunc(maxPages), 1), 50);
  const found = new Map<number, ReleaseDetail>();
  let total: number | undefined;
  let shortPage = false;
  for (let page = 1; page <= pages; page++) {
    const data = await http.read(
      {
        pathTemplate: "/api.php/v1/products/{id}/releases",
        params: { id: productId },
        objectId: productId,
        query: { limit, page },
        schemaFields: ["releases", "total", "pager"],
        signal,
        isAuthorized,
        roundDeadline,
      },
      releaseDetails,
    );
    if (
      (data.page !== undefined && data.page !== page) ||
      (data.limit !== undefined && data.limit !== limit) ||
      (total !== undefined &&
        data.total !== undefined &&
        total !== data.total) ||
      data.items.length > limit
    )
      return { items: sortedReleases(found), truncated: true };
    total = data.total ?? total;
    for (const row of data.items) {
      if (row.product !== productId)
        throw new BztError(
          "ZENTAO_SCHEMA_MISMATCH",
          "发布列表包含其他产品的记录。",
        );
      const current = found.get(row.id);
      found.set(row.id, current ? mergeReleaseDetail(current, row) : row);
    }
    if (total !== undefined && found.size >= total)
      return { items: sortedReleases(found), truncated: false };
    if (data.items.length < limit) {
      shortPage = true;
      break;
    }
  }
  return {
    items: sortedReleases(found),
    truncated: !shortPage || (total !== undefined && found.size < total),
  };
}

export async function getReleaseDetail(
  client: ZentaoReadClient,
  releaseId: number,
  options: ReleaseReadBoundary = {},
): Promise<ReleaseDetail> {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/releases/{id}",
      params: { id: releaseId },
      objectId: releaseId,
      schemaFields: [
        "id",
        "name",
        "product",
        "date",
        "releasedDate",
        "status",
        "deleted",
        "build",
        "builds",
      ],
      ...options,
    },
    releaseDetailDto,
  );
}

function sortedReleases(
  found: ReadonlyMap<number, ReleaseDetail>,
): ReleaseDetail[] {
  return [...found.values()].sort((left, right) => left.id - right.id);
}
