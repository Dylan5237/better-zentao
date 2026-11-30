import { z } from "zod";
import { PROBE_PRODUCT_ID } from "../../core/config-checks.ts";
import { actionDtoFor } from "../../core/dto/action.ts";
import {
  zAccount,
  zBool,
  zCollection,
  zHours,
  zId,
} from "../../core/dto/common.ts";
import type { ZentaoReadClient } from "../client.ts";
import { storyMentionedAccounts } from "../story-change.ts";
import {
  ISSUE_12_PROBE_SCOPE,
  probeDenied,
  readProbeRelationSet,
} from "./probe-scope.ts";
import { getReadClient } from "./read-client.ts";

const submitPath = "/api.php/v2/story/submitReview";
const id = z.int().positive();
const reviewerAccount = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s,，、;；\u0000-\u001f\u007f]+$/u);

export const storySubmissionRequest = z.strictObject({
  action: z.literal("story.submitReview"),
  productId: z.literal(PROBE_PRODUCT_ID),
  id,
  body: z.strictObject({ reviewer: z.tuple([reviewerAccount]) }),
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

const reviewForm = (timezone: string) =>
  z.object({
    story: z.object({
      id: zId,
      type: z.literal("story"),
      product: zId.refine((id) => id === PROBE_PRODUCT_ID),
      module: zId.refine((id) => id === ISSUE_12_PROBE_SCOPE.module),
      deleted: zBool.optional(),
      status: z.string(),
      assignedTo: zAccount,
      version: zId,
      stage: z.string().nullish(),
      twins: z.literal(["", "0", 0, null]),
      reviewer: z.union([
        z.array(reviewerAccount),
        z.string().transform((value) => value.split(",").filter(Boolean)),
        z.null().transform(() => []),
      ]),
    }),
    reviewers: z.union([z.record(reviewerAccount, z.string()), z.tuple([])]),
    needReview: z.literal(["", "checked='checked'"]),
    actions: zCollection(actionDtoFor(timezone), true),
  });

export async function readProbeStorySubmission(
  client: ZentaoReadClient,
  storyId: number,
  reviewer?: string,
) {
  const { http, timezone } = getReadClient(client);
  // ZenTao 22.6 story::submitReview renders the native form on GET.
  // Its mutating branch requires POST data and can affect twins.
  const form = await http.read(
    {
      pathTemplate: submitPath,
      query: { storyID: storyId },
      objectId: storyId,
      schemaFields: ["story", "reviewers", "needReview", "actions"],
    },
    reviewForm(timezone),
  );
  if (form.story.id !== storyId || form.story.deleted) throw probeDenied();
  return {
    status: form.story.status,
    assignedTo: form.story.assignedTo,
    version: form.story.version,
    stage: form.story.stage,
    currentReviewers: form.story.reviewer,
    reviewerAllowed:
      form.needReview === "" &&
      (reviewer === undefined
        ? Object.keys(form.reviewers).length > 0
        : Object.hasOwn(form.reviewers, reviewer)),
    actions: form.actions,
  };
}

const reviewFields = z.object({
  story: z.object({
    id: zId,
    type: z.literal("story"),
    product: zId.refine((value) => value === PROBE_PRODUCT_ID),
    module: zId.refine((value) => value === ISSUE_12_PROBE_SCOPE.module),
    status: z.literal("reviewing"),
    version: z.union([z.literal(1), z.literal("1")]),
    parent: z.literal([0, "0", "", null]),
    twins: z.literal([0, "0", "", null]),
    changedBy: z.literal(["", null]),
    assignedTo: reviewerAccount,
    pri: zId,
    estimate: zHours,
  }),
  reviewers: z.record(reviewerAccount, z.literal("")),
  isLastOne: z.literal(true),
  fields: z.object({
    result: z.object({ options: z.record(z.string(), z.string()) }),
    reviewedDate: z.object({ required: z.literal(false) }),
    assignedTo: z.object({ default: reviewerAccount }),
    estimate: z.object({ default: zHours }),
    pri: z.object({ default: zId }),
  }),
});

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
  // Revert changes the saved version. Reject requires a separate closing reason.
  if (
    (result !== "pass" && result !== "clarify") ||
    storyMentionedAccounts(comment).size > 0
  )
    throw probeDenied();
  const { http, account } = getReadClient(client);
  const { story, fields, reviewers } = await http.read(
    {
      pathTemplate: "/api.php/v2/story/review",
      query: { storyID: id },
      objectId: id,
      schemaFields: ["story", "reviewers", "isLastOne", "fields"],
    },
    reviewFields,
  );
  if (
    story.id !== id ||
    Object.keys(reviewers).length !== 1 ||
    !Object.hasOwn(reviewers, account) ||
    !Object.hasOwn(fields.result.options, result) ||
    fields.assignedTo.default !== story.assignedTo ||
    fields.pri.default !== story.pri ||
    fields.estimate.default !== (story.estimate ?? 0)
  )
    throw probeDenied();
  return {
    result,
    comment,
    assignedTo: story.assignedTo,
    pri: story.pri,
    estimate: fields.estimate.default,
  };
}
