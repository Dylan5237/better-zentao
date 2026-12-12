import { z } from "zod";
import { actionDtoFor, actionWithActor } from "./action.ts";
import {
  brandDto,
  dateTimeSchema,
  zAccount,
  zBool,
  zCollection,
  zCount,
  zDate,
  zHours,
  zId,
  zNullableId,
} from "./common.ts";

const taskBrand: unique symbol = Symbol("Task");
const taskDetailBrand: unique symbol = Symbol("TaskDetail");
const taskAccountsBrand: unique symbol = Symbol("TaskActionAccounts");
export const taskActionAccountsDto = z
  .object({
    task: z.object({
      id: zId,
      execution: zId,
      project: zNullableId.optional(),
      product: zNullableId.optional(),
      story: zNullableId,
      deleted: zBool,
    }),
    actions: zCollection(
      z.object({ id: zId, action: z.string(), actor: zAccount }),
      true,
    ),
  })
  .transform(({ task, actions }) =>
    brandDto({ ...task, actions }, taskAccountsBrand),
  );
const taskTeamMemberBrand: unique symbol = Symbol("TaskTeamMember");

const taskStatus = z.enum([
  "wait",
  "doing",
  "pause",
  "changed",
  "done",
  "closed",
  "cancel",
  "",
]);
const emptyMode = z.union([z.literal(""), z.null()]).transform(() => null);
const taskMode = z.union([z.enum(["single", "linear", "multi"]), emptyMode]);

function taskFieldsFor(timezone: string) {
  const datetime = dateTimeSchema(timezone);
  return z.object({
    id: zId,
    project: zNullableId.optional(),
    execution: zId,
    product: zNullableId.optional(),
    module: zNullableId.optional(),
    story: zNullableId,
    storyTitle: z.string().optional(),
    parent: zNullableId,
    isParent: zBool,
    name: z.string().min(1),
    type: z.string().min(1),
    mode: taskMode,
    status: taskStatus,
    pri: zNullableId.optional(),
    desc: z.string().nullable().optional(),
    assignedTo: zAccount.optional(),
    openedBy: zAccount.optional(),
    finishedBy: zAccount.optional(),
    closedReason: z.string().nullable().optional(),
    estStarted: zDate,
    deadline: zDate,
    estimate: zHours,
    consumed: zHours,
    left: zHours,
    openedDate: datetime.optional(),
    assignedDate: datetime.optional(),
    realStarted: datetime.optional(),
    finishedDate: datetime.optional(),
    closedDate: datetime.optional(),
    lastEditedDate: datetime.optional(),
    deleted: zBool.optional(),
  });
}

export function taskDtoFor(timezone: string) {
  return taskFieldsFor(timezone).transform((task) => brandDto(task, taskBrand));
}

// 22.6 仅在 my/work 任务列表把工时显示为小时字符串。
const workHours = z.preprocess(
  (value) =>
    typeof value === "string" && /^\d+(?:\.\d+)?h$/u.test(value)
      ? value.slice(0, -1)
      : value,
  zHours,
);

export function myTaskDtoFor(timezone: string) {
  return taskFieldsFor(timezone)
    .extend({ estimate: workHours, consumed: workHours, left: workHours })
    .transform((task) => brandDto(task, taskBrand));
}

export type Task = z.output<ReturnType<typeof taskDtoFor>>;

// docs/06 §4 Q6 目录按账号解析姓名，team.realname 是团队记录 ID。
const taskTeamMemberDto = z
  .object({
    account: zAccount.pipe(z.string().min(1)),
    estimate: zHours.optional(),
    consumed: zHours.optional(),
    left: zHours.optional(),
    status: z.union([emptyMode, taskStatus]).optional(),
    order: zCount.optional(),
  })
  .transform((member) => brandDto(member, taskTeamMemberBrand));

export function taskDetailDtoFor(timezone: string) {
  return taskFieldsFor(timezone)
    .extend({
      // 22.6 已关闭任务用 false 表示没有多人团队（docs/06 Q6）。
      team: z
        .union([
          zCollection(taskTeamMemberDto),
          z.literal(false).transform(() => []),
        ])
        .default([]),
      children: zCollection(taskDtoFor(timezone)).default([]),
      actions: zCollection(actionDtoFor(timezone)).optional(),
    })
    .transform(({ actions, ...task }) =>
      brandDto(
        {
          ...task,
          actions: actions ?? [],
          actionsPresent: actions !== undefined,
        },
        taskDetailBrand,
      ),
    );
}

export type TaskDetail = z.output<ReturnType<typeof taskDetailDtoFor>>;

export function taskDetailWithActors(
  task: TaskDetail,
  actors: ReadonlyMap<number, string>,
): TaskDetail {
  return brandDto(
    {
      ...task,
      actions: task.actions.map((action) => {
        const actor = actors.get(action.id);
        return actor ? actionWithActor(action, actor) : action;
      }),
    },
    taskDetailBrand,
  );
}

export function taskDetailWithProduct(
  task: TaskDetail,
  product: number,
): TaskDetail {
  // The DTO brand is non-enumerable and must be restored on the copy.
  return brandDto({ ...task, product }, taskDetailBrand);
}
