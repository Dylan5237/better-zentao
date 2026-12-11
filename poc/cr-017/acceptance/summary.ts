/**
 * Allowlisted comparison summaries. Only identifiers, statuses, stage names,
 * counts and gaps leave the runner; titles, specs, comments and raw rows never do.
 */
import type { GetMyWorkOutput } from "../../../src/contracts/tools/get_my_work.ts";
import type { GetPlanProgressOutput } from "../../../src/contracts/tools/get_plan_progress.ts";

export interface ItemRef {
  readonly kind: "task" | "story";
  readonly id: number;
  readonly status: string;
  readonly timeState?: string;
  readonly execution?: number;
  readonly story?: number | null;
  readonly progress?: string;
  readonly stage?: string;
  readonly riskCodes?: readonly string[];
  readonly waitingFor?: string | null;
}

export interface GapRef {
  readonly source: string;
  readonly reason: string;
}

export interface MyWorkSummary {
  readonly groups: Readonly<Record<string, readonly ItemRef[]>>;
  readonly counts: Readonly<Record<string, number>>;
  readonly parentRisks: readonly {
    readonly id: number;
    readonly status: string;
    readonly timeState: string;
    readonly reason: string;
    readonly allChildrenFinished: boolean | null;
  }[];
  readonly completeness: "complete" | "partial";
  readonly gaps: readonly GapRef[];
  readonly inferenceFields: readonly string[];
}

export interface RateRef {
  readonly numerator: number;
  readonly denominator: number;
  readonly rate: number | null;
}

export interface PlanSummary {
  readonly total: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly storyDeliveryRate: RateRef;
  readonly taskCompletionRate: RateRef;
  readonly groups: readonly {
    readonly key: string | number | null;
    readonly total: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly storyDeliveryRate: RateRef;
    readonly taskCompletionRate: RateRef;
  }[];
  readonly planIds: readonly number[];
  readonly completeness: "complete" | "partial";
  readonly gaps: readonly GapRef[];
  readonly inferenceFields: readonly string[];
}

function byId(left: ItemRef, right: ItemRef) {
  return left.id - right.id;
}

function taskRef(item: {
  id: number;
  status: string;
  timeState: string;
  execution: { id: number } | number;
  story?: { id: number } | undefined;
  stage?: string;
  riskCodes?: readonly string[];
}): ItemRef {
  return {
    kind: "task",
    id: item.id,
    status: item.status,
    timeState: item.timeState,
    execution:
      typeof item.execution === "number" ? item.execution : item.execution.id,
    story: item.story?.id ?? null,
    ...(item.stage ? { stage: item.stage } : {}),
    ...(item.riskCodes?.length ? { riskCodes: item.riskCodes } : {}),
  };
}

function storyRef(item: {
  id: number;
  status: string;
  progress: { value: string };
  riskCodes?: readonly string[];
}): ItemRef {
  return {
    kind: "story",
    id: item.id,
    status: item.status,
    progress: item.progress.value,
    ...(item.riskCodes?.length ? { riskCodes: item.riskCodes } : {}),
  };
}

function waitingStoryRef(item: {
  id: number;
  status: string;
  progress: { value: string };
  riskCodes?: readonly string[];
  waitingFor?: { account: string } | undefined;
}): ItemRef {
  return {
    ...storyRef(item),
    waitingFor: item.waitingFor?.account ?? null,
  };
}

