import { z } from "zod";

export { preparedOperationSchema as rescheduleStoryOutputSchema } from "../operation.ts";

import { flowMonthSchema } from "../flow-scope.ts";
export { flowMonthSchema, normalizedMonthSchema } from "../flow-scope.ts";

// docs/07 §4.5。
export const rescheduleStoryInputSchema = z
  .object({
    storyIds: z.array(z.int().positive()).min(1).max(100),
    toMonth: flowMonthSchema,
    reason: z.string().trim().min(1),
    moveTasks: z.boolean().optional(),
  })
  .strict();

export type RescheduleStoryInput = z.input<typeof rescheduleStoryInputSchema>;
