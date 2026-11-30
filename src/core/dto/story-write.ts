import { z } from "zod";
import { zId } from "./common.ts";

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
