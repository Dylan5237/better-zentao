import { z } from "zod";
import { dateTimeSchema, zBool, zId } from "./common.ts";

const account = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s,，、;；\u0000-\u001f\u007f]+$/u);
const editedDate = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u);
const color = z.string().regex(/^(?:#[0-9a-f]{3,8})?$/iu);

export const storyChangeContentSchema = z.strictObject({
  title: z.string().refine((value) => value.trim() !== ""),
  spec: z.string().min(1),
  verify: z.string(),
  comment: z.string().optional(),
});

export const storyChangeBodySchema = storyChangeContentSchema.extend({
  status: z.literal("changing"),
  reviewer: z.array(account).min(1),
  color,
  lastEditedDate: editedDate,
});

export const storyChangeBasisSchema = z.strictObject({
  version: z.int().positive(),
  editedAt: z.int().positive(),
});

export function storyChangeFormDto(timezone: string) {
  return z
    .object({
      story: z.object({
        id: zId,
        product: zId,
        module: zId,
        type: z.literal("story"),
        status: z.string(),
        version: zId,
        lastEditedDate: editedDate,
        twins: z.literal(["", "0", 0, null]),
        frozen: zBool.optional(),
        deleted: zBool.optional(),
        title: z.string(),
        spec: z.string().nullish(),
        verify: z.string().nullish(),
        color,
      }),
      forceReview: zBool,
      needReview: zBool,
      fields: z.object({
        reviewer: z.object({
          default: z.array(account),
          options: z.union([z.record(account, z.string()), z.tuple([])]),
        }),
        color: z.object({ default: color }),
        comment: z.object({ required: zBool }),
      }),
    })
    .transform(({ story, fields, forceReview, needReview }, context) => {
      const editedAt = dateTimeSchema(timezone).safeParse(
        story.lastEditedDate,
      ).data;
      if (editedAt == null || story.color !== fields.color.default) {
        context.addIssue({
          code: "custom",
          message: "无法确认原生变更表单的更新时间或标题颜色。",
        });
        return z.NEVER;
      }
      const reviewer = [...new Set(fields.reviewer.default)];
      return {
        ...story,
        editedAt,
        forceReview,
        needReview,
        reviewer,
        reviewerAvailable: reviewer.every((name) =>
          Object.hasOwn(fields.reviewer.options, name),
        ),
        commentRequired: fields.comment.required,
      };
    });
}

export type StoryChangeForm = z.output<ReturnType<typeof storyChangeFormDto>>;
export type StoryChangeContent = z.output<typeof storyChangeContentSchema>;
export type StoryChangeBody = z.output<typeof storyChangeBodySchema>;
export type StoryChangeBasis = z.output<typeof storyChangeBasisSchema>;
