import { createHash } from "node:crypto";
import type { OperationStep } from "../contracts/operation.ts";
import type { Action } from "../core/dto/action.ts";
import type {
  RequirementDetail,
  StoryDetail,
  StoryDetailV2,
} from "../core/dto/story.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import type { OperationTargetSnapshot } from "./ports/operation-gateway.ts";

const digest = (fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export function storyRevision(
  story: StoryDetail | StoryDetailV2["story"] | RequirementDetail["story"],
): string {
  return digest([
    story.id,
    story.product,
    story.status,
    story.assignedTo,
    story.openedBy,
    story.feedbackBy,
    story.module,
    story.title,
    story.pri,
    story.category,
    story.keywords,
    story.verify,
    story.version,
    story.plan ?? [],
    story.spec,
    story.lastEditedDate,
  ]);
}

export function taskLifecycleSnapshot(
  task: TaskDetail,
  product: number,
): OperationTargetSnapshot {
  return {
    id: task.id,
    type: "task",
    product,
    status: task.status,
    assignedTo: task.assignedTo,
    executions: [task.execution],
    lastEditedDate: task.lastEditedDate,
    spec: task.desc,
    revision: digest([
      task.id,
      task.product,
      task.name,
      task.execution,
      task.story,
      task.parent,
      task.isParent,
      task.module,
      task.mode,
      task.type,
      task.pri,
      task.estStarted,
      task.deadline,
      task.estimate,
      task.consumed,
      task.left,
      task.children.map(({ id }) => id).sort((a, b) => a - b),
    ]),
  };
}

export function lifecycleHistory(actions: readonly Action[]) {
  return actions.map((action) => ({ ...action, untrusted: true as const }));
}

export function latestId(rows: readonly { id: number }[]): number {
  return rows.reduce((max, { id }) => Math.max(max, id), 0);
}

function matchesFields<T extends object>(
  target: T,
  fields: OperationStep["fields"],
  keys: readonly (keyof T & string)[],
): boolean {
  return keys.every(
    (key) => fields[key] === undefined || target[key] === fields[key].value,
  );
}

export function matchingNewAction(
  actions: readonly Action[],
  request: { step: OperationStep; actionId?: number; attemptedAt?: number },
  account: string,
  action: "commented" | "reviewed",
): boolean {
  const { fields } = request.step;
  const baseline = fields.priorActionId?.value;
  const comment = fields.comment?.value;
  if (typeof baseline !== "number" || typeof comment !== "string") return false;
  const since =
    request.attemptedAt === undefined
      ? undefined
      : Math.floor(request.attemptedAt / 1000) * 1000 - 60_000;
  return (
    actions.filter(
      (entry) =>
        entry.id > baseline &&
        entry.actor === account &&
        entry.action.toLowerCase() === action &&
        (request.actionId === undefined
          ? since !== undefined && entry.date !== null && entry.date >= since
          : entry.id === request.actionId) &&
        (entry.comment?.trim() === comment ||
          entry.comment?.trim() === `<p>${comment}</p>`) &&
        (action !== "reviewed" || entry.reviewResult === fields.result?.value),
    ).length === 1
  );
}

export function storyCandidateMatches(
  story: StoryDetail | StoryDetailV2["story"],
  step: OperationStep,
): boolean {
  const { fields } = step;
  switch (step.action) {
    case "story.edit.fields":
      return matchesFields(story, fields, [
        "title",
        "pri",
        "module",
        "category",
      ]);
    case "story.change": {
      const prior = fields.priorVersion?.value;
      return (
        typeof prior === "number" &&
        story.version != null &&
        story.version > prior &&
        story.status === "changing" &&
        matchesFields(story, fields, ["title", "spec", "verify"])
      );
    }
    case "story.reopen":
      return story.status === "active";
    default:
      return false;
  }
}

export function taskCandidateMatches(
  task: TaskDetail,
  request: { step: OperationStep; actionId?: number; attemptedAt?: number },
  account: string,
): boolean {
  const {
    step: { action, fields },
  } = request;
  switch (action) {
    case "task.edit":
      return matchesFields(task, fields, [
        "name",
        "estStarted",
        "deadline",
        "estimate",
        "pri",
        "module",
        "execution",
      ]);
    case "task.assign":
      return task.assignedTo === fields.assignedTo?.value;
    case "task.start":
    case "task.pause":
    case "task.restart":
    case "task.cancel":
    case "task.activate":
      return task.status === fields.expectedStatus?.value;
    case "task.comment":
      return matchingNewAction(task.actions, request, account, "commented");
    case "task.recordEffort": {
      const prior = fields.priorEffortId?.value;
      return (
        typeof prior === "number" &&
        task.efforts?.filter(
          (row) =>
            row.id > prior &&
            row.account === account &&
            row.date === fields.date?.value &&
            row.consumed === fields.consumed?.value &&
            row.left === fields.left?.value &&
            (fields.work === undefined ||
              row.work?.trim() === fields.work.value),
        ).length === 1
      );
    }
    case "task.create.subtask":
      return (
        task.parent === fields.parent?.value &&
        task.mode !== "multi" &&
        task.mode !== "linear" &&
        matchesFields(task, fields, [
          "name",
          "execution",
          "story",
          "module",
          "type",
          "assignedTo",
          "estStarted",
          "deadline",
          "estimate",
          "pri",
          "desc",
        ])
      );
    default:
      return false;
  }
}
