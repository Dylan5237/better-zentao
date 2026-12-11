import { z } from "zod";
import {
  parsePlanIds,
  zBool,
  zCount,
  zDate,
  zId,
} from "../../../core/dto/common.ts";
import type {
  SqlPlanStoryCandidate,
  SqlStoryCandidate,
  SqlTaskCandidate,
} from "./types.ts";

const boundedText = z.string().min(1).max(64);

const parentValue = z
  .union([z.string(), z.number(), z.null()])
  .transform((value, context): number[] => {
    try {
      return parsePlanIds(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: "SQL 父级编号不合法。",
      });
      return z.NEVER;
    }
  });

const storyColumns = {
  id: zId,
  status: boundedText,
  type: boundedText,
  parent: parentValue,
  isParent: zBool,
  product: zId,
  branch: zCount,
};

export const planStoryRowSchema = z.object(storyColumns);

export const assignedStoryRowSchema = z.object({
  ...storyColumns,
  assignedTo: z.string(),
});

export const taskRowSchema = z.object({
  id: zId,
  status: boundedText,
  type: boundedText,
  story: zId,
  parent: parentValue,
  isParent: zBool,
  mode: boundedText,
  deadline: zDate,
  execution: zId,
  project: zId,
  product: zId,
  assignedTo: z.string(),
});

export function toPlanStoryCandidate(
  row: z.output<typeof planStoryRowSchema>,
): SqlPlanStoryCandidate {
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    parentIds: row.parent,
    isParent: row.isParent,
    product: row.product,
    branch: row.branch,
  };
}

export function toStoryCandidate(
  row: z.output<typeof assignedStoryRowSchema>,
): SqlStoryCandidate {
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    parentIds: row.parent,
    isParent: row.isParent,
    product: row.product,
    branch: row.branch,
  };
}

export function toTaskCandidate(
  row: z.output<typeof taskRowSchema>,
): SqlTaskCandidate {
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    story: row.story,
    parentIds: row.parent,
    isParent: row.isParent,
    mode: row.mode,
    deadline: row.deadline,
    execution: row.execution,
    project: row.project,
  };
}
