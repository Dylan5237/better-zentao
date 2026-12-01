import { z } from "zod";
import { civilDate } from "../calendar.ts";
import { zAccount, zBool, zCollection, zHours, zId } from "./common.ts";

// 22.6 rounds stored hours to two decimals before deciding whether work is done.
export const taskActionHours = z.number().nonnegative().multipleOf(0.01);
export const taskRemainingHours = taskActionHours.refine((hours) => hours > 0);
export const taskLocalTime = z
  .string()
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/u.test(value) &&
      civilDate.safeParse(value.slice(0, 10)).success,
  );
const singleAccount = z.string().regex(/^[^\s,，、;；]+$/u);

export const taskStartFields = z.strictObject({
  assignedTo: singleAccount,
  realStarted: taskLocalTime,
  consumed: taskActionHours,
  left: taskRemainingHours,
});

export const taskActivateFields = z.strictObject({
  assignedTo: singleAccount,
  status: z.enum(["wait", "doing"]),
  left: taskRemainingHours,
});

export const taskEffortFields = z.strictObject({
  date: civilDate,
  consumed: taskRemainingHours,
  left: taskRemainingHours,
  work: z.string().trim().min(1).max(2000),
});

export function taskEffortColumns(fields: z.infer<typeof taskEffortFields>) {
  const { date, consumed, left, work } = fields;
  return { date: [date], consumed: [consumed], left: [left], work: [work] };
}

const taskEffortRow = z.object({
  id: zId,
  objectID: zId,
  objectType: z.literal("task"),
  account: zAccount.pipe(z.string().min(1)),
  date: civilDate,
  consumed: zHours.pipe(z.number().nonnegative()),
  left: zHours.pipe(z.number().nonnegative()),
  work: z.string().nullable(),
  deleted: zBool.optional(),
});

export function taskEffortDetailDto(taskId: number) {
  return z
    .object({ effort: zCollection(taskEffortRow, true) })
    .refine(
      ({ effort }) =>
        effort.every(
          ({ objectID, deleted }) => objectID === taskId && !deleted,
        ) && new Set(effort.map(({ id }) => id)).size === effort.length,
    )
    .transform(({ effort }) =>
      effort.map(({ id, account, date, consumed, left, work }) => ({
        id,
        account,
        date,
        consumed,
        left,
        work,
      })),
    );
}

export type TaskEffort = z.output<
  ReturnType<typeof taskEffortDetailDto>
>[number];

// The v2 actions return an envelope, with the target ID supplied by the request.
const actionReceipt = z
  .object({
    status: z.literal("success").optional(),
    result: z.literal("success").optional(),
  })
  .refine(({ status, result }) => status !== undefined || result !== undefined)
  .transform(() => undefined);

export const storyLinkExecutionReceiptDto = actionReceipt;
export const taskCreateReceiptDto = z.object({ id: zId });
export const taskActionReceiptDto = actionReceipt;
export const taskCommentReceiptDto = z
  .object({ data: zId })
  .transform(({ data }) => ({ id: data }));
export const subtaskReceiptDto = z
  .object({ changes: z.object({ objectList: z.tuple([zId]) }) })
  .transform(({ changes }) => ({ id: changes.objectList[0] }));

export const taskExecutionTeamDto = z
  .object({
    id: zId,
    teamMembers: zCollection(zAccount.pipe(z.string().min(1)), true),
  })
  .transform(({ id, teamMembers }) => ({
    id,
    accounts: teamMembers,
  }));
