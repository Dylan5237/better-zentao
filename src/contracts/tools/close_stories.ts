import { z } from "zod";
import { storyCloseReasonSchema } from "../../core/story-close.ts";
import { cleanupSchema } from "../flow-scope.ts";

export { preparedOperationSchema as closeStoriesOutputSchema } from "../operation.ts";

const text = z.string().trim().min(1);

// docs/07 §4.6，docs/09 AC-52。
export const closeStoriesInputSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("story"),
      storyIds: z.array(z.int().positive()).min(1).max(100),
      closedReason: storyCloseReasonSchema.optional(),
      comment: text.optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("cleanup"),
      cleanup: cleanupSchema,
    })
    .strict(),
]);

export type CloseStoriesInput = z.input<typeof closeStoriesInputSchema>;
