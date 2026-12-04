import { z } from "zod";
import { brandDto, zBool, zDate, zId, zNullableId } from "./common.ts";

const releaseBrand: unique symbol = Symbol("Release");
const releaseDetailBrand: unique symbol = Symbol("ReleaseDetail");

export const releaseDto = z
  .object({
    id: zId,
    name: z.string().min(1),
    product: zNullableId.optional(),
    date: zDate.optional(),
    status: z.string().optional(),
  })
  .transform((release) => brandDto(release, releaseBrand));

export type Release = z.infer<typeof releaseDto>;

const releaseBuild = z.object({
  // 构建可能以数字 ID 或 "trunk" 等字符串出现；只有数字 ID 能参与发布关联。
  id: z.union([zId, z.string().min(1)]),
  name: z.string().optional(),
});

export const releaseDetailDto = z
  .object({
    id: zId,
    name: z.string().min(1),
    product: zNullableId.optional(),
    date: zDate.optional(),
    releasedDate: zDate.optional(),
    status: z.string().optional(),
    deleted: zBool.optional(),
    build: z.union([releaseBuild, z.string(), z.null()]).optional(),
    builds: z.array(releaseBuild).optional(),
  })
  .transform((release) => {
    const buildIds = [
      ...(typeof release.build === "object" && release.build !== null
        ? [release.build.id]
        : []),
      ...(release.builds ?? []).map(({ id }) => id),
    ].flatMap((id) => (typeof id === "number" ? [id] : []));
    return brandDto(
      {
        id: release.id,
        name: release.name,
        product: release.product ?? null,
        date: release.date ?? null,
        releasedDate: release.releasedDate ?? null,
        status: release.status ?? null,
        deleted: release.deleted ?? false,
        buildIds: [...new Set(buildIds)].sort((left, right) => left - right),
      },
      releaseDetailBrand,
    );
  });

export type ReleaseDetail = z.output<typeof releaseDetailDto>;

/**
 * 产品发布列表按构建展开，同一发布 ID 会在多行重复出现；
 * 合并时保留同一发布对象并累积全部构建 ID。
 */
export function mergeReleaseDetail(
  current: ReleaseDetail,
  incoming: ReleaseDetail,
): ReleaseDetail {
  return brandDto(
    {
      ...current,
      buildIds: [...new Set([...current.buildIds, ...incoming.buildIds])].sort(
        (left, right) => left - right,
      ),
    },
    releaseDetailBrand,
  );
}
