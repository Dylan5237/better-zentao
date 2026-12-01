import { z } from "zod";
import { civilDate } from "../../core/calendar.ts";
import {
  taskEffortFields,
  taskLocalTime,
  taskRemainingHours,
} from "../../core/dto/task-write.ts";

const id = z.int().positive();
const text = z.string().trim().min(1);
const account = z.string().regex(/^[^\s,，、;；]+$/u);
const comment = text.refine((value) => !/\[bzt:/iu.test(value));
const stage = z.enum([
  "design",
  "review",
  "handoff",
  "dev",
  "interface",
  "test",
  "acceptance",
  "delivery",
]);
const target = { taskId: id };
const subtask = z
  .object({
    name: text,
    assignedTo: account,
    estStarted: civilDate,
    deadline: civilDate,
    estimate: z.number().nonnegative().optional(),
  })
  .strict();

export const taskLifecycleContracts = {
  get_task_detail: z.object(target).strict(),
  task_edit: z
    .object({
      ...target,
      name: text.optional(),
      estStarted: civilDate.optional(),
      deadline: civilDate.optional(),
      estimate: z.number().nonnegative().optional(),
      pri: z.int().min(1).max(4).optional(),
      module: id.optional(),
      execution: id.optional(),
    })
    .strict()
    .refine((input) =>
      Object.entries(input).some(
        ([key, value]) => key !== "taskId" && value !== undefined,
      ),
    ),
  task_assign: z.object({ ...target, assignedTo: account }).strict(),
  task_transition: z.discriminatedUnion("action", [
    z.strictObject({
      ...target,
      action: z.literal("start"),
      realStarted: taskLocalTime.optional(),
      left: taskRemainingHours.optional(),
    }),
    z.strictObject({
      ...target,
      action: z.literal("restart"),
      left: taskRemainingHours.optional(),
    }),
    z.strictObject({
      ...target,
      action: z.literal("activate"),
      activateTo: z.enum(["wait", "doing"]).optional(),
      left: taskRemainingHours.optional(),
    }),
    z.strictObject({
      ...target,
      action: z.enum(["pause", "cancel", "close", "finish"]),
    }),
  ]),
  task_record_effort: taskEffortFields.extend({
    ...target,
    work: comment.max(2000),
  }),
  task_comment: z.object({ ...target, comment }).strict(),
  task_create: z
    .object({
      storyId: id,
      execution: id,
      stage,
      name: text,
      assignedTo: account,
      estStarted: civilDate.optional(),
      deadline: civilDate.optional(),
      estimate: z.number().nonnegative().optional(),
    })
    .strict()
    .refine(
      ({ estStarted, deadline }) =>
        estStarted === undefined ||
        deadline === undefined ||
        estStarted <= deadline,
    ),
  task_create_subtasks: z
    .object({ parentId: id, subtasks: z.array(subtask).min(1).max(50) })
    .strict(),
};

export type TaskTransitionInput = z.infer<
  typeof taskLifecycleContracts.task_transition
>;
