/**
 * Builds the real TrackingService / ManagementService against either the
 * synthetic HTTP fake or the isolated live lab. The optional `batchReads`
 * dependency exercises the same aggregation used by the native path.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  createZentaoReadClient,
  type ZentaoReadClient,
  type ZentaoReadConfig,
} from "../../../src/api/client.ts";
import { listPlanStories } from "../../../src/api/plan.ts";
import { listMyWork } from "../../../src/api/my.ts";
import { listProductStories } from "../../../src/api/story.ts";
import { teamConfigSchema, type TeamConfig } from "../../../src/core/config.ts";
import { openLocalStore, type LocalStore } from "../../../src/core/store/index.ts";
import { ManagementService } from "../../../src/services/management.ts";
import { TrackingService } from "../../../src/services/tracking.ts";
import type { Scenario, SyntheticDataset } from "./dataset.ts";
import type {
  AcceptanceAdapter,
  AcceptanceAdapterContext,
  AcceptanceAdapterModule,
  BatchReadResult,
  BusinessBatchReads,
} from "./types.ts";

export interface HarnessConfigOptions {
  readonly productIds?: readonly number[];
}

export function harnessTeamConfig(
  dataset: SyntheticDataset,
  options: HarnessConfigOptions = {},
): TeamConfig {
  const productIds = options.productIds ?? [29, 30];
  const products: Record<
    string,
    { name: string; state: "runtime"; projects: number[] }
  > = {};
  for (const id of productIds) {
    products[String(id)] = {
      name: id === 29 ? "产品甲" : id === 30 ? "产品乙" : `产品${id}`,
      state: "runtime",
      projects: id === 30 ? [8, 9] : [8],
    };
  }
  return teamConfigSchema.parse({
    products,
    modules: {
      "29:2": { name: "查询", designLead: "design", devLead: "dev" },
      "30:3": { name: "跨产品", designLead: "design", devLead: "dev" },
    },
    moduleDefaults: {
      29: { designLead: "design", devLead: "dev" },
      30: { designLead: "design", devLead: "dev" },
    },
    teams: {
      dev: { name: "研发", lead: "dev", members: ["peer"] },
      qa: { name: "测试", lead: "qa", members: [] },
    },
    roles: { RM: ["dev"], PM: ["pm"], QA: ["qa"], DS: ["design"] },
    cache: { taskMinutes: 2 },
  });
}

export function liveTeamConfig(
  products: readonly {
    id: number;
    name?: string;
    projects?: readonly number[];
  }[],
): TeamConfig {
  const configProducts: Record<
    string,
    { name: string; state: "runtime"; projects: number[] }
  > = {};
  for (const product of products) {
    configProducts[String(product.id)] = {
      name: product.name ?? `产品${product.id}`,
      state: "runtime",
      projects: [...(product.projects ?? [])],
    };
  }
  return teamConfigSchema.parse({
    products: configProducts,
    moduleDefaults: Object.fromEntries(
      products.map((product) => [
        String(product.id),
        { designLead: "bzt_cr017_employee", devLead: "bzt_cr017_employee" },
      ]),
    ),
    teams: {},
    roles: {},
    cache: { taskMinutes: 0 },
  });
}

export function datasetClock(dataset: SyntheticDataset) {
  const now = Date.parse(dataset.now);
  return () => now;
}

export interface ClientOptions {
  readonly baseUrl: string;
  readonly account: string;
  readonly timezone: string;
  readonly clock: () => number;
  readonly fetch?: typeof fetch;
  readonly token?: string;
  readonly password?: string;
  readonly revoked?: () => boolean;
  readonly onAuthFailed?: () => void;
  readonly readPool?: ZentaoReadConfig["readPool"];
  readonly instanceHash?: string;
  readonly logSink?: (line: string) => void;
}

export function createHarnessClient(options: ClientOptions): ZentaoReadClient {
  const config = {
    baseUrl: options.baseUrl,
    account: options.account,
    ...(options.token !== undefined
      ? { token: options.token }
      : { password: options.password ?? "synthetic-read-password" }),
    timezone: options.timezone,
    clock: options.clock,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.revoked ? { isRevoked: options.revoked } : {}),
    ...(options.onAuthFailed ? { onAuthFailed: options.onAuthFailed } : {}),
    ...(options.readPool ? { readPool: options.readPool } : {}),
    ...(options.instanceHash ? { instanceHash: options.instanceHash } : {}),
    ...(options.logSink ? { logSink: options.logSink } : {}),
  } as ZentaoReadConfig;
  return createZentaoReadClient(config);
}

export interface StoreHandle {
  readonly store: LocalStore;
  close(): void;
}

export function openHarnessStore(options: {
  baseUrl: string;
  account: string;
  clock: () => number;
}): StoreHandle {
  const store = openLocalStore({
    dbPath: ":memory:",
    baseUrl: options.baseUrl,
    account: options.account,
    clock: options.clock,
  });
  return { store, close: () => store.close() };
}

export interface ServiceRunOptions {
  readonly client: ZentaoReadClient;
  readonly config: TeamConfig;
  readonly scenario: Scenario;
  readonly fresh?: boolean;
  readonly cache?: boolean;
  readonly batchReads?: BusinessBatchReads;
  readonly dataset?: SyntheticDataset;
  readonly clock?: () => number;
}

function trackingStore(
  handle: StoreHandle,
  cache: boolean,
): ConstructorParameters<typeof TrackingService>[0]["store"] {
  const { store } = handle;
  return {
    seenCursor: store.seenCursor,
    sourceLinks: store.sourceLinks,
    intake: store.intake,
    storyRoles: store.storyRoles,
    ...(cache ? { cache: store.cache } : {}),
  };
}

export interface MyWorkRun {
  readonly output: Awaited<ReturnType<TrackingService["getMyWork"]>>;
  readonly store: StoreHandle;
}

export async function runMyWork(
  options: ServiceRunOptions,
): Promise<MyWorkRun> {
  const clock = options.clock ?? datasetClock(options.scenario.dataset);
  const store = openHarnessStore({
    baseUrl: options.scenario.dataset.baseUrl,
    account: options.scenario.account,
    clock,
  });
  const serviceOptions = {
    client: options.client,
    config: options.config,
    clock,
    baseUrl: options.scenario.dataset.baseUrl,
    store: trackingStore(store, options.cache === true),
    fresh: options.fresh !== false,
    ...(options.batchReads ? { batchReads: options.batchReads } : {}),
  };
  const service = new TrackingService(serviceOptions as never);
  try {
    return {
      output: await service.getMyWork(options.scenario.myWorkInput),
      store,
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

export interface PlanRun {
  readonly output: Awaited<ReturnType<ManagementService["getPlanProgress"]>>;
  readonly store: StoreHandle;
}

export async function runPlan(options: ServiceRunOptions): Promise<PlanRun> {
  const clock = options.clock ?? datasetClock(options.scenario.dataset);
  const store = openHarnessStore({
    baseUrl: options.scenario.dataset.baseUrl,
    account: options.scenario.account,
    clock,
  });
  const serviceOptions = {
    client: options.client,
    config: options.config,
    clock,
    baseUrl: options.scenario.dataset.baseUrl,
    store: store.store,
    ...(options.batchReads ? { batchReads: options.batchReads } : {}),
  };
  const service = new ManagementService(serviceOptions as never);
  try {
    return {
      output: await service.getPlanProgress(options.scenario.planInput),
      store,
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Instrumented reads
// ---------------------------------------------------------------------------

export interface ReadCounters {
  readonly calls: Record<string, number>;
  readonly rows: Record<string, number>;
  readonly verifyCalls: Record<string, number>;
  verifyFailures: number;
  lastVerifyError?: string;
}

export function instrumentReads(reads: BusinessBatchReads): {
  reads: BusinessBatchReads;
  counters: ReadCounters;
} {
  const counters: ReadCounters = {
    calls: {},
    rows: {},
    verifyCalls: {},
    verifyFailures: 0,
  };
  const wrapped: BusinessBatchReads = {
    ...(reads.planStories
      ? {
          planStories: (scope) => {
            counters.calls.planStories = (counters.calls.planStories ?? 0) + 1;
            return reads.planStories!(scope).then((result) => {
              if (!result) return undefined;
              counters.rows.planStories =
                (counters.rows.planStories ?? 0) + result.items.length;
              return {
                items: result.items,
                verify: async () => {
                  counters.verifyCalls.planStories =
                    (counters.verifyCalls.planStories ?? 0) + 1;
                  try {
                    await result.verify();
                  } catch (error) {
                    counters.verifyFailures += 1;
                    counters.lastVerifyError =
                      error instanceof Error ? error.message : String(error);
                    throw error;
                  }
                },
              };
            });
          },
        }
      : {}),
    ...(reads.assignedTasks
      ? {
          assignedTasks: (account) => {
            counters.calls.assignedTasks =
              (counters.calls.assignedTasks ?? 0) + 1;
            return reads.assignedTasks!(account).then((result) => {
              if (!result) return undefined;
              counters.rows.assignedTasks =
                (counters.rows.assignedTasks ?? 0) + result.items.length;
              return {
                items: result.items,
                verify: async () => {
                  counters.verifyCalls.assignedTasks =
                    (counters.verifyCalls.assignedTasks ?? 0) + 1;
                  try {
                    await result.verify();
                  } catch (error) {
                    counters.verifyFailures += 1;
                    counters.lastVerifyError =
                      error instanceof Error ? error.message : String(error);
                    throw error;
                  }
                },
              };
            });
          },
        }
      : {}),
    ...(reads.assignedStories
      ? {
          assignedStories: (account) => {
            counters.calls.assignedStories =
              (counters.calls.assignedStories ?? 0) + 1;
            return reads.assignedStories!(account).then((result) => {
              if (!result) return undefined;
              counters.rows.assignedStories =
                (counters.rows.assignedStories ?? 0) + result.items.length;
              return {
                items: result.items,
                verify: async () => {
                  counters.verifyCalls.assignedStories =
                    (counters.verifyCalls.assignedStories ?? 0) + 1;
                  try {
                    await result.verify();
                  } catch (error) {
                    counters.verifyFailures += 1;
                    counters.lastVerifyError =
                      error instanceof Error ? error.message : String(error);
                    throw error;
                  }
                },
              };
            });
          },
        }
      : {}),
  };
  return { reads: wrapped, counters };
}

// ---------------------------------------------------------------------------
// Candidate provider built from the synthetic dataset (no SQL, no HTTP)
// ---------------------------------------------------------------------------

export interface DatasetReadsOptions {
  readonly scenario: Scenario;
  readonly verify?: (kind: string) => Promise<void>;
}

export function createDatasetReads(
  options: DatasetReadsOptions,
): BusinessBatchReads {
  const { scenario } = options;
  const dataset = scenario.dataset;
  const visibleProducts = new Set(
    scenario.visibleProducts ?? dataset.products.map((row) => Number(row.id)),
  );
  const visibleExecutions = new Set(
    scenario.visibleExecutions ??
      dataset.executions.map((row) => Number(row.id)),
  );
  const verify = async (kind: string) => {
    await options.verify?.(kind);
  };
  return {
    async planStories({ productId, planId }) {
      if (!visibleProducts.has(productId)) return undefined;
      const allPlans: unknown[] = [];
      const visit = (rows: readonly unknown[]) => {
        for (const row of rows) {
          allPlans.push(row);
          visit(((row as { children?: unknown[] }).children ?? []) as unknown[]);
        }
      };
      visit(dataset.plans as unknown[]);
      const plan = allPlans.find(
        (row) => (row as { id?: number }).id === planId,
      );
      if (!plan) return undefined;
      const ids = dataset.planStories[String(planId)] ?? [];
      const items = [...new Set(ids)]
        .map((id) => dataset.stories.find((story) => story.id === id))
        .filter(
          (story): story is (typeof dataset.stories)[number] =>
            story !== undefined &&
            story.type === "story" &&
            story.product === productId,
        );
      return { items, verify: () => verify("planStories") };
    },
    async assignedStories(account) {
      const items = dataset.stories.filter(
        (story) =>
          story.assignedTo === account &&
          story.type === "story" &&
          story.deleted !== true &&
          visibleProducts.has(story.product),
      );
      return { items, verify: () => verify("assignedStories") };
    },
    async assignedTasks(account) {
      // Route B draft: direct assignment with a bound story in scope products.
      const storyProduct = new Map(
        dataset.stories.map((story) => [story.id, story.product]),
      );
      const flat = dataset.tasks.flatMap((task) => [
        task,
        ...((task.children ?? []) as typeof dataset.tasks).map((child) => ({
          execution: task.execution,
          ...child,
        })),
      ]);
      const items = flat.filter(
        (task) =>
          task.assignedTo === account &&
          !["closed", "cancel"].includes(task.status) &&
          visibleExecutions.has(task.execution) &&
          task.story != null &&
          visibleProducts.has(storyProduct.get(Number(task.story)) ?? -1),
      );
      return { items, verify: () => verify("assignedTasks") };
    },
  };
}

// ---------------------------------------------------------------------------
// Adapter module loading
// ---------------------------------------------------------------------------

export function normalizeBatchResult<T>(
  value: unknown,
): BatchReadResult<T> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") return undefined;
  const record = value as {
    ok?: unknown;
    items?: unknown;
    verify?: unknown;
  };
  if (record.ok === false) return undefined;
  if (!Array.isArray(record.items) || typeof record.verify !== "function")
    return undefined;
  return {
    items: record.items as readonly T[],
    verify: record.verify as () => Promise<void>,
  };
}

function normalizeReads(reads: BusinessBatchReads): BusinessBatchReads {
  return {
    ...(reads.planStories
      ? {
          planStories: async (scope) =>
            normalizeBatchResult(await reads.planStories!(scope)),
        }
      : {}),
    ...(reads.assignedTasks
      ? {
          assignedTasks: async (account) =>
            normalizeBatchResult(await reads.assignedTasks!(account)),
        }
      : {}),
    ...(reads.assignedStories
      ? {
          assignedStories: async (account) =>
            normalizeBatchResult(await reads.assignedStories!(account)),
        }
      : {}),
  };
}

export async function loadAcceptanceAdapter(
  modulePath: string,
  context: AcceptanceAdapterContext,
): Promise<AcceptanceAdapter> {
  const url = pathToFileURL(modulePath).href;
  const module = (await import(url)) as Partial<AcceptanceAdapterModule> & {
    default?: AcceptanceAdapterModule["create"] | AcceptanceAdapter;
    create?: AcceptanceAdapterModule["create"];
  };
  const create = module.create ?? module.default;
  if (typeof create !== "function")
    throw new Error("Adapter module must export create(context)");
  const adapter = await create(context);
  if (!adapter || typeof adapter !== "object")
    throw new Error("Adapter create(context) returned no adapter");
  return {
    ...adapter,
    ...(adapter.reads ? { reads: normalizeReads(adapter.reads) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Native provider views used for provider-level comparison
// ---------------------------------------------------------------------------

export interface CanonicalPlanStory {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly product: number;
  readonly parent: readonly number[];
  readonly isParent: boolean;
}

export interface CanonicalTask {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly story: number | null;
  readonly parent: readonly number[];
  readonly isParent: boolean;
  readonly mode: string | null;
  readonly deadline: string | null;
  readonly execution: number;
}

export interface CanonicalStory {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly product: number;
  readonly parent: readonly number[];
  readonly isParent: boolean;
}

function parentIdsOf(row: {
  parent?: number | null;
  parentIds?: readonly number[];
}) {
  return [...(row.parentIds ?? (row.parent ? [row.parent] : []))].sort(
    (left, right) => left - right,
  );
}

export function canonicalPlanStory(row: {
  id: number;
  status: string;
  type: string;
  product: number;
  parent?: number | null;
  parentIds?: readonly number[];
  isParent?: boolean;
}): CanonicalPlanStory {
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    product: row.product,
    parent: parentIdsOf(row),
    isParent: row.isParent === true,
  };
}

export function canonicalTask(row: {
  id: number;
  status: string;
  type: string;
  story?: number | null;
  parent?: number | null;
  parentIds?: readonly number[];
  isParent: boolean;
  mode: string | null;
  deadline: string | null;
  execution: number | { id: number };
}): CanonicalTask {
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    story: row.story ?? null,
    parent: parentIdsOf(row),
    isParent: row.isParent,
    mode: row.mode ? row.mode : null,
    deadline: row.deadline ? row.deadline : null,
    execution:
      typeof row.execution === "number" ? row.execution : row.execution.id,
  };
}

export function canonicalStory(row: {
  id: number;
  status: string;
  type: string;
  product: number;
  parent?: number | null;
  parentIds?: readonly number[];
  isParent?: boolean;
}): CanonicalStory {
  return canonicalPlanStory(row);
}

function sortById<T extends { id: number }>(rows: readonly T[]) {
  return [...rows].sort((left, right) => left.id - right.id);
}

export interface NativeViews {
  readonly planStories: readonly CanonicalPlanStory[];
  readonly assignedTasks: readonly CanonicalTask[];
  readonly assignedStories: readonly CanonicalStory[];
  readonly requests: Readonly<Record<string, number>>;
  readonly rowsReturned: number;
  /** `getPlanDetail` unavailable (e.g. module menu `['/']` before 36d3c7ce). */
  readonly planError?: string;
}

