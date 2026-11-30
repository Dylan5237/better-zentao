import { z } from "zod";
import {
  brandDto,
  dateTimeSchema,
  zAccount,
  zCollection,
  zId,
} from "./common.ts";

const historicalFields = new Set([
  "title",
  "pri",
  "module",
  "category",
  "plan",
  "status",
  "stage",
  "spec",
  "verify",
  "version",
  "assignedTo",
  "name",
  "execution",
  "estStarted",
  "deadline",
  "estimate",
  "consumed",
  "left",
]);
const changeValue = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .catch(undefined);
const change = z.object({
  field: z.string(),
  old: changeValue,
  new: changeValue,
});
// ZenTao 22.6 records ordinary reviews with ucfirst(result).
const reviewResult = z
  .enum(["pass", "revert", "clarify", "reject", "Pass", "Clarify"])
  .transform((result) => {
    if (result === "Pass") return "pass";
    if (result === "Clarify") return "clarify";
    return result;
  })
  .optional()
  .catch(undefined);

const actionBrand: unique symbol = Symbol("Action");

export function actionDtoFor(timezone?: string) {
  return z
    .object({
      id: zId,
      actor: zAccount,
      action: z.string(),
      date: dateTimeSchema(timezone),
      comment: z.string().nullish(),
      extra: reviewResult,
      history: zCollection(change, true).optional(),
    })
    .transform(({ extra, history, ...action }) => {
      const changes = history?.filter(({ field }) =>
        historicalFields.has(field),
      );
      return brandDto(
        {
          ...action,
          ...(action.action.toLowerCase() === "reviewed" && extra !== undefined
            ? { reviewResult: extra }
            : {}),
          ...(changes?.length ? { history: changes } : {}),
        },
        actionBrand,
      );
    });
}

export type Action = z.output<ReturnType<typeof actionDtoFor>>;
