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
    estimate: 4.25,
    changedBy: null,
    deleted: false,
    twins: "",
    parent: 0,
    isParent: 0,
    linkStories: "",
    executions: [execution],
    reviewer: [] as string[],
    plan: "",
  };
  const peer = { ...row, id: 32, title: "配对需求", status: "active" };
  const relations = new Map<number, number[]>();
  const actions: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment?: string;
    extra?: string;
    history?: { field: string; old: string; new: string }[];
  }[] = [];
  const events: string[] = [];
  const listTaskProduct: { product?: number | null } = {};
  const taskRow = {
    ...task,
    ...seed?.tasks?.find(({ id }) => id === task.id),
    team: [],
    children: [],
    actions: [],
  };
  const taskRequests: { path: string; body: unknown }[] = [];
  const effortRows: Record<string, unknown>[] = [];
  let effortReadFailureAfter: number | undefined;
  let workScope: {
    executionStatus?: string;
    projectStatus?: string;
    programStatus?: string;
  } = {};
  let taskEditFactFault = false;
  let taskWritePatch: Record<string, unknown> = {};
  let taskCancelPatch: Record<string, unknown> = {};
  let reviewHistoryExtra: string | undefined;
  let storyWritePatch: Record<string, unknown> = {};
  let reviewerOptions: Record<string, string> = { manager: "主管" };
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
        if (path === "/api.php/v2/story/submitReview") {
          if (method === "GET")
            return Response.json({
              story: row,
              reviewers: reviewerOptions,
              needReview: "",
              actions,
            });
          const { reviewer } = JSON.parse(String(init?.body)) as {
            reviewer: string[];
          };
          Object.assign(
            row,
            { status: "reviewing", reviewer },
            storyWritePatch,
          );
          actions.push({
            id: 101,
            actor: account,
            action: "submitReview",
            date: "2026-11-24 12:00:00",
            history: [{ field: "status", old: "draft", new: "reviewing" }],
          });
          return Response.json({ status: "success" });
        }
        if (path === "/api.php/v2/story/review") {
          if (method === "GET")
            return Response.json({
              story: row,
              reviewers: Object.fromEntries(
                row.reviewer.map((name) => [name, ""]),
              ),
              isLastOne: row.reviewer.length === 1,
              fields: {
                result: { options: { pass: "通过", clarify: "有待明确" } },
                reviewedDate: { required: false },
                assignedTo: { default: row.assignedTo },
                pri: { default: row.pri },
                estimate: { default: row.estimate },
              },
            });
          const { result, comment } = JSON.parse(String(init?.body)) as {
            result: "pass" | "clarify";
            comment: string;
          };
          Object.assign(
            row,
            {
              status:
                result === "pass"
                  ? "active"
                  : row.changedBy
                    ? "changing"
                    : "draft",
              stage: result === "pass" ? "wait" : "",
            },
            storyWritePatch,
          );
          actions.push({
            id: 101,
            actor: account,
            action: "Reviewed",
            date: "2026-11-24 12:00:00",
            comment,
            extra:
              reviewHistoryExtra ?? (result === "pass" ? "Pass" : "Clarify"),
          });
          return Response.json({ status: "success" });
        }
        if (method === "POST" && path === "/api.php/v2/story/linkStory") {
          relations.set(31, [32]);
          relations.set(32, [31]);
          return Response.json({ status: "success" });
        }
        if (method === "POST" && path === "/api.php/v2/task/cancel") {
          const body: unknown = JSON.parse(String(init?.body));
          taskRequests.push({ path: path + url.search, body });
          Object.assign(
            taskRow,
            {
              status: "cancel",
              assignedTo: taskRow.openedBy,
              finishedBy: null,
              canceledBy: account,
              canceledDate: "2026-11-24 12:00:00",
            },
            taskCancelPatch,
          );
          return Response.json({ status: "success" });
        }
        if (method === "POST" && path === "/api.php/v2/task/close") {
          const body: unknown = JSON.parse(String(init?.body));
          taskRequests.push({ path: path + url.search, body });
          const { status, assignedTo } = taskRow;
          Object.assign(
            taskRow,
            {
              status: "closed",
              assignedTo: "closed",
              closedBy: account,
              closedReason: status,
              closedDate: "2026-11-24 12:00:00",
              actions: [
                {
                  id: 101,
                  actor: account,
                  action: "Closed",
                  date: "2026-11-24 12:00:00",
                  history: [
                    { field: "status", old: status, new: "closed" },
                    { field: "assignedTo", old: assignedTo, new: "closed" },
                  ],
                },
              ],
            },
            taskWritePatch,
          );
          return Response.json({ status: "success" });
        }
        if (method === "PUT" && path === "/api.php/v1/tasks/11") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          taskRequests.push({ path, body });
          Object.assign(taskRow, body, {
            realStarted: taskEditFactFault ? "2026-11-24 11:00:00" : null,
            left:
              typeof body.estimate === "number" && body.estimate > 0
                ? body.estimate
                : taskRow.left,
          });
          return Response.json({ id: task.id });
        }
        if (
          method === "POST" &&
          (path === "/api.php/v1/tasks/11/start" ||
            path === "/api.php/v1/tasks/11/restart" ||
            path === "/api.php/v2/task/activate" ||
            path === "/api.php/v2/task/pause")
        ) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<
            string,
            unknown
          >;
          taskRequests.push({ path, body });
          if (path.endsWith("/pause")) {
            Object.assign(taskRow, { status: "pause" });
          } else if (path.endsWith("/activate")) {
            Object.assign(taskRow, body, { finishedDate: null });
          } else {
            Object.assign(taskRow, body, { status: "doing" }, taskWritePatch);
          }
          return path.startsWith("/api.php/v1")
            ? Response.json({ id: task.id })
            : Response.json({ status: "success" });
        }
        if (path === "/api.php/v1/tasks/11/estimate") {
          if (method === "GET")
            return effortReadFailureAfter !== undefined &&
              effortRows.length > effortReadFailureAfter
              ? Response.json({}, { status: 503 })
              : Response.json({
                  effort: Object.fromEntries(
                    effortRows.map((row) => [row.id, row]),
                  ),
                });
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            date: [string];
            consumed: [number];
            left: [number];
            work: [string];
          };
          taskRequests.push({ path, body });
          const [consumed] = body.consumed;
          const [left] = body.left;
          effortRows.push({
            id: 100 + effortRows.length,
            objectID: task.id,
            objectType: "task",
            account,
            date: body.date[0],
            consumed,
            left,
            work: body.work[0],
          });
          Object.assign(taskRow, {
            consumed: Number((Number(taskRow.consumed) + consumed).toFixed(2)),
            left,
            // The embedded representation cannot verify the operation if /estimate fails.
            efforts: effortRows,
          });
          return Response.json({ id: task.id });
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
          ...(createdTask
            ? { "/api.php/v1/tasks/21/estimate": { effort: [] } }
            : {}),
          "/api.php/v1/executions/7": {
            ...execution,
            ...seed?.executions?.find(({ id }) => id === execution.id),
            status: workScope.executionStatus ?? execution.status,
          },
          "/api.php/v1/executions": { executions: [execution] },
          "/api.php/v1/executions/7/tasks": {
            tasks: [
              { ...taskRow, ...listTaskProduct },
              ...(createdTask ? [createdTask] : []),
            ],
            total: createdTask ? 2 : 1,
          },
          "/api.php/v2/project/view": {
            project: {
              id: 8,
              status: workScope.projectStatus ?? "doing",
              multiple: true,
              products: [42],
              parent: workScope.programStatus === undefined ? 0 : 44,
              path: workScope.programStatus === undefined ? ",8," : ",44,8,",
            },
          },
          ...(workScope.programStatus === undefined
            ? {}
            : {
                "/api.php/v1/programs/44": {
                  id: 44,
                  parent: 0,
                  status: workScope.programStatus,
                },
              }),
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
    setNativeStoryTwins: (twins: string) => {
      row.twins = twins;
    },
    updateNativeStory: (patch: Record<string, unknown>) =>
      Object.assign(row, patch),
    patchNativeStoryWrite: (patch: Record<string, unknown>) => {
      storyWritePatch = patch;
    },
    updateNativeReviewers: (reviewers: Record<string, string>) => {
      reviewerOptions = reviewers;
    },
    setReviewHistoryExtra: (extra: string) => {
      reviewHistoryExtra = extra;
    },
    nativeTaskWrites: () => taskRequests,
    patchNativeTaskCancel: (patch: Record<string, unknown>) => {
      taskCancelPatch = patch;
    },
    patchNativeTaskWrite: (patch: Record<string, unknown>) => {
      taskWritePatch = patch;
    },
    updateNativeTask: (patch: Record<string, unknown>) =>
      Object.assign(taskRow, patch),
    setListedTaskProduct: (product: number | null) => {
      listTaskProduct.product = product;
    },
    updateNativeTaskScope: (scope: typeof workScope) => {
      workScope = scope;
    },
    corruptNativeEditFacts: () => {
      taskEditFactFault = true;
    },
    updateNativeEffortVisibility: (visible: boolean) => {
      effortReadFailureAfter = visible ? undefined : effortRows.length;
    },
    addNativeEffort: (row: Record<string, unknown>) =>
      effortRows.push({
        ...row,
        objectID: task.id,
        objectType: "task",
        account,
      }),
    patchTaskCreate: (
      patch:
        | ((body: Record<string, unknown>) => Record<string, unknown>)
        | undefined,
    ) => {
      taskCreatePatch = patch;
    },
  };
}
