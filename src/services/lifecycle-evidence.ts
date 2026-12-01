import { createHash } from "node:crypto";
import type { OperationStep } from "../contracts/operation.ts";
import type { Action } from "../core/dto/action.ts";
import type {
  RequirementDetail,
  StoryDetail,
  StoryDetailV2,
} from "../core/dto/story.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import type { TaskEffort } from "../core/dto/task-write.ts";
import { BztError } from "../core/errors.ts";
import {
  taskHasEditSensitiveFacts,
  taskLifecycleOwner,
} from "../domain/task-lifecycle.ts";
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
  preserveStage = true,
): string {
  return digest([
    story.id,
    story.product,
    story.module,
    story.category,
    story.pri,
    preserveStage ? story.stage : null,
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
      task.project,
      task.name,
      task.execution,
      task.story,
      task.parent,
      task.fromBug,
      task.isParent,
      task.module,
      task.mode,
      task.type,
      task.status,
      task.assignedTo,
      taskLifecycleOwner(task),
      taskEditFactsRevision(task),
      task.pri,
      task.estStarted,
      task.deadline,
      task.estimate,
      task.consumed,
      task.left,
      task.team.map(({ account }) => account).sort(),
      task.children.map(({ id }) => id).sort((a, b) => a - b),
    ]),
  };
}

export function taskStartReadbackBasis(task: Omit<Task, symbol>): string {
  return digest([
    task.id,
    task.product ?? null,
    task.project ?? null,
    task.execution,
    task.story,
    task.parent,
    task.module ?? null,
    task.fromBug ?? null,
    task.isParent,
  ]);
}

export function taskCloseReadbackBasis(task: Omit<Task, symbol>): string {
  const reason =
    task.status === "closed"
      ? task.closedReason
      : task.status === "done"
        ? "done"
        : "cancel";
  // The approved R14 cancellation clears finishedBy before closing a B-class task.
  const cancelsFirst = !["closed", "done", "cancel"].includes(task.status);
  return digest([
    taskStartReadbackBasis(task),
    reason,
    cancelsFirst ? null : (task.finishedBy ?? null),
    task.finishedDate ?? null,
    task.realStarted ?? null,
    task.consumed,
  ]);
}

function matchesTaskCloseReadbackBasis(task: TaskDetail, step: OperationStep) {
  if (task.product != null && task.product !== step.product) return false;
  // 网关已通过关联需求或项目核实产品。兼容来自列表或详情的已存预览，
  // 只允许产品字段为该产品或缺省，其他归属和关单事实须逐项相同。
  return (
    taskCloseReadbackBasis({ ...task, product: step.product }) ===
      step.readbackBasis ||
    taskCloseReadbackBasis({ ...task, product: null }) === step.readbackBasis
  );
}

export function assertTaskCloseReadbackBasis(
  task: TaskDetail,
  step: OperationStep,
): void {
  if (!matchesTaskCloseReadbackBasis(task, step))
    throw new BztError(
      "RULE_VIOLATION",
      "任务归属或关单事实已变化，请重新预检。",
      {
        phase: "pre_send",
      },
    );
}

export function taskEditFactsRevision(task: TaskDetail): string {
  return digest([
    task.status,
    task.openedBy ?? null,
    task.assignedTo ?? null,
    task.openedDate ?? null,
    task.assignedDate ?? null,
    task.consumed,
    task.realStarted ?? null,
    task.finishedBy ?? null,
    task.finishedDate ?? null,
    task.canceledBy ?? null,
    task.canceledDate ?? null,
    task.closedBy ?? null,
    task.closedDate ?? null,
    task.closedReason || null,
  ]);
}

export function taskEffortRevision(entries: readonly TaskEffort[]): string {
  return digest(
    [...entries]
      .sort((a, b) => a.id - b.id)
      .map(({ id, account, date, consumed, left, work }) => [
        id,
        account,
        date,
        consumed,
        left,
        work,
      ]),
  );
}

export function assertTaskWriteBasis(
  task: TaskDetail,
  step: OperationStep,
): void {
  const prior = step.fields.priorTaskRevision?.value;
  if (
    prior !== undefined &&
    taskLifecycleSnapshot(task, step.product).revision !== prior
  )
    throw new BztError(
      "PERMISSION_DENIED",
      "任务状态或事实已变化，请重新预检。",
    );
}

