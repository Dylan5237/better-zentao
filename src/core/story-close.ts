import { z } from "zod";
import { BztError } from "./errors.ts";

export const storyCloseReasonSchema = z.enum([
  "done",
  "cancel",
  "duplicate",
  "postponed",
  "willnotdo",
]);

// docs/06 §6.4: only cancellation was verified for the shared close endpoint.
export function storyCloseCapability(value: unknown) {
  const reason = storyCloseReasonSchema.safeParse(value);
  if (!reason.success)
    throw new BztError("INVALID_INPUT", "需求关闭步骤缺少有效的关闭原因。");
  return reason.data === "cancel"
    ? "story.close"
    : "story.close." + reason.data;
}
