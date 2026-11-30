import { z } from "zod";
import { storyReviewerAccount } from "../../core/dto/story-review.ts";

const id = z.int().positive();
const text = z.string().trim().min(1);
const comment = text.refine((value) => !/\[bzt:/iu.test(value));
const target = { storyId: id };
const edit = z
  .object({
    title: text.optional(),
    pri: z.int().min(1).max(4).optional(),
    module: id.optional(),
    plan: id.optional(),
    version: text.optional(),
  })
  .strict();
const spec = z
  .object({
    background: z.string().optional(),
    scope: text.optional(),
    notInScope: z.string().optional(),
    designRef: z
      .object({ doc: text, section: text, version: text.optional() })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .refine((patch) => Object.values(patch).some((value) => value !== undefined));

const storyRelation = z
  .object({ ...target, kind: z.enum(["story", "requirement"]), targetId: id })
  .strict()
  .refine(({ storyId, targetId }) => storyId !== targetId);

export const storyLifecycleContracts = {
  story_edit: edit
    .extend(target)
    .strict()
    .refine((input) =>
      Object.entries(input).some(
        ([key, value]) => key !== "storyId" && value !== undefined,
      ),
    ),
  story_change: z
    .object({
      ...target,
      title: text.optional(),
      spec: spec.optional(),
      verify: text.optional(),
      comment: comment.optional(),
    })
    .strict()
    .refine(
      (patch) =>
        patch.title !== undefined ||
        patch.spec !== undefined ||
        patch.verify !== undefined,
    ),
  story_submit_review: z.strictObject({
    ...target,
    reviewer: storyReviewerAccount.optional(),
  }),
  story_review: z
    .object({
      ...target,
      result: z.enum(["pass", "revert", "clarify", "reject"]),
      comment,
    })
    .strict(),
  story_transition: z
    .object({ ...target, action: z.enum(["activate", "reopen"]) })
    .strict(),
  story_comment: z.object({ ...target, comment }).strict(),
  story_link: storyRelation,
  story_unlink: storyRelation,
  story_history: z.object(target).strict(),
};