export function assertTaskEffortWriteBasis(
  entries: readonly TaskEffort[],
  step: OperationStep,
): void {
  if (taskEffortRevision(entries) !== step.fields.priorEffortRevision?.value)
    throw new BztError("PERMISSION_DENIED", "工时明细已变化，请重新预检。");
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

export function storyReviewReadbackBasis(
  story: Parameters<typeof storyRevision>[0],
  action: "story.submitReview" | "story.review",
): string {
  return digest([
    // Approval can recalculate the native stage.
    storyChangeInvariants(story, action === "story.submitReview"),
    story.title,
    story.spec,
    story.verify,
    story.version,
    story.estimate,
    story.isParent,
    story.fromStory,
    story.linkStories,
    story.linkRequirements,
  ]);
}

export function assertStoryReviewReadbackBasis(
  story: Parameters<typeof storyRevision>[0],
  step: OperationStep,
  action: "story.submitReview" | "story.review",
): void {
  if (storyReviewReadbackBasis(story, action) !== step.readbackBasis)
    throw new BztError("PLAN_STALE", "需求归属或审核保留的字段已变化。", {
      phase: "pre_send",
    });
}

export function matchesStoryReviewConclusion(
  detail: StoryDetailV2,
  request: Parameters<typeof matchingNewAction>[1],
  account: string,
): boolean {
  const { fields } = request.step;
  const { story, actions } = detail;
  return (
    story.status === fields.expectedStatus?.value &&
    story.version === fields.priorVersion?.value &&
    story.assignedTo === fields.assignedTo?.value &&
    story.pri === fields.pri?.value &&
    story.estimate === fields.estimate?.value &&
    storyReviewReadbackBasis(story, "story.review") ===
      request.step.readbackBasis &&
    matchingNewAction(actions, request, account, "reviewed")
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
    detail.reviewers.length !== 1 ||
    detail.reviewers[0] !== step.fields.reviewer?.value ||
    storyReviewReadbackBasis(detail.story, "story.submitReview") !==
      step.readbackBasis ||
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
  efforts?: readonly TaskEffort[],
): boolean {
  const {
    step: { action, fields, readbackBasis },
  } = request;
  const sameFacts = () =>
    (task.realStarted ?? null) === fields.expectedRealStartedAt?.value &&
    task.consumed === fields.expectedConsumed?.value;
  switch (action) {
    case "task.edit":
      return (
        !taskHasEditSensitiveFacts(task) &&
        (fields.expectedEditFacts === undefined ||
          taskEditFactsRevision(task) === fields.expectedEditFacts.value) &&
        (fields.expectedEditLeft === undefined ||
          task.left === fields.expectedEditLeft.value) &&
        matchesFields(task, fields, [
          "name",
          "estStarted",
          "deadline",
          "estimate",
          "pri",
          "module",
          "execution",
        ])
      );
    case "task.assign":
      return task.assignedTo === fields.assignedTo?.value;
    case "task.start":
    case "task.restart":
    case "task.activate":
      return (
        (action === "task.activate" ||
          taskStartReadbackBasis(task) === readbackBasis) &&
        task.status === fields.expectedStatus?.value &&
        task.assignedTo === fields.assignedTo?.value &&
        task.left === fields.left?.value &&
        sameFacts()
      );
    case "task.pause":
    case "task.cancel":
      return task.status === fields.expectedStatus?.value && sameFacts();
    case "task.close":
      return (
        task.status === "closed" &&
        task.closedBy === account &&
        matchesTaskCloseReadbackBasis(task, request.step)
      );
    case "task.comment":
      return matchingNewAction(task.actions, request, account, "commented");
    case "task.recordEffort": {
      const prior = fields.priorEffortId?.value;
      if (typeof prior !== "number" || !efforts) return false;
      const added = efforts.filter(({ id }) => id > prior);
      const row = added[0];
      return (
        added.length === 1 &&
        taskEffortRevision(efforts.filter(({ id }) => id <= prior)) ===
          fields.priorEffortRevision?.value &&
        row?.account === account &&
        row.date === fields.date?.value &&
        row.consumed === fields.consumed?.value &&
        row.left === fields.left?.value &&
        row.work?.trim() === fields.work?.value &&
        task.status === "doing" &&
        task.assignedTo === account &&
        task.left === fields.left?.value &&
        sameFacts()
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
