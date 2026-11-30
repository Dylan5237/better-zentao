import { z } from "zod";
import { BztError } from "../errors.ts";
import { actionDtoFor } from "./action.ts";
import { zAccount, zBool, zCollection, zHours, zId } from "./common.ts";

export const storyReviewerAccount = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s,，、;；\u0000-\u001f\u007f]+$/u);
export const storyReviewResults = ["pass", "clarify"] as const;
export type SupportedStoryReview = (typeof storyReviewResults)[number];

const noRelation = z.literal([0, "0", "", null]);
const subject = z.object({
  id: zId,
  product: zId,
  module: zId,
  type: z.literal("story"),
  status: z.string(),
  version: zId,
  deleted: zBool.optional(),
  twins: z.union([noRelation, z.string().min(1), z.int().positive()]),
  assignedTo: zAccount,
});
const reviewerList = z.union([
  z.array(storyReviewerAccount),
  z
    .string()
    .transform((value) => value.split(",").filter(Boolean))
    .pipe(z.array(storyReviewerAccount)),
  z.null().transform(() => []),
]);

export const storySubmissionFormDto = (timezone: string) =>
  z
    .object({
      story: subject.extend({
        reviewer: reviewerList,
        stage: z.string().nullish(),
      }),
      reviewers: z.union([
        z.record(storyReviewerAccount, z.string()),
        z.tuple([]),
      ]),
      needReview: z.literal(["", "checked='checked'"]),
      actions: zCollection(actionDtoFor(timezone), true),
    })
    .transform(
      ({
        story: { reviewer, twins, ...story },
        reviewers,
        needReview,
        actions,
      }) => ({
        ...story,
        hasTwins: !noRelation.safeParse(twins).success,
        currentReviewers: reviewer,
        availableReviewers: Object.keys(reviewers),
        reviewByDefault: needReview === "",
        actions,
      }),
    );
export type StorySubmissionForm = z.output<
  ReturnType<typeof storySubmissionFormDto>
>;

export const storyReviewFormDto = z
  .object({
    story: subject.extend({
      parent: z.union([noRelation, zId]),
      isParent: zBool.optional(),
      changedBy: zAccount,
      pri: zId,
      estimate: zHours,
    }),
    reviewers: z.record(storyReviewerAccount, z.string().nullable()),
    isLastOne: zBool,
    fields: z.object({
      result: z.object({ options: z.record(z.string(), z.string()) }),
      reviewedDate: z.object({ required: zBool }),
      assignedTo: z.object({ default: storyReviewerAccount }),
      estimate: z.object({ default: zHours }),
      pri: z.object({ default: zId }),
    }),
  })
  .transform(
    ({ story: { parent, twins, ...story }, reviewers, isLastOne, fields }) => ({
      ...story,
      hasParent: !noRelation.safeParse(parent).success,
      hasTwins: !noRelation.safeParse(twins).success,
      singlePendingReviewer:
        isLastOne && Object.keys(reviewers).length === 1
          ? (Object.entries(reviewers).find(
              ([, result]) => result === "",
            )?.[0] ?? null)
          : null,
      dateRequired: fields.reviewedDate.required,
      results: storyReviewResults.filter((result) =>
        Object.hasOwn(fields.result.options, result),
      ),
      retained:
        fields.assignedTo.default === story.assignedTo &&
        fields.pri.default === story.pri &&
        fields.estimate.default === story.estimate
          ? {
              assignedTo: fields.assignedTo.default,
              pri: fields.pri.default,
              estimate: fields.estimate.default,
            }
          : null,
    }),
  );
export type StoryReviewForm = z.output<typeof storyReviewFormDto>;

export function assertNativeStoryWorkflowTarget(
  form: Pick<
    StorySubmissionForm,
    "id" | "product" | "module" | "version" | "deleted" | "hasTwins"
  >,
  target: { id: number; product: number; module: number; version: number },
): void {
  if (
    form.id !== target.id ||
    form.product !== target.product ||
    form.module !== target.module ||
    form.version !== target.version ||
    form.deleted
  )
    throw new BztError("PLAN_STALE", "禅道审核表单的需求、模块或版本已变化。", {
      phase: "pre_send",
    });
  if (form.hasTwins)
    throw new BztError(
      "CAPABILITY_DISABLED",
      "原生审核会同步孪生需求，请在禅道核对影响后处理。",
      { phase: "pre_send" },
    );
}

export function assertStoryReviewForm(form: StoryReviewForm, reviewer: string) {
  const details = { phase: "pre_send" };
  if (form.status !== "reviewing")
    throw new BztError("RULE_VIOLATION", "只有原生待审需求可以审核。", details);
  if (form.singlePendingReviewer !== reviewer)
    throw new BztError(
      "PERMISSION_DENIED",
      "只有禅道记录的唯一待审人可以审核。",
      details,
    );
  if (form.dateRequired)
    throw new BztError(
      "CAPABILITY_DISABLED",
      "禅道要求实际审核日期，请在禅道录入。",
      details,
    );
  const fields = form.retained;
  if (form.hasParent || form.isParent)
    throw new BztError(
      "CAPABILITY_DISABLED",
      "原生审核可能更新父子需求，请在禅道核对影响后处理。",
      details,
    );
  if (fields === null || fields.estimate === null || !form.results.length)
    throw new BztError(
      "RULE_VIOLATION",
      "缺少可保留的原生指派、优先级、估算或合法审核结论。",
      details,
    );
  return { ...fields, estimate: fields.estimate };
}