export function createRequestCounter(fetchImpl: typeof fetch) {
  const counts: Record<string, number> = {};
  let rows = 0;
  let requests = 0;
  const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/zentao/u, "");
    const key = path.replace(/\/(?:\d+)(?=\/|$)/gu, "/{id}");
    counts[key] = (counts[key] ?? 0) + 1;
    requests += 1;
    const response = await fetchImpl(input, init);
    try {
      const clone = response.clone();
      const body = (await clone.json()) as Record<string, unknown>;
      for (const value of Object.values(body)) {
        if (Array.isArray(value)) rows += value.length;
        else if (value && typeof value === "object" && "items" in value)
          rows += Array.isArray((value as { items?: unknown }).items)
            ? ((value as { items: unknown[] }).items.length)
            : 0;
      }
    } catch {
      // Non-JSON bodies do not contribute row counts.
    }
    return response;
  }) as typeof fetch;
  return {
    fetch: wrapped,
    counts: () => ({ ...counts }),
    rows: () => rows,
    total: () => requests,
    reset: () => {
      for (const key of Object.keys(counts)) delete counts[key];
      rows = 0;
      requests = 0;
    },
  };
}

export async function nativeProviderViews(options: {
  client: ZentaoReadClient;
  productId: number;
  planId: number;
  visibleProducts: readonly number[];
  includePersonal?: boolean;
}): Promise<{
  planStories: readonly CanonicalPlanStory[];
  assignedTasks: readonly CanonicalTask[];
  assignedStories: readonly CanonicalStory[];
  planError?: string;
}> {
  const { client, productId, planId, visibleProducts, includePersonal = true } = options;
  const [detailResult, tasks, stories] = await Promise.all([
    listPlanStories(client, { id: planId, product: productId }).then(
      (value) => value.truncated ? { error: "Plan links were not completely read" } : { value },
      (error: unknown) => ({
        error: error instanceof Error ? error.message : "Native plan read failed",
      }),
    ),
    includePersonal ? listMyWork(client, { mode: "task", browseType: "assignedTo" }) : undefined,
    includePersonal ? listMyWork(client, { mode: "story", browseType: "assignedTo" }) : undefined,
  ]);
  const visible = new Set(visibleProducts);
  const productStories = (
    await Promise.all(
      (includePersonal ? visibleProducts : []).map((id) => listProductStories(client, id)),
    )
  ).flat();
  const storyProduct = new Map(
    productStories.flatMap((page) =>
      page.items.map((story) => [story.id, story.product] as const),
    ),
  );
  const detail = "value" in detailResult ? detailResult.value : undefined;
  return {
    planStories: detail
      ? sortById(
          detail.items
            .filter(
              (row) =>
                row.type === "story" &&
                row.product === productId &&
                row.category !== "design" &&
                row.deleted !== true,
            )
            .map(canonicalPlanStory),
        )
      : [],
    ...(detail
      ? {}
      : {
          planError:
            "value" in detailResult
              ? "plan detail missing"
              : detailResult.error,
        }),
    assignedTasks: sortById(
      (tasks?.items ?? [])
        .filter(
          (task) =>
            task.story != null &&
            visible.has(storyProduct.get(task.story) ?? -1) &&
            !["closed", "cancel"].includes(task.status),
        )
        .map(canonicalTask),
    ),
    assignedStories: sortById(
      (stories?.items ?? [])
        .filter(
          (story) =>
            "type" in story &&
            story.type === "story" &&
            visible.has(story.product) &&
            story.deleted !== true,
        )
        .map(canonicalStory),
    ),
  };
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
