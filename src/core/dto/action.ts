import { z } from "zod";
import { civilDate } from "../calendar.ts";
import { brandDto, dateTimeSchema, zAccount, zId } from "./common.ts";

const actionBrand: unique symbol = Symbol("Action");
const historyDate = z
  .union([civilDate, z.literal(""), z.literal("0000-00-00")])
  .nullish()
  .transform((value) => (value === "0000-00-00" ? "" : (value ?? "")));

export const deadlineHistoryEntryDto = z.object({
  field: z.literal("deadline"),
  old: historyDate,
  new: historyDate,
});

const deadlineHistoryDto = z
  .array(z.unknown())
  .optional()
  .transform((items): readonly Readonly<{ old: string; new: string }>[] =>
    (items ?? []).flatMap((item) => {
      const parsed = deadlineHistoryEntryDto.safeParse(item);
      return parsed.success
        ? [{ old: parsed.data.old, new: parsed.data.new }]
        : [];
    }),
  );

function actionMetadataFor(timezone?: string) {
  return z.object({
    id: zId,
    actor: zAccount,
    action: z.string(),
    date: dateTimeSchema(timezone),
    comment: z.string().nullish(),
  });
}

export function storyActionDtoFor(timezone?: string) {
  return actionMetadataFor(timezone).transform((action) =>
    brandDto(action, actionBrand),
  );
}

export function actionDtoFor(timezone?: string) {
  return actionMetadataFor(timezone)
    .extend({ history: deadlineHistoryDto })
    .transform(({ history, ...action }) =>
      brandDto({ ...action, deadlineHistory: history }, actionBrand),
    );
}

export type Action = z.output<ReturnType<typeof actionDtoFor>>;
export function actionWithActor(action: Action, actor: string): Action {
  return brandDto({ ...action, actor }, actionBrand);
}
