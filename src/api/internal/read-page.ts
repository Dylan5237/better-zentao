import { z } from "zod";
import { zCollection, zCount, zId } from "../../core/dto/common.ts";

const v1PageMetadata = z.object({
  page: zId.optional(),
  limit: zId.optional(),
});

export function pageSchema<T>(
  key: string,
  item: z.ZodType<T>,
  positiveKeys = false,
  checkPage = false,
) {
  const rows = zCollection(item, positiveKeys);
  return z
    .looseObject({
      total: zCount.optional(),
      pager: z.object({ recTotal: zCount.optional() }).nullish(),
    })
    .transform((value, context) => {
      const parsed = rows.safeParse(value[key]);
      if (!parsed.success) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "禅道列表结构不合法。",
        });
        return z.NEVER;
      }
      const pagination = checkPage
        ? v1PageMetadata.safeParse(value)
        : undefined;
      if (pagination && !pagination.success) {
        context.addIssue({
          code: "custom",
          path: ["page"],
          message: "禅道分页标记无效。",
        });
        return z.NEVER;
      }
      const count = value.total ?? value.pager?.recTotal;
      return {
        items: parsed.data,
        ...(count === undefined ? {} : { total: count }),
        ...pagination?.data,
      };
    });
}
