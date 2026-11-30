import { createHash } from "node:crypto";
import type { OperationStep } from "../contracts/operation.ts";
import type { Action } from "../core/dto/action.ts";
import type {
  RequirementDetail,
  StoryDetail,
  StoryDetailV2,
} from "../core/dto/story.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import type { OperationTargetSnapshot } from "./ports/operation-gateway.ts";

const digest = (fields: unknown[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

const visibleStageTag = /\[bzt:stage=([a-z]+)\]/u;

function stageOfDescription(desc: string | null | undefined) {
  return visibleStageTag.exec(desc ?? "")?.[1];
}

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

export function storyChangeInvariants(
  story: Parameters<typeof storyRevision>[0],
): string {
  return digest([
    story.id,
    story.product,
    story.module,
    story.category,
    story.pri,
    story.stage,
    story.assignedTo,
    story.openedBy,
    story.feedbackBy,
    story.keywords,
    story.parentIds,
    story.plan ?? [],
    story.executions.map(({ id }) => id).sort((a, b) => a - b),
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
  action: "commented" | "reviewed" | "changed",
): boolean {
  const { fields } = request.step;
  const baseline = fields.priorActionId?.value;
  const comment = fields.comment?.value;
  if (
    typeof baseline !== "number" ||
    (typeof comment !== "string" && action !== "changed")
  )
    return false;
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
        (typeof comment === "string"
          ? entry.comment?.trim() === comment ||
            entry.comment?.trim() === `<p>${comment}</p>`
          : !entry.comment?.trim()) &&
        (action !== "reviewed" || entry.reviewResult === fields.result?.value),
    ).length === 1
  );
}

export function matchesStoryReviewSubmission(
  detail: StoryDetailV2,
  {
    step,
    actionId,
    attemptedAt,
  }: {
    step: OperationStep;
    actionId?: number;
    attemptedAt?: number;
  },
  account: string,
): boolean {
  const prior = step.fields.priorActionId?.value;
  if (
    step.fields.expectedStatus?.value !== "reviewing" ||
    detail.story.status !== "reviewing" ||
    typeof prior !== "number"
  )
    return false;
  const since =
    attemptedAt === undefined
      ? undefined
      : Math.floor(attemptedAt / 1000) * 1000 - 60_000;
  return (
    detail.actions.filter(
      (entry) =>
        entry.id > prior &&
        entry.actor === account &&
        entry.action.toLowerCase() === "submitreview" &&
        entry.reviewResult === undefined &&
        (actionId === undefined
          ? since !== undefined && entry.date !== null && entry.date >= since
          : entry.id === actionId) &&
        entry.history?.some(
          ({ field, old, new: next }) =>
            field === "status" && old === "draft" && next === "reviewing",
        ),
    ).length === 1
  );
}

type RelationDetail = StoryDetailV2 | RequirementDetail;

function relationKeys({ story, relations }: RelationDetail) {
  if (story.linkStories === undefined || story.linkRequirements === undefined)
    return undefined;
  const keys = new Set([
    ...story.linkStories.map((id) => `story:${id}`),
    ...story.linkRequirements.map((id) => `requirement:${id}`),
  ]);
  for (const { id, type } of relations)
    if (type !== undefined) keys.add(`${type}:${id}`);
  // Untyped view references can duplicate typed link fields. Keep unknown edges
  // so a malformed or incomplete read cannot silently confirm removal.
  for (const { id, type } of relations)
    if (
      type === undefined &&
      !keys.has(`story:${id}`) &&
      !keys.has(`requirement:${id}`) &&
      !keys.has(`epic:${id}`)
    )
      keys.add(`unknown:${id}`);
  return [...keys].sort();
}

export function storyUnlinkEvidence(
  source: RelationDetail,
  target: RelationDetail,
) {
  const from = relationKeys(source);
  const to = relationKeys(target);
  if (from === undefined || to === undefined) return undefined;
  const edge = `story:${target.story.id}`;
  const reverse = `${source.story.type}:${source.story.id}`;
  const identity = [
    source.story.type,
    source.story.id,
    target.story.id,
    source.story.product,
  ];
  return {
    linked: from.includes(edge) && to.includes(reverse),
    before: digest([...identity, from, to]),
    after: digest([
      ...identity,
      from.filter((key) => key !== edge),
      to.filter((key) => key !== reverse),
    ]),
  };
}

export function assertStoryUnlinkUnchanged(
  source: RelationDetail,
  target: RelationDetail,
  { fields }: OperationStep,
): void {
  const evidence = storyUnlinkEvidence(source, target);
  if (
    !evidence?.linked ||
    evidence.before !== fields.priorRelations?.value ||
    evidence.after !== fields.expectedRelations?.value
  )
    throw new BztError("RULE_VIOLATION", "需求关联已变化，请重新预检。", {
      phase: "pre_send",
    });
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
        story.version === prior + 1 &&
        story.status === fields.expectedStatus?.value &&
        typeof fields.priorEditedAt?.value === "number" &&
        story.lastEditedDate != null &&
        story.lastEditedDate >= fields.priorEditedAt.value &&
        storyChangeInvariants(story) === fields.priorInvariant?.value &&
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
    case "task.create": {
      const stage =
        typeof fields.desc?.value === "string"
          ? stageOfDescription(fields.desc.value)
          : undefined;
      const estimate = fields.estimate?.value;
      return (
        stage !== undefined &&
        task.parent === null &&
        task.mode !== "multi" &&
        task.mode !== "linear" &&
        task.name === fields.name?.value &&
        task.execution === fields.execution?.value &&
        task.story === fields.story?.value &&
        task.module === fields.module?.value &&
        task.type === fields.type?.value &&
        task.assignedTo === fields.assignedTo?.value &&
        task.pri === fields.pri?.value &&
        task.estStarted === fields.estStarted?.value &&
        task.deadline === fields.deadline?.value &&
        (estimate === undefined || task.estimate === estimate) &&
        task.openedBy === account &&
        stageOfDescription(task.desc) === stage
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