export function summarizeMyWork(output: GetMyWorkOutput): MyWorkSummary {
  const data = output.data;
  const groups: Record<string, ItemRef[]> = {
    new: data.new
      .map((item) =>
        "timeState" in item ? taskRef(item) : storyRef(item),
      )
      .sort(byId),
    "action.overdue": data.action.overdue.map(taskRef).sort(byId),
    "action.dueToday": data.action.dueToday.map(taskRef).sort(byId),
    "action.dueSoon": data.action.dueSoon.map(taskRef).sort(byId),
    "action.unscheduled": data.action.unscheduled.map(taskRef).sort(byId),
    "action.toReceive": data.action.toReceive.map(storyRef).sort(byId),
    "action.toReview": data.action.toReview.map(storyRef).sort(byId),
    waiting_ready: data.waiting_ready.map(waitingStoryRef).sort(byId),
    maintained: data.maintained.map(storyRef).sort(byId),
    raised: data.raised.map(storyRef).sort(byId),
    "can_start.tests": data.can_start.tests.map(taskRef).sort(byId),
    "can_start.upcomingTests": data.can_start.upcomingTests
      .map(taskRef)
      .sort(byId),
    "can_start.acceptDeliver": data.can_start.acceptDeliver
      .map(taskRef)
      .sort(byId),
  };
  const counts = Object.fromEntries(
    Object.entries(groups).map(([key, rows]) => [key, rows.length]),
  );
  return {
    groups,
    counts,
    parentRisks: data.parentRisks
      .map((risk) => ({
        id: risk.task.id,
        status: risk.task.status,
        timeState: risk.task.timeState,
        reason: risk.reason,
        allChildrenFinished: risk.allChildrenFinished,
      }))
      .sort((left, right) => left.id - right.id),
    completeness: output.completeness,
    gaps: [...output.gaps]
      .map(({ source, reason }) => ({ source, reason }))
      .sort(
        (left, right) =>
          left.source.localeCompare(right.source) ||
          left.reason.localeCompare(right.reason),
      ),
    inferenceFields: [...new Set(output.inferences.map((item) => item.field))].sort(),
  };
}

export function summarizePlan(
  output: GetPlanProgressOutput,
): PlanSummary {
  if (output.data.view !== "plan")
    throw new Error("Only plan-view summaries are supported");
  const data = output.data;
  return {
    total: data.total,
    counts: { ...data.counts },
    storyDeliveryRate: data.storyDeliveryRate,
    taskCompletionRate: data.taskCompletionRate,
    groups: data.groups.map((group) => ({
      key: group.key,
      total: group.total,
      counts: { ...group.counts },
      storyDeliveryRate: group.storyDeliveryRate,
      taskCompletionRate: group.taskCompletionRate,
    })),
    planIds: [...data.planIds],
    completeness: output.completeness,
    gaps: [...output.gaps]
      .map(({ source, reason }) => ({ source, reason }))
      .sort(
        (left, right) =>
          left.source.localeCompare(right.source) ||
          left.reason.localeCompare(right.reason),
      ),
    inferenceFields: [...new Set(output.inferences.map((item) => item.field))].sort(),
  };
}

export interface SummaryDiff {
  readonly path: string;
  readonly baseline: unknown;
  readonly candidate: unknown;
}

/**
 * Structural diff capped for report size. Arrays are compared by canonical
 * JSON; reports give the first differing entries rather than dumping rows.
 */
export function diffSummaries(
  baseline: unknown,
  candidate: unknown,
  limit = 20,
): SummaryDiff[] {
  const diffs: SummaryDiff[] = [];
  const visit = (left: unknown, right: unknown, path: string) => {
    if (diffs.length >= limit) return;
    if (Object.is(left, right)) return;
    if (
      typeof left !== "object" ||
      left === null ||
      typeof right !== "object" ||
      right === null
    ) {
      diffs.push({ path, baseline: left, candidate: right });
      return;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
      const leftJson = JSON.stringify(left);
      const rightJson = JSON.stringify(right);
      if (leftJson !== rightJson) {
        diffs.push({
          path,
          baseline: leftJson.length > 400 ? `${leftJson.slice(0, 400)}…` : leftJson,
          candidate:
            rightJson.length > 400 ? `${rightJson.slice(0, 400)}…` : rightJson,
        });
      }
      return;
    }
    const keys = new Set([
      ...Object.keys(left as Record<string, unknown>),
      ...Object.keys(right as Record<string, unknown>),
    ]);
    for (const key of [...keys].sort()) {
      visit(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
        path === "" ? key : `${path}.${key}`,
      );
      if (diffs.length >= limit) return;
    }
  };
  visit(baseline, candidate, "");
  return diffs;
}

export function sortedIds(items: readonly { id: number }[]) {
  return items.map(({ id }) => id);
}
