import { z } from "zod";
import { BztError } from "../../core/errors.ts";
import type { createZentaoHttp, ReadRequest } from "./http.ts";

const maxPages = 50;
const pageSizeSetting = z.int().positive();
const paginationMode = z.enum(["v1", "v2"]);

interface PaginationOptions<T> {
  readonly maxPages?: number;
  readonly mode: z.infer<typeof paginationMode>;
  readonly pageSize: number;
  readonly schema: z.ZodType<{
    items: readonly T[];
    total?: number;
    page?: number;
    limit?: number;
  }>;
  readonly countItems?: (items: readonly T[]) => number;
  readonly stableScope?: {
    readonly maxPages: number;
    readonly identity: (item: T) => number;
  };
}

export async function paginate<T>(
  http: Pick<ReturnType<typeof createZentaoHttp>, "read">,
  request: ReadRequest,
  options: PaginationOptions<T>,
): Promise<{ items: T[]; truncated: boolean }> {
  const { mode, pageSize, schema, countItems, stableScope } = options;
  const pageLimit = stableScope?.maxPages ?? options.maxPages ?? maxPages;
  if (
    !pageSizeSetting.safeParse(pageSize).success ||
    !paginationMode.safeParse(mode).success ||
    !pageSizeSetting.max(maxPages).safeParse(pageLimit).success
  ) {
    throw new BztError("INVALID_INPUT", "禅道分页参数不合法。");
  }

  const items: T[] = [];
  const seen = new Set<number>();
  let received = 0;
  let total: number | undefined;
  const [sizeKey, pageKey] =
    mode === "v1"
      ? (["limit", "page"] as const)
      : (["recPerPage", "pageID"] as const);
  for (let page = 1; page <= pageLimit; page++) {
    const data = await http.read(
      {
        ...request,
        query: { ...request.query, [sizeKey]: pageSize, [pageKey]: page },
      },
      schema,
    );
    if (stableScope) {
      if (
        data.total === undefined ||
        (data.page !== undefined && data.page !== page) ||
        (data.limit !== undefined && data.limit !== pageSize) ||
        (total !== undefined && total !== data.total) ||
        data.items.length > pageSize ||
        received + data.items.length > data.total
      ) {
        return { items, truncated: true };
      }
      for (const item of data.items) {
        const key = stableScope.identity(item);
        if (seen.has(key)) return { items, truncated: true };
        seen.add(key);
      }
    }
    for (const item of data.items) items.push(item);
    const pageCount = countItems?.(data.items) ?? data.items.length;
    received += pageCount;
    total = data.total ?? total;
    if (total !== undefined && received >= total)
      return { items, truncated: false };
    if (pageCount < pageSize) return { items, truncated: total !== undefined };
  }
  return { items, truncated: true };
}
