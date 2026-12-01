import { z } from "zod";
import { zBool, zId, zNullableId } from "./common.ts";

const nativeStoryRelations = z.union([
  z.literal(["", "0", 0, null]).transform(() => false),
  z
    .union([
      z.int().positive(),
      z.string().regex(/^,?[1-9]\d*(?:,[1-9]\d*)*,?$/u),
    ])
    .transform(() => true),
]);

export const storyWriteTargetDto = z.object({
  id: zId,
  product: zId,
  type: z.literal("story"),
  deleted: zBool,
  twins: nativeStoryRelations.optional().catch(undefined),
  parent: z
    .union([zNullableId, z.literal([-1, "-1"])])
    .transform((parent) => parent !== null)
    .optional()
    .catch(undefined),
  isParent: zBool.optional().catch(undefined),
  linkStories: nativeStoryRelations.optional().catch(undefined),
});

export const storyWriteReceiptDto = z.object({ id: zId });
export const storyLinkReceiptDto = z.object({ status: z.literal("success") });
export const storyActionReceiptDto = z
  .union([
    z.object({ status: z.literal("success") }),
    z.object({ result: z.literal("success") }),
  ])
  .transform(() => undefined);
export const storyCommentReceiptDto = z
  .object({ data: zId })
  .transform(({ data }) => ({ id: data }));
