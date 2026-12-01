import { z } from "zod";
import { PROBE_PRODUCT_ID } from "../../core/config-checks.ts";
import {
  assertStoryReviewForm,
  storyReviewerAccount,
} from "../../core/dto/story-review.ts";
import type { ZentaoReadClient } from "../client.ts";
import { storyMentionedAccounts } from "../story-change.ts";
import {
  ISSUE_12_PROBE_SCOPE,
  probeDenied,
  readProbeRelationSet,
} from "./probe-scope.ts";
import { getReadClient } from "./read-client.ts";
import {
  readStoryReviewForm,
  readStorySubmissionForm,
} from "../story-review.ts";

const id = z.int().positive();

export const storySubmissionRequest = z.strictObject({
  action: z.literal("story.submitReview"),
  productId: z.literal(PROBE_PRODUCT_ID),
  id,
  body: z.strictObject({ reviewer: z.tuple([storyReviewerAccount]) }),
});

const relationKey = z
  .string()
  .regex(/^(?:story|requirement|epic|unknown):[1-9]\d*$/u);
const relationKeys = z
  .array(relationKey)
  .refine((keys) => new Set(keys).size === keys.length);
export const storyPairBaseline = z.strictObject({
  forward: relationKeys,
  reverse: relationKeys,
});
export type StoryPairBaseline = z.output<typeof storyPairBaseline>;

export const unlinkStoryRequest = z.strictObject({
  action: z.literal("story.unlinkStory"),
  productId: z.literal(PROBE_PRODUCT_ID),
  id,
  linkedStoryId: id,
  body: z.strictObject({}),
});

export async function readProbeStoryPair(
  client: ZentaoReadClient,
  from: number,
  to: number,
) {
  if (from === to) throw probeDenied();
  const [forward, reverse] = await Promise.all([
    readProbeRelationSet(client, from, "story"),
    readProbeRelationSet(client, to, "story"),
  ]);
  return { forward: [...forward], reverse: [...reverse] };
}

export async function readProbeStorySubmission(
  client: ZentaoReadClient,
  storyId: number,
  reviewer?: string,
) {
  const form = await readStorySubmissionForm(client, storyId);
  if (
    form.id !== storyId ||
    form.product !== PROBE_PRODUCT_ID ||
    form.module !== ISSUE_12_PROBE_SCOPE.module ||
    form.deleted ||
    form.hasTwins
  )
    throw probeDenied();
  return {
    status: form.status,
    assignedTo: form.assignedTo,
    version: form.version,
    stage: form.stage,
    currentReviewers: form.currentReviewers,
    reviewerAllowed:
      form.reviewByDefault &&
      (reviewer === undefined
        ? form.availableReviewers.length > 0
        : form.availableReviewers.includes(reviewer)),
    actions: form.actions,
  };
}

export async function prepareProbeStoryReview(
  client: ZentaoReadClient,
  id: number,
  result: string,
  comment: string,
): Promise<{
  result: "pass" | "clarify";
  comment: string;
  assignedTo: string;
  estimate: number;
  pri: number;
}> {
  if (
    (result !== "pass" && result !== "clarify") ||
    storyMentionedAccounts(comment).size > 0
  )
    throw probeDenied();
  const form = await readStoryReviewForm(client, id);
  if (
    form.id !== id ||
    form.product !== PROBE_PRODUCT_ID ||
    form.module !== ISSUE_12_PROBE_SCOPE.module ||
    form.deleted ||
    form.hasTwins ||
    form.changedBy ||
    form.version !== 1 ||
    !form.results.includes(result)
  )
    throw probeDenied();
  return {
    result,
    comment,
    ...assertStoryReviewForm(form, getReadClient(client).account),
  };
}
