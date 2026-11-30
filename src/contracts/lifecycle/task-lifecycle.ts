import { z } from "zod";
import { civilDate } from "../../core/calendar.ts";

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
  task_transition: z
    .object({
      ...target,
      action: z.enum([
        "start",
        "pause",
        "restart",
        "cancel",
        "activate",
        "close",
        "finish",
      ]),
      activateTo: z.enum(["wait", "doing"]).optional(),
    })
    .strict()
    .refine(
      ({ action, activateTo }) =>
        activateTo === undefined || action === "activate",
    ),
  task_record_effort: z
    .object({
      ...target,
      date: civilDate,
      consumed: z.number().positive(),
      left: z.number().nonnegative(),
      work: comment.optional(),
    })
    .strict(),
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
