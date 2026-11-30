import { vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { buildStoryHtmlSpec } from "../../src/domain/story-html-spec.ts";
import { createInMemoryOperationStore } from "../../src/services/ports/operation-store.ts";
import { writeStoryRoleEvidence } from "../../src/services/portal-story-scope.ts";
import {
  createMemoryBusinessProvider,
  type MemoryProviderSeed,
} from "../../src/services/providers/memory-business-provider.ts";
import { createZentaoBusinessProvider } from "../../src/services/providers/zentao-business-provider.ts";

export const spec = buildStoryHtmlSpec(
  { background: ["背景"], scope: ["旧范围"], source: ["来源"] },
  { maintainer: "design", receiver: "lead" },
  "visible",
);
const story = {
  id: 31,
  product: 42,
  module: 2,
  title: "查询",
  pri: 3,
  version: 1,
  status: "draft",
  category: "feature" as const,
  openedBy: "feedback",
  assignedTo: "design",
  spec,
  verify: "检查",
  keywords: "客服,版本:V1.0.0",
  executions: [7],
};
const task = {
  id: 11,
  execution: 7,
  product: 42,
  module: 2,
  story: 31,
  parent: null,
  isParent: false,
  name: "【研发】查询",
  status: "done" as const,
  assignedTo: "dev",
  openedBy: "lead",
  type: "devel",
  mode: "single" as const,
  pri: 3,
  estimate: 3,
  consumed: 2,
  left: 0,
  estStarted: "2026-11-24",
  deadline: "2026-11-28",
  desc: "<p>[bzt:stage=dev]</p>",
};
const execution = {
  id: 7,
  project: 8,
  name: "【研发】2026年11月迭代",
  begin: "2026-11-01",
  end: "2026-11-30",
  status: "doing",
  type: "sprint",
  teamMembers: ["lead", "dev", "other"],
};
const users = [
  "design",
  "lead",
  "dev",
  "other",
  "feedback",
  "pm",
  "manager",
].map((account, index) => ({
  id: index + 1,
  account,
  realname: `同事${index + 1}`,
  dept: 0,
  role: "dev",
  deleted: false,
}));
const config = teamConfigSchema.parse({
  products: { 42: { name: "示例", state: "design", projects: [8] } },
  roles: {
    DS: ["design"],
    DM: ["manager"],
    PM: ["pm"],
    RM: ["lead"],
    RD: ["dev", "other"],
    FB: ["feedback"],
  },
  modules: {
    "42:2": {
      name: "查询",
      designLead: "manager",
      devLead: "lead",
      team: "dev",
    },
  },
  teams: { dev: { name: "研发", lead: "lead", members: ["dev", "other"] } },
});
const plan = {
  id: 22,
  product: 42,
  parent: 21,
  title: "【负责人】查询-2026年11月",
  begin: "2026-11-01",
  end: "2026-11-30",
};

export function lifecycleHarness(
  backend: "memory" | "zentao",
  account: string,
  seed?: Partial<MemoryProviderSeed>,
) {
  let now = Date.UTC(2026, 10, 24, 4);
  const clock = () => now;
  const baseUrl = "https://lifecycle.fixture.test/";
  const currentUser = users.find((user) => user.account === account);
  const memory = () =>
    createMemoryBusinessProvider({
      baseUrl,
      currentUser,
      users,
      products: [{ id: 42, name: "示例", modules: [{ id: 2, name: "查询" }] }],
      plans: [plan],
      stories: [story, { ...story, id: 32, title: "同产品", status: "active" }],
      tasks: [task],
      executions: [execution],
      ...seed,
    });
  const row = {
    ...story,
    type: "story",
    executions: [execution],
    reviewer: [],
    plan: "",
  };
  const peer = { ...row, id: 32, title: "配对需求", status: "active" };
  const relations = new Map<number, number[]>();
  const actions: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
  }[] = [];
  const events: string[] = [];
  const taskRow = { ...task, team: [], children: [], actions: [] };
  let createdTask: Record<string, unknown> | undefined;
  let taskCreatePatch:
    ((body: Record<string, unknown>) => Record<string, unknown>) | undefined;

  if (backend === "zentao")
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const method = init?.method ?? "GET";
        const path = url.pathname;
        if (path === "/api.php/v1/tokens")
          return Response.json(
            { token: "synthetic-lifecycle-token" },
            { status: 201 },
          );
        if (method !== "GET") events.push(`${method} ${path}`);
        const storyV1 = path === "/api.php/v1/stories/31";
        if (method === "PUT" && storyV1) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            status?: string;
            keywords?: string;
            plan?: number;
          };
          if (body.status) row.status = body.status;
          if (body.keywords) row.keywords = body.keywords;
          if (body.plan) row.plan = String(body.plan);
          return Response.json({ id: row.id });
        }
        if (method === "POST" && path === "/api.php/v1/stories/31/assign") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            assignedTo: string;
          };
          row.assignedTo = body.assignedTo;
          return Response.json({ id: row.id });
        }
        if (
          method === "POST" &&
          path === "/api.php/v2/action/comment" &&
          url.searchParams.get("objectType") === "story"
        ) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            comment: string;
          };
          actions.push({
            id: 100,
            actor: account,
            action: "commented",
            date: "2026-11-24 12:00:00",
            comment: body.comment,
          });
          return Response.json({ status: "success", data: 100 });
        }
        if (method === "POST" && path === "/api.php/v2/story/linkStory") {
          relations.set(31, [32]);
          relations.set(32, [31]);
          return Response.json({ status: "success" });
        }
        if (method === "POST" && path === "/api.php/v2/task/close") {
          Object.assign(taskRow, { status: "closed" });
          return Response.json({ status: "success" });
        }
        if (method === "POST" && path === "/api.php/v1/executions/7/tasks") {
          const submitted = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          const body = taskCreatePatch ? taskCreatePatch(submitted) : submitted;
          createdTask = {
            ...taskRow,
            ...body,
            id: 21,
            status: "wait",
            openedBy: account,
            parent: null,
            isParent: false,
            mode: "single",
            team: [],
            children: [],
            actions: [],
          };
          return Response.json({ id: 21 }, { status: 201 });
        }
        const id = Number(url.searchParams.get("storyID"));
        const reads: Record<string, unknown> = {
          "/index.php": { version: "22.6", URAndSR: true },
          "/api.php/v1/user": { profile: currentUser },
          "/api.php/v2/users": { users },
          "/api.php/v1/products/42": {
            id: 42,
            moduleOptionMenu: [{ id: 2, name: "/查询" }],
          },
          "/api.php/v1/products/42/plans": {
            plans: [{ ...plan, status: "wait", deleted: false }],
          },
          "/api.php/v1/stories/31": { ...row, actions },
          "/api.php/v1/stories/32": peer,
          "/api.php/v2/story/view": {
            story: id === 32 ? peer : row,
            actions: id === 32 ? [] : actions,
            relations: {
              story: (relations.get(id) ?? []).map((id) => ({ id })),
            },
            users: { hidden: { password: "do-not-export" } },
          },
          "/api.php/v2/productplan/view": {
            plan: { ...plan, status: "wait", deleted: false },
            planStories: [],
            modulePairs: {},
          },
          "/api.php/v1/tasks/11": taskRow,
          ...(createdTask ? { "/api.php/v1/tasks/21": createdTask } : {}),
          "/api.php/v1/executions/7": execution,
          "/api.php/v1/executions": { executions: [execution] },
          "/api.php/v1/executions/7/tasks": {
            tasks: createdTask ? [taskRow, createdTask] : [taskRow],
            total: createdTask ? 2 : 1,
          },
          "/api.php/v2/project/view": {
            project: { id: 8, status: "doing", multiple: true, products: [42] },
          },
        };
        return Response.json(reads[path] ?? {}, {
          status: method === "GET" && reads[path] ? 200 : 404,
        });
      },
    );
  const provider =
    backend === "memory"
      ? memory()
      : createZentaoBusinessProvider({
          baseUrl,
          client: createZentaoReadClient({
            baseUrl,
            account,
            password: "synthetic",
            clock,
            logSink: () => {},
          }),
        });
  const store = createInMemoryOperationStore({
    account,
    instanceHash: provider.instanceHash,
    clock,
  });
  for (const id of [31, 32])
    writeStoryRoleEvidence(
      store.cache,
      { id, product: 42 },
      { maintainer: "design" },
      now,
    );
  return {
    provider,
    store,
    config: structuredClone(config),
    clock,
    advance: () => {
      now += 4_000;
    },
    writes: () =>
      "upstreamWriteCount" in provider &&
      typeof provider.upstreamWriteCount === "function"
        ? Number(provider.upstreamWriteCount())
        : events.length,
    patchTaskCreate: (
      patch:
        | ((body: Record<string, unknown>) => Record<string, unknown>)
        | undefined,
    ) => {
      taskCreatePatch = patch;
    },
  };
}
