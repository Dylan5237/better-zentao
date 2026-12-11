/** Synthetic, offline CR-017 dataset. No production fixture is read or copied. */
import { readFileSync } from "node:fs";
import { z } from "zod";

const nullableId = z.union([z.number(), z.string(), z.null()]);
const storyRow = z
  .looseObject({
    id: z.number(),
    type: z.string(),
    product: z.number(),
    title: z.string(),
    status: z.string(),
    plan: z.union([z.string(), z.number(), z.null()]).optional(),
    assignedTo: z.string().nullable().optional(),
    openedBy: z.string().nullable().optional(),
    reviewedBy: z.string().nullable().optional(),
    parent: nullableId.optional(),
    isParent: z.boolean().optional(),
    category: z.string().nullable().optional(),
    executions: z.array(z.record(z.string(), z.unknown())).optional(),
    tasks: z.array(z.record(z.string(), z.unknown())).optional(),
    children: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();
const taskRow = z
  .looseObject({
    id: z.number(),
    name: z.string(),
    type: z.string(),
    execution: z.number(),
    story: nullableId.optional(),
    parent: nullableId.optional(),
    isParent: z.boolean(),
    mode: z.union([z.string(), z.null()]).optional(),
    status: z.string(),
    assignedTo: z.string().nullable().optional(),
    deadline: z.union([z.string(), z.null()]).optional(),
    team: z.array(z.record(z.string(), z.unknown())).optional(),
    children: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();

export const syntheticDatasetSchema = z.object({
  version: z.literal(1),
  label: z.string(),
  now: z.string(),
  baseUrl: z.string(),
  timezone: z.string(),
  defaultAccount: z.string(),
  users: z.array(z.record(z.string(), z.unknown())),
  products: z.array(z.record(z.string(), z.unknown())),
  executions: z.array(z.record(z.string(), z.unknown())),
  plans: z.array(z.record(z.string(), z.unknown())),
  planStories: z.record(z.string(), z.array(z.number())),
  stories: z.array(storyRow),
  tasks: z.array(taskRow),
  bugs: z.array(z.record(z.string(), z.unknown())),
});

export type SyntheticDataset = z.output<typeof syntheticDatasetSchema>;

export interface ScenarioFault {
  readonly path: string | RegExp;
  readonly status: number;
  readonly account?: string;
}

export interface ScenarioPageFault {
  readonly path: string | RegExp;
  readonly page: number;
  readonly status: number;
}

export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly account: string;
  readonly dataset: SyntheticDataset;
  readonly visibleProducts?: readonly number[];
  readonly visibleExecutions?: readonly number[];
  /** Stories visible in list pages but deliberately denied on detail reads. */
  readonly deniedStoryDetails?: readonly number[];
  readonly faults?: readonly ScenarioFault[];
  readonly pageFaults?: readonly ScenarioPageFault[];
  readonly myWorkInput: Record<string, unknown>;
  readonly planInput: Record<string, unknown>;
  readonly checks: readonly ScenarioCheck[];
  /** Native client revocation at a request boundary. */
  readonly revocation?: {
    readonly path: string;
    readonly when: "dispatch" | "respond";
    /** Holds the response until the runner flips the revocation flag. */
    readonly gated?: boolean;
  };
  /** Focused client-level checks that need a custom harness flow. */
  readonly special?: "queue-revocation" | "verify-rejection";
  readonly live?: {
    readonly productRef: string;
    readonly planRef: string;
    readonly month: string;
  };
}

export interface ScenarioCheck {
  readonly id: string;
  readonly ac: string;
  readonly description: string;
}

export function loadSyntheticDataset(): SyntheticDataset {
  const file = new URL("./fixtures/synthetic-dataset.json", import.meta.url);
  return syntheticDatasetSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function cloneDataset(dataset: SyntheticDataset): SyntheticDataset {
  return structuredClone(dataset);
}

export function storyById(dataset: SyntheticDataset, id: number) {
  return dataset.stories.find((story) => story.id === id);
}

export function tasksForExecution(dataset: SyntheticDataset, execution: number) {
  return dataset.tasks.filter((task) => task.execution === execution);
}

export function taskById(dataset: SyntheticDataset, id: number) {
  for (const task of dataset.tasks) {
    if (task.id === id) return task;
    const child = task.children?.find((row) => row.id === id);
    if (child) return child;
  }
  return undefined;
}

/** Deterministic 100/101 boundary fixture: adds N synthetic tasks to execution 7. */
export function withExecutionTaskCount(
  dataset: SyntheticDataset,
  count: number,
  baseId = 50000,
): SyntheticDataset {
  const next = cloneDataset(dataset);
  const existing = tasksForExecution(next, 7).filter(
    (task) => task.id < baseId,
  );
  const added = Math.max(0, count - existing.length);
  for (let index = 0; index < added; index++) {
    next.tasks.push({
      id: baseId + index,
      name: `【研发】分页任务${index + 1}`,
      type: "devel",
      execution: 7,
      story: 31,
      parent: 0,
      isParent: false,
      mode: "",
      status: "wait",
      assignedTo: "dev",
      estStarted: "2026-11-20",
      deadline: "2026-11-28",
      openedDate: "2026-11-20 10:00:00",
      estimate: 1,
      consumed: 0,
      left: 1,
      desc: "",
    });
  }
  return next;
}

/** Deterministic fixture for my/work pagination; tasks are directly assigned. */
export function withMyWorkTaskCount(
  dataset: SyntheticDataset,
  count: number,
  baseId = 60000,
): SyntheticDataset {
  const next = withExecutionTaskCount(dataset, 0);
  next.tasks = next.tasks.filter((task) => task.id < baseId);
  const flat = next.tasks.flatMap((task) =>
    task.children?.length ? [task, ...(task.children as typeof next.tasks)] : [task],
  );
  const base = flat.filter(
    (task) =>
      task.assignedTo === "dev" &&
      task.status !== "closed" &&
      task.status !== "cancel",
  ).length;
  for (let index = base; index < count; index++) {
    next.tasks.push({
      id: baseId + index,
      name: `【研发】指派分页任务${index + 1}`,
      type: "devel",
      execution: 7,
      story: 31,
      parent: 0,
      isParent: false,
      mode: "",
      status: "wait",
      assignedTo: "dev",
      estStarted: "2026-11-20",
      deadline: "2026-11-28",
      assignedDate: "2026-11-19 10:00:00",
      openedDate: "2026-11-19 10:00:00",
      estimate: 1,
      consumed: 0,
      left: 1,
      desc: "",
    });
  }
  return next;
}

/** Replaces a plan's linked story list (dedup checks use explicit duplicates). */
export function withPlanStories(
  dataset: SyntheticDataset,
  planId: number,
  storyIds: readonly number[],
): SyntheticDataset {
  const next = cloneDataset(dataset);
  next.planStories[String(planId)] = [...storyIds];
  return next;
}
