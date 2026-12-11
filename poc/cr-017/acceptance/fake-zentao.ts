/**
 * In-memory ZenTao 22.6 HTTP fake built only from the synthetic dataset.
 * It records every request for the benchmark and supports fault injection.
 * No network, no production response, no recording of business text.
 */
import { performance } from "node:perf_hooks";
import type {
  Scenario,
  ScenarioFault,
  ScenarioPageFault,
  SyntheticDataset,
} from "./dataset.ts";

export const SYNTHETIC_TOKEN = "synthetic-acceptance-token";

export interface LedgerEntry {
  readonly path: string;
  readonly query: Record<string, string>;
  readonly page: number;
  readonly status: number;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface RequestContext {
  readonly path: string;
  readonly query: Record<string, string>;
  readonly page: number;
  /** "dispatch" runs before the response is produced; "respond" before it returns. */
  readonly phase: "dispatch" | "respond";
}

export interface FakeZentaoOptions {
  readonly scenario: Scenario;
  readonly beforeRequest?: (context: RequestContext) => void | Promise<void>;
  readonly beforeRespond?: (context: RequestContext) => void | Promise<void>;
}

export interface FakeZentao {
  readonly fetch: typeof fetch;
  readonly ledger: LedgerEntry[];
  readonly requests: () => Readonly<Record<string, number>>;
  readonly totalRequests: () => number;
  readonly reset: () => void;
}

interface UserRow {
  id: number;
  account: string;
  realname: string;
  role: string | null;
  dept: number;
  deleted: boolean;
}

interface Row {
  [key: string]: unknown;
}

function matches(target: ScenarioFault | ScenarioPageFault, path: string) {
  return typeof target.path === "string"
    ? path.startsWith(target.path)
    : target.path.test(path);
}

function pageOf(query: Record<string, string>) {
  const raw = Number(query.page ?? query.pageID ?? "1");
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 1;
}

function pageSizeOf(query: Record<string, string>, fallback: number) {
  const raw = Number(query.limit ?? query.recPerPage ?? fallback);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

function page<T>(rows: readonly T[], query: Record<string, string>, size: number) {
  const pageNumber = pageOf(query);
  const limit = pageSizeOf(query, size);
  return rows.slice((pageNumber - 1) * limit, pageNumber * limit);
}

function nestedPlans(rows: readonly Row[]): Row[] {
  return [...rows];
}

function walkPlans(rows: readonly Row[]): Row[] {
  const output: Row[] = [];
  const visit = (plan: Row) => {
    output.push(plan);
    for (const child of (plan.children as Row[] | undefined) ?? []) visit(child);
  };
  for (const plan of rows) visit(plan);
  return output;
}

function planFor(dataset: SyntheticDataset, id: number) {
  return walkPlans(dataset.plans as Row[]).find((row) => row.id === id);
}

function planIdOf(story: Row) {
  const value = story.plan;
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value.split(",")[0]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function flatTasks(dataset: SyntheticDataset): Row[] {
  const rows: Row[] = [];
  const seen = new Set<number>();
  for (const task of dataset.tasks as Row[]) {
    if (!seen.has(Number(task.id))) {
      seen.add(Number(task.id));
      rows.push(task);
    }
    for (const child of (task.children as Row[] | undefined) ?? []) {
      if (!seen.has(Number(child.id))) {
        seen.add(Number(child.id));
        rows.push({ execution: task.execution, ...child });
      }
    }
  }
  return rows;
}

function storyDetail(dataset: SyntheticDataset, id: number) {
  return (dataset.stories as Row[]).find((row) => row.id === id);
}

function taskDetail(dataset: SyntheticDataset, id: number) {
  for (const task of dataset.tasks as Row[]) {
    if (Number(task.id) === id) return task;
    for (const child of (task.children as Row[] | undefined) ?? []) {
      if (Number(child.id) === id)
        return { execution: task.execution, parent: task.id, ...child };
    }
  }
  return undefined;
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

export function createFakeZentao(options: FakeZentaoOptions): FakeZentao {
  const { scenario } = options;
  const dataset = scenario.dataset;
  const visibleProducts = new Set(
    scenario.visibleProducts ?? dataset.products.map((row) => Number(row.id)),
  );
  const visibleExecutions = new Set(
    scenario.visibleExecutions ??
      dataset.executions.map((row) => Number(row.id)),
  );
  const deniedStoryDetails = new Set(scenario.deniedStoryDetails ?? []);
  const ledger: LedgerEntry[] = [];
  const account = scenario.account;

  const respond = async (url: URL, init: RequestInit | undefined) => {
    const path = url.pathname.replace(/^\/zentao/u, "");
    const query = Object.fromEntries(url.searchParams.entries());
    const pageNumber = pageOf(query);
    const startedAt = performance.now();
    const context: RequestContext = {
      path,
      query,
      page: pageNumber,
      phase: "dispatch",
    };
    await options.beforeRequest?.(context);
    let status = 200;
    let body: unknown = null;

    const fault = (scenario.faults ?? []).find(
      (candidate) =>
        matches(candidate, path) &&
        (candidate.account === undefined || candidate.account === account),
    );
    const pageFault = (scenario.pageFaults ?? []).find(
      (candidate) => matches(candidate, path) && candidate.page === pageNumber,
    );

    if (init?.method === "POST" && path === "/api.php/v1/tokens") {
      status = 201;
      body = { token: SYNTHETIC_TOKEN };
    } else if (fault) {
      status = fault.status;
      body = {};
    } else if (pageFault) {
      status = pageFault.status;
      body = {};
    } else if (path === "/api.php/v1/user") {
      const user = (dataset.users as UserRow[]).find(
        (row) => row.account === account,
      );
      status = user ? 200 : 401;
      body = user
        ? {
            profile: {
              id: user.id,
              account: user.account,
              realname: user.realname,
              role: user.role,
              dept: user.dept,
            },
          }
        : {};
    } else if (path === "/api.php/v2/users") {
      const users = (dataset.users as UserRow[]).map((row) => ({
        id: row.id,
        account: row.account,
        realname: row.realname,
        role: row.role,
        dept: row.dept,
        deleted: row.deleted,
      }));
      body = { users: page(users, query, 3000), total: users.length };
    } else if (path === "/api.php/v1/products") {
      const products = (dataset.products as Row[]).filter((row) =>
        visibleProducts.has(Number(row.id)),
      );
      body = { products: page(products, query, 100), total: products.length };
    } else if (/^\/api\.php\/v1\/products\/\d+\/stories$/u.test(path)) {
      const productId = Number(path.split("/")[4]);
      if (!visibleProducts.has(productId)) status = 403;
      else {
        const stories = (dataset.stories as Row[]).filter(
          (row) => Number(row.product) === productId && row.deleted !== true,
        );
        body = { stories: page(stories, query, 100), total: stories.length };
      }
    } else if (/^\/api\.php\/v1\/stories\/\d+$/u.test(path)) {
      const id = Number(path.split("/").at(-1));
      const story = storyDetail(dataset, id);
      if (
        !story ||
        !visibleProducts.has(Number(story.product)) ||
        deniedStoryDetails.has(id)
      ) {
        status = story ? 403 : 404;
      } else {
        body = {
          executions: [],
          tasks: [],
          children: [],
          actions: [],
          ...story,
        };
      }
    } else if (/^\/api\.php\/v1\/products\/\d+\/plans$/u.test(path)) {
      const productId = Number(path.split("/")[4]);
      if (!visibleProducts.has(productId)) status = 403;
      else {
        const plans = (dataset.plans as Row[]).filter(
          (row) => Number(row.product) === productId,
        );
        body = {
          plans: page(nestedPlans(plans), query, 100),
          total: plans.length,
        };
      }
    } else if (path === "/api.php/v2/productplan/view") {
      const planId = Number(query.planID ?? "0");
      const plan = planFor(dataset, planId);
      if (!plan) status = 404;
      else if (!visibleProducts.has(Number(plan.product))) status = 403;
      else {
        const ids = dataset.planStories[String(planId)] ?? [];
        const stories = ids
          .map((id) => storyDetail(dataset, id))
          .filter((row): row is Row => row !== undefined);
        body = { plan, planStories: stories, modulePairs: [] };
      }
    } else if (path === "/api.php/v1/executions") {
      const executions = (dataset.executions as Row[]).filter((row) =>
        visibleExecutions.has(Number(row.id)),
      );
      body = {
        executions: page(executions, query, 200),
        total: executions.length,
      };
    } else if (/^\/api\.php\/v1\/executions\/\d+\/tasks$/u.test(path)) {
      const executionId = Number(path.split("/")[4]);
      if (!visibleExecutions.has(executionId)) status = 403;
      else {
        const tasks = flatTasks(dataset).filter(
          (row) => Number(row.execution) === executionId && row.deleted !== true,
        );
        body = { tasks: page(tasks, query, 100), total: tasks.length };
      }
    } else if (/^\/api\.php\/v1\/tasks\/\d+$/u.test(path)) {
      const id = Number(path.split("/").at(-1));
      const task = taskDetail(dataset, id);
      if (!task || !visibleExecutions.has(Number(task.execution))) status = 404;
      else body = { team: [], children: [], actions: [], ...task };
    } else if (path === "/api.php/v2/my/work") {
      const mode = query.mode ?? "task";
      const browseType = query.browseType ?? "assignedTo";
      if (mode === "task") {
        const tasks = flatTasks(dataset).filter((task) => {
          if (!visibleExecutions.has(Number(task.execution))) return false;
          if (["closed", "cancel"].includes(String(task.status))) return false;
          if (task.assignedTo === account) return true;
          return (
            task.mode === "multi" &&
            Array.isArray(task.team) &&
            (task.team as Row[]).some(
              (member) =>
                member.account === account &&
                !["done", "closed"].includes(String(member.status)),
            )
          );
        });
        body = {
          tasks: page(tasks, query, 100),
          pager: { recTotal: tasks.length },
          todoCount: { task: tasks.length },
        };
      } else {
        const stories = (dataset.stories as Row[]).filter((story) => {
          if (!visibleProducts.has(Number(story.product))) return false;
          if (story.type !== "story" || story.deleted === true) return false;
          return browseType === "reviewBy"
            ? story.reviewedBy === account && story.status === "reviewing"
            : story.assignedTo === account;
        });
        body = {
          stories: page(stories, query, 100),
          pager: { recTotal: stories.length },
          todoCount: { story: stories.length },
        };
      }
    } else if (path === "/api.php/v2/my/contribute") {
      const stories = (dataset.stories as Row[]).filter(
        (story) =>
          visibleProducts.has(Number(story.product)) &&
          story.type === "story" &&
          story.deleted !== true &&
          story.openedBy === account,
      );
      body = {
        stories: page(stories, query, 100),
        pager: { recTotal: stories.length },
        todoCount: { story: stories.length },
      };
    } else if (/^\/api\.php\/v1\/products\/\d+\/bugs$/u.test(path)) {
      const productId = Number(path.split("/")[4]);
      if (!visibleProducts.has(productId)) status = 403;
      else {
        const bugs = (dataset.bugs as Row[]).filter(
          (bug) => Number(bug.product) === productId && bug.deleted !== true,
        );
        body = { bugs: page(bugs, query, 100), total: bugs.length };
      }
    } else if (path === "/api.php/v2/product/browse") {
      body = { stories: [], pager: { recTotal: 0 } };
    } else {
      status = 404;
      body = {};
    }

    const result = new Response(JSON.stringify(body ?? {}), {
      status,
      headers: { "Content-Type": "application/json" },
    });
    const respondContext: RequestContext = {
      path,
      query,
      page: pageNumber,
      phase: "respond",
    };
    await options.beforeRespond?.(respondContext);
    ledger.push({
      path,
      query,
      page: pageNumber,
      status,
      startedAt,
      durationMs: performance.now() - startedAt,
    });
    return result;
  };

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (
      url.origin !== new URL(dataset.baseUrl).origin ||
      init?.redirect !== "error"
    ) {
      throw new Error("Unexpected synthetic origin or redirect policy");
    }
    if (
      !(init?.method === "POST") &&
      init?.method !== "GET"
    ) {
      throw new Error("Synthetic fake only accepts read calls and token exchange");
    }
    if (
      init?.method === "GET" &&
      init.body !== undefined
    ) {
      throw new Error("Synthetic fake received a GET body");
    }
    return respond(url, init);
  }) as typeof fetch;

  return {
    fetch: fakeFetch,
    ledger,
    requests() {
      const counts: Record<string, number> = {};
      for (const entry of ledger) {
        const key = entry.path.replace(/\/(?:\d+)(?=\/|$)/gu, "/{id}");
        counts[key] = (counts[key] ?? 0) + 1;
      }
      return counts;
    },
    totalRequests: () => ledger.length,
    reset: () => {
      ledger.length = 0;
    },
  };
}
