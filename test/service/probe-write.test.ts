import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/adapters/cli/run-cli.ts";
import { runProbeWrite } from "../../src/services/probe-write.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const account = "probe_directory_identity";
const alternate = "probe_other_identity";
const password = "probe-test-password-secret";
const token = "probe-test-session-secret";
const env = {
  ZENTAO_BASE_URL: "http://probe.invalid/zentao",
  ZENTAO_ACCOUNT: account,
  ZENTAO_PASSWORD: password,
};
const clock = () => 1_800_000_000_000;
const runtime = { env, homeDir: tmpdir(), clock, logSink: vi.fn() };

const directoryUser = (value: string, deleted = false) => ({
  id: value === account ? 1 : 2,
  account: value,
  realname: "私有姓名测试",
  dept: 0,
  role: "dev",
  deleted,
  password,
});

interface FakeStory {
  id: number;
  product: number;
  type: "story";
  title: string;
  status: string;
  module: number;
  plan: number;
  pri: number;
  version: number;
  verify: string;
  category: string;
  feedbackBy: string;
  assignedTo: string;
  spec: string;
  keywords?: string;
  openedBy: string;
  openedDate: string;
  actions: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
    extra?: string;
  }[];
}

type Entry = { method: string; path: string; body?: Record<string, unknown> };

function fakeZentao(
  options: {
    sources?: string[];
    module?: number;
    planStatus?: string;
    planDeleted?: boolean;
    users?: ReturnType<typeof directoryUser>[];
    uncertainCreate?: boolean;
    missingId?: boolean;
    badFirstDetail?: boolean;
    commentUnsupported?: boolean;
    activateUnsupported?: boolean;
    closeUnsupported?: boolean;
    includeOtherStory?: boolean;
    fixtureSecret?: boolean;
    unrelatedReceiptId?: boolean;
    normalizeSpec?: (spec: string) => string;
    executionProducts?: number[];
    projectProducts?: number[];
    linkStatus?: number;
    prelinkedExecution?: boolean;
    requirementProduct?: number;
    unreportedTasks?: boolean;
    omitTaskList?: boolean;
    childParent?: number;
    batchReceiptId?: number;
    v1TaskCloseNoop?: boolean;
    issue12?: boolean;
    unlinkRejected?: boolean;
    taskCloseRejected?: boolean;
  } = {},
) {
  const entries: Entry[] = [];
  const stories = new Map<number, FakeStory>();
  const tasks = new Map<number, Record<string, unknown>>();
  const taskDefaults = {
    isParent: false,
    mode: "",
    estimate: 0,
    consumed: 0,
    left: 0,
  };
  const executionStories = new Set<number>();
  const storyLinks = new Map<number, number[]>();
  const requirementLinks = new Map<number, number[]>();
  const moduleId = options.module ?? (options.issue12 ? 564 : 11);
  const planId = options.issue12 ? 771 : 33;
  const projectId = options.issue12 ? 314 : 50;
  const executionId = options.issue12 ? 315 : 60;
  const requirementId = options.issue12 ? 4878 : 99;
  if (options.issue12) storyLinks.set(requirementId, [889]);
  let failDetailOnce = options.badFirstDetail;
  const date = "2027-01-15 16:00:00";
  const makeStory = (id: number, input: Record<string, unknown> = {}) => ({
    id,
    product: Number(input.product ?? 29),
    type: "story" as const,
    title: String(input.title ?? "synthetic"),
    status: "draft",
    module: Number(input.module ?? moduleId),
    plan: Number(input.plan ?? 0),
    pri: Number(input.pri ?? 3),
    version: 1,
    verify: String(input.verify ?? ""),
    category: String(input.category ?? "feature"),
    feedbackBy: String(input.feedbackBy ?? ""),
    assignedTo: String(input.assignedTo ?? account),
    spec: String(input.spec ?? ""),
    openedBy: account,
    openedDate: date,
    actions: [],
  });
  if (options.includeOtherStory)
    stories.set(91, makeStory(91, { product: 42 }));
  if (options.unrelatedReceiptId) stories.set(90, makeStory(90));

  const respond = (body: unknown, status = 200) =>
    Response.json(body, { status });
  const sender = vi.fn<typeof fetch>(async (resource, init) => {
    const url = new URL(String(resource));
    const path = url.pathname.replace(/^\/zentao/u, "");
    const method = init?.method ?? "GET";
    const body: Record<string, unknown> | undefined =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    entries.push({ method, path: path + url.search, body });
    expect(url.origin).toBe("http://probe.invalid");
    expect(init?.redirect).toBe("error");
    if (path === "/api.php/v1/tokens") return respond({ token }, 201);
    expect(new Headers(init?.headers).get("Token")).toBe(token);
    if (path === "/index.php")
      return respond({ version: "22.6", URAndSR: true });
    if (path === "/api.php/v1/user")
      return respond({ profile: directoryUser(account) });
    if (path === "/api.php/v1/requiredFields")
      return respond({
        story: {
          create: options.sources ?? [
            "title",
            "module",
            "verify",
            "spec",
            "assignedTo",
          ],
        },
        task: { create: [], finish: [], batchcreate: [] },
        bug: { create: [] },
      });
    if (path === "/api.php/v2/users") {
      const users = options.users ?? [
        directoryUser(account),
        directoryUser(alternate),
      ];
      return respond({ users, total: users.length });
    }
    if (path === "/api.php/v1/products/29")
      return respond({
        id: 29,
        moduleOptionMenu: [{ id: moduleId, name: "/Synthetic" }],
        projects: 0,
        executions: 0,
      });
    if (path === "/api.php/v1/products/29/plans")
      return respond({
        plans: [
          {
            id: planId,
            product: 29,
            parent: -1,
            title: "Synthetic",
            status: options.planStatus ?? "wait",
            begin: "2027-01-01",
            end: "2027-04-01",
            deleted: options.planDeleted ?? false,
          },
        ],
        total: 1,
      });
    if (path === "/api.php/v1/products/29/projects")
      return respond({
        projects: options.executionProducts
          ? [
              {
                id: projectId,
                multiple: "1",
                status: "doing",
                products: options.projectProducts ?? [29],
              },
            ]
          : [],
        total: options.executionProducts ? 1 : 0,
      });
    const execution = {
      id: executionId,
      project: projectId,
      status: "doing",
      products: options.executionProducts,
    };
    if (path === `/api.php/v1/projects/${projectId}/executions`)
      return respond({ executions: [execution], total: 1 });
    if (path === `/api.php/v1/executions/${executionId}`)
      return respond(execution);
    if (
      path === `/api.php/v1/executions/${executionId}/stories` ||
      path === "/api.php/v2/execution/linkStory"
    ) {
      if (method === "GET")
        return respond({
          stories: [...executionStories].map((id) => stories.get(id)),
          total: executionStories.size,
        });
      if (options.linkStatus) return respond({}, options.linkStatus);
      if (path.includes("/v2/"))
        expect(url.searchParams.get("objectID")).toBe(String(executionId));
      for (const id of body?.stories as number[]) {
        expect(stories.get(id)?.status).toBe("active");
        executionStories.add(id);
      }
      return respond(
        {},
        path.includes("/v1/") ? (options.linkStatus ?? 201) : 200,
      );
    }
    if (
      path === `/api.php/v1/executions/${executionId}/tasks` &&
      method === "GET"
    )
      return options.omitTaskList
        ? respond({ tasks: [], total: 0 })
        : respond({ tasks: [...tasks.values()], total: tasks.size });
    if (
      path === `/api.php/v1/executions/${executionId}/tasks` &&
      method === "POST"
    ) {
      expect(executionStories.has(Number(body?.story))).toBe(true);
      expect(body).toMatchObject({
        execution: executionId,
        module: moduleId,
        type: "devel",
        assignedTo: account,
        pri: 3,
        estStarted: "2027-01-15",
        deadline: "2027-01-15",
        desc: expect.stringContaining("bzt:stage=dev"),
      });
      const rawDesc = String(body?.desc ?? "");
      tasks.set(70, {
        ...taskDefaults,
        ...body,
        desc: options.normalizeSpec?.(rawDesc) ?? rawDesc,
        id: 70,
        parent: 0,
        status: "wait",
        openedBy: account,
      });
      return respond(options.unreportedTasks ? {} : { id: 70, token }, 201);
    }
    if (path === "/api.php/v2/task/batchCreate") {
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        executionID: String(executionId),
        moduleID: String(moduleId),
        taskID: "70",
      });
      const [task] = (body?.name as string[]).map((_, i) =>
        Object.fromEntries(
          Object.entries(body ?? {}).map(([key, values]) => [
            key,
            (values as unknown[])[i],
          ]),
        ),
      );
      const rawChildDesc = String(task?.desc ?? "");
      tasks.set(71, {
        ...taskDefaults,
        ...task,
        desc: options.normalizeSpec?.(rawChildDesc) ?? rawChildDesc,
        id: 71,
        execution: executionId,
        parent: options.childParent ?? 70,
        status: "wait",
        openedBy: account,
      });
      return respond({
        status: "success",
        changes: options.unreportedTasks
          ? {}
          : { objectList: [options.batchReceiptId ?? 71] },
        password,
      });
    }
    const lifecycleTask =
      /^\/api\.php\/v2\/task\/(start|pause|restart|activate|assignTo)$/u.exec(
        path,
      )?.[1];
    if (lifecycleTask && method === "POST") {
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      if (!task) return respond({}, 404);
      if (lifecycleTask === "assignTo") task.assignedTo = body?.assignedTo;
      else if (lifecycleTask === "activate") task.status = body?.status;
      else task.status = lifecycleTask === "pause" ? "pause" : "doing";
      return respond({ status: "success" });
    }
    if (
      path === "/api.php/v2/action/comment" &&
      url.searchParams.get("objectType") === "task"
    ) {
      const task = tasks.get(Number(url.searchParams.get("objectID")));
      if (!task) return respond({}, 404);
      task.actions = [
        {
          id: 12,
          actor: account,
          action: "commented",
          date,
          comment: body?.comment,
        },
      ];
      return respond({ status: "success", data: 12 });
    }
    if (path === "/api.php/v2/task/cancel" && method === "POST") {
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      if (!task) return respond({}, 404);
      task.status = "cancel";
      return respond({ status: "success", password });
    }
    if (path === "/api.php/v2/task/close" && method === "POST") {
      if (options.taskCloseRejected) return respond({}, 503);
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      if (!task) return respond({}, 404);
      if (task.status === "cancel" || task.status === "done")
        task.status = "closed";
      return respond({ status: "success", password });
    }
    if (path === "/api.php/v2/task/recordEstimate" && method === "POST") {
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      if (!task) return respond({}, 404);
      task.efforts = [{ id: 1, account, ...body }];
      task.consumed = body?.consumed;
      task.left = body?.left;
      return respond({ status: "success" });
    }
    const finish = /^\/api\.php\/v1\/tasks\/(\d+)\/finish$/u.exec(path);
    if (finish && method === "POST") {
      const task = tasks.get(Number(finish[1]));
      if (!task) return respond({}, 404);
      Object.assign(task, {
        status: "done",
        finishedBy: account,
        realStarted: body?.realStarted,
        finishedDate: body?.finishedDate,
        consumed: Number(task.consumed) + Number(body?.currentConsumed),
        left: body?.left,
      });
      return respond({ id: task.id });
    }
    const taskRoute = /^\/api\.php\/v1\/tasks\/(\d+)(\/close)?$/u.exec(path);
    if (taskRoute) {
      const task = tasks.get(Number(taskRoute[1]));
      if (!task) return respond({}, 404);
      if (method === "PUT") Object.assign(task, body);
      if (
        method === "POST" &&
        !options.v1TaskCloseNoop &&
        (task.status === "cancel" || task.status === "done")
      )
        task.status = "closed";
      return respond(task);
    }
    const requirement = {
      ...makeStory(requirementId, { product: options.requirementProduct }),
      type: "requirement",
      status: "active",
    };
    if (path === "/api.php/v2/product/browse")
      return respond({
        stories: options.requirementProduct === undefined ? [] : [requirement],
      });
    if (
      path === "/api.php/v2/story/view" ||
      path === "/api.php/v2/requirement/view"
    ) {
      const id = Number(url.searchParams.get("storyID"));
      return respond({
        story: {
          ...(id === requirementId ? requirement : stories.get(id)),
          linkStories: (storyLinks.get(id) ?? []).join(","),
          linkRequirements: (requirementLinks.get(id) ?? []).join(","),
        },
        actions: stories.get(id)?.actions ?? [],
      });
    }
    if (
      path === "/api.php/v2/story/linkStory" ||
      path === "/api.php/v2/requirement/linkStory"
    ) {
      const id = Number(url.searchParams.get("storyID"));
      const [target] = body?.stories as number[];
      storyLinks.set(id, [...(storyLinks.get(id) ?? []), Number(target)]);
      if (id !== requirementId) storyLinks.set(Number(target), [id]);
      else requirementLinks.set(Number(target), [id]);
      return respond({ status: "success", password });
    }
    if (path === "/api.php/v2/requirement/unlinkStory" && method === "POST") {
      const id = Number(url.searchParams.get("storyID"));
      const target = Number(url.searchParams.get("linkedStoryID"));
      expect(id).toBe(requirementId);
      if (options.unlinkRejected) return respond({}, 503);
      storyLinks.set(
        id,
        storyLinks.get(id)?.filter((link) => link !== target) ?? [],
      );
      requirementLinks.set(
        target,
        requirementLinks.get(target)?.filter((link) => link !== id) ?? [],
      );
      return respond({ status: "success" });
    }
    if (path === "/api.php/v1/products/29/stories")
      return respond({
        stories: [...stories.values()].filter((story) => story.product === 29),
        total: [...stories.values()].filter((story) => story.product === 29)
          .length,
      });
    if (path === "/api.php/v2/stories" && method === "POST") {
      expect(url.searchParams.get("productID")).toBe("29");
      expect(body).toMatchObject({
        product: 29,
        module: moduleId,
        modules: [moduleId],
        reviewer: [],
        status: "draft",
      });
      const story = makeStory(101 + stories.size, body);
      story.spec = options.normalizeSpec?.(story.spec) ?? story.spec;
      stories.set(story.id, story);
      if (options.prelinkedExecution) executionStories.add(story.id);
      if (options.uncertainCreate) throw new Error(token);
      return respond(
        {
          status: "success",
          ...(options.missingId
            ? {}
            : { id: options.unrelatedReceiptId ? 90 : story.id }),
          ...(options.fixtureSecret ? { token, password, account } : {}),
        },
        201,
      );
    }
    if (
      method === "POST" &&
      [
        "/api.php/v2/story/change",
        "/api.php/v2/story/review",
        "/api.php/v2/story/activate",
      ].includes(path)
    ) {
      const story = stories.get(Number(url.searchParams.get("storyID")));
      if (!story) return respond({}, 404);
      if (path.endsWith("/change")) {
        story.status = "changing";
        story.title = String(body?.title);
        story.spec = String(body?.spec);
        story.verify = String(body?.verify);
        story.version++;
      } else {
        story.status = "active";
        if (path.endsWith("/review"))
          story.actions.push({
            id: 3,
            action: "reviewed",
            actor: account,
            date,
            comment: String(body?.comment),
            extra: String(body?.result),
          });
      }
      return respond({ status: "success" });
    }
    const match = /^\/api\.php\/v1\/stories\/(\d+)(?:\/(\w+))?$/u.exec(path);
    const storyId = Number(match?.[1] ?? url.searchParams.get("objectID"));
    const action =
      match?.[2] ??
      (path === "/api.php/v2/action/comment" ? "comment" : undefined);
    const story = stories.get(storyId);
    if (!story) return respond({ password }, 404);
    if (method === "GET") {
      if (failDetailOnce) {
        failDetailOnce = false;
        return respond({ password }, 404);
      }
      return respond(story);
    }
    expect(story.product).toBe(29);
    if (action === "assign") story.assignedTo = String(body?.assignedTo);
    if (action === "close" && options.closeUnsupported) return respond({}, 404);
    if (action === "close") story.status = "closed";
    if (action === "activate" && options.activateUnsupported)
      return respond({}, 405);
    if (action === "activate") story.status = "active";
    if (method === "PUT" && body?.status === "active") story.status = "active";
    if (method === "PUT" && body?.pri !== undefined) {
      story.title = String(body.title);
      story.pri = Number(body.pri);
      story.category = String(body.category);
    }
    if (method === "PUT" && body?.keywords)
      story.keywords = String(body.keywords);
    if (method === "PUT" && body?.plan) story.plan = Number(body.plan);
    if (action === "comment") {
      if (match && options.commentUnsupported) return respond({}, 404);
      story.actions.push({
        id: 1,
        actor: account,
        action: "commented",
        date,
        comment: String(body?.comment),
      });
    }
    return respond({ id: story.id, password }, 200);
  });
  vi.stubGlobal("fetch", sender);
  return {
    entries,
    stories,
    tasks,
    storyLinks,
    sends: (contains: string) =>
      entries.filter(
        ({ method, path }) => method !== "GET" && path.includes(contains),
      ),
  };
}

afterEach(() => vi.unstubAllGlobals());

it("B-04 #29 新增字段和子任务候选显式单项探查，回读后仅关闭本次对象", async () => {
  const zen = fakeZentao({ executionProducts: [29], includeOtherStory: true });
  const story = await phaseA("story.edit.fields");
  expect(story.attempts).toContainEqual(
    expect.objectContaining({
      capability: "story.edit.fields",
      status: "confirmed",
    }),
  );
  expect(story.cleanup).toEqual([
    expect.objectContaining({ status: "confirmed" }),
  ]);
  expect(zen.stories.get(91)?.status).toBe("draft");

  const tasks = await phaseA("task.create.subtask");
  expect(tasks.attempts).toContainEqual(
    expect.objectContaining({
      capability: "task.create.subtask",
      status: "confirmed",
      taskId: 71,
    }),
  );
  expect(zen.sends("/task/batchCreate")).toHaveLength(1);
  expect(
    tasks.cleanup
      .filter(({ taskId }) => taskId !== undefined)
      .map(({ taskId }) => taskId),
  ).toEqual([71, 70]);
  expect(tasks.cleanup.every(({ status }) => status === "confirmed")).toBe(
    true,
  );
});

it("B-04 任务单独取消只作用于当次创建的父任务，不触碰业务迭代", async () => {
  const zen = fakeZentao({ executionProducts: [29] });
  const result = await phaseA("task.cancel");
  expect(result.attempts).toContainEqual(
    expect.objectContaining({
      capability: "task.cancel",
      status: "confirmed",
      taskId: 70,
    }),
  );
  expect(zen.tasks.get(70)?.status).toBe("closed");
  expect(zen.sends("/task/batchCreate")).toHaveLength(0);
  const cross = fakeZentao({ executionProducts: [29, 42] });
  expect(await phaseA("task.cancel")).toMatchObject({ ok: false });
  expect(cross.sends("/task/cancel")).toHaveLength(0);
});

it.each([
  "story.change",
  "story.reopen",
  "task.edit",
  "task.assign",
  "task.start",
  "task.pause",
  "task.restart",
  "task.activate",
  "task.comment",
])("B-04 显式候选 %s 的合成回读与清理", async (capability) => {
  const zen = fakeZentao({ executionProducts: [29], includeOtherStory: true });
  const result = await phaseA(capability);
  expect(result.attempts).toContainEqual(
    expect.objectContaining({ capability, status: "confirmed" }),
  );
  expect(result.cleanup.every(({ status }) => status === "confirmed")).toBe(
    true,
  );
  expect(
    [...zen.tasks.values()].every(({ status }) => status === "closed"),
  ).toBe(true);
  expect(zen.stories.get(91)?.status).toBe("draft");
});

it("B-04 人工审核、工时或完成缺少本人输入时不送出写入", async () => {
  const zen = fakeZentao({ executionProducts: [29] });
  expect(await phaseA("story.review")).toMatchObject({
    attempts: [{ capability: "story.review", status: "not_executed" }],
  });
  expect(await phaseA("task.recordEffort")).toMatchObject({
    attempts: [{ capability: "task.recordEffort", status: "not_executed" }],
  });
  expect(await phaseA("task.finish")).toMatchObject({
    ok: false,
  });
  expect(
    zen.entries.filter(
      ({ method }) => method !== "GET" && method !== undefined,
    ),
  ).toEqual([]);
});

function phaseA(capability?: string, out?: string) {
  return runProbeWrite({
    ...runtime,
    cli: {
      action: "write",
      product: "29",
      capability,
      all: capability === undefined,
      assignee: alternate,
      out,
    },
  });
}

async function makeIssue12Home() {
  const homeDir = await mkdtemp(join(tmpdir(), "bzt-issue12-"));
  const directory = join(homeDir, ".better-zentao");
  await mkdir(directory);
  const binding = createHash("sha256")
    .update("http://probe.invalid/zentao/")
    .update("\0")
    .update(account)
    .digest("base64url");
  await writeFile(join(directory, "probe-issue-12-identity.sha256"), binding);
  return homeDir;
}

describe("Issue #12 单一 #29 台账", () => {
  const defaults = {
    action: "write",
    issue12: true,
    product: "29",
    assignee: alternate,
  } as const;

  it.each(["missing", "different", "account"] as const)(
    "没有匹配的独立实例与账号绑定时零外部请求：%s",
    async (kind) => {
      const homeDir = await makeIssue12Home();
      const zen = fakeZentao({ issue12: true, executionProducts: [29] });
      try {
        const candidateEnv = { ...env };
        if (kind === "missing")
          await rm(
            join(homeDir, ".better-zentao", "probe-issue-12-identity.sha256"),
          );
        if (kind === "different")
          candidateEnv.ZENTAO_BASE_URL = "http://other.invalid/zentao";
        if (kind === "account") candidateEnv.ZENTAO_ACCOUNT = alternate;
        const result = await runProbeWrite({
          ...runtime,
          env: candidateEnv,
          homeDir,
          cli: { ...defaults, dryRun: true },
        });
        expect(zen.entries).toHaveLength(0);
        expect(result).toMatchObject({
          ok: false,
          error: expect.stringContaining("绑定"),
        });
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("重复预演只读固定范围，告知实跑后已登记的台账", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      requirementProduct: 29,
    });
    const homeDir = await makeIssue12Home();
    const stdout = vi.fn();
    const runtimeCli = {
      ...runtime,
      homeDir,
      nodeVersion: "24.11.0",
      stdout,
      stderr: vi.fn(),
    };
    const args = [
      "probe",
      "write",
      "--issue-12",
      "--product",
      "29",
      "--assignee",
      alternate,
    ];
    const preview = [
      ...args,
      "--dry-run",
      "--requirement",
      "4878",
      "--manual-facts",
    ];
    try {
      expect(await runCli(preview, runtimeCli)).toBe(0);
      expect(await runCli(preview, runtimeCli)).toBe(0);
      expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({
        preview: {
          version: "22.6",
          alreadyRecorded: false,
          requirementId: 4878,
          manualFacts: true,
        },
      });
      expect(
        zen.entries.filter(
          ({ method, path }) =>
            method !== "GET" && path !== "/api.php/v1/tokens",
        ),
      ).toEqual([]);
      await expect(
        readFile(join(homeDir, ".better-zentao", "probe-issue-12.jsonl")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(await runCli(args, runtimeCli)).toBe(0);
      expect(await runCli(preview, runtimeCli)).toBe(0);
      expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({
        preview: { alreadyRecorded: true },
      });
      expect(await runCli(args, runtimeCli)).toBe(1);
      expect(zen.sends("/v2/stories")).toHaveLength(2);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["--manual-facts", "--requirement=99"])(
    "拒绝无人终端或错用 UR %s",
    async (option) => {
      const zen = fakeZentao({ issue12: true, executionProducts: [29] });
      const stdout = vi.fn();
      expect(
        await runCli(
          ["probe", "write", "--issue-12", "--product", "29", option],
          {
            ...runtime,
            stdout,
            stderr: vi.fn(),
            nodeVersion: "24.11.0",
          },
        ),
      ).toBe(2);
      expect(zen.entries).toEqual([]);
      expect(stdout).not.toHaveBeenCalled();
    },
  );

  it("预演从落盘身份反查遗留任务，不发送收尾或创建请求", async () => {
    const options = {
      issue12: true,
      executionProducts: [29],
      taskCloseRejected: true,
      omitTaskList: false,
    };
    const zen = fakeZentao(options);
    const homeDir = await makeIssue12Home();
    try {
      const run = await runProbeWrite({ ...runtime, homeDir, cli: defaults });
      expect(run.ok).toBe(false);
      const journal = join(homeDir, ".better-zentao", "probe-issue-12.jsonl");
      const rows = (await readFile(journal, "utf8")).trimEnd().split("\n");
      // 恢复同样适用于中断在最终汇总之前的旧台账。
      const legacy = rows
        .filter((line) => !line.startsWith('{"event":"result"'))
        .map((line) => line.replace(/,"reservation":"[^"]*"/u, ""));
      await writeFile(journal, legacy.join("\n") + "\n");
      options.omitTaskList = true;
      const before = zen.entries.length;
      const review = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, dryRun: true },
      });
      expect(review.preview?.recovery).toMatchObject({
        reference: run.reference,
        incomplete: true,
        objects: expect.arrayContaining([
          { kind: "task", id: 70, status: "cancel" },
          { kind: "task", id: 71, status: "cancel" },
        ]),
      });
      // 回执指向的对象漂移时，不允许列表中的同名副本替代它。
      const child = zen.tasks.get(71);
      if (!child) throw new Error("缺少合成子任务");
      zen.tasks.set(72, { ...child, id: 72 });
      zen.tasks.set(71, { ...child, parent: 900 });
      options.omitTaskList = false;
      const drift = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, dryRun: true },
      });
      expect(drift.preview?.recovery?.objects).toContainEqual(
        expect.objectContaining({ kind: "task", status: "unknown" }),
      );
      expect(drift.preview?.recovery?.objects).not.toContainEqual(
        expect.objectContaining({ id: 72 }),
      );
      expect(
        zen.entries
          .slice(before)
          .filter(
            ({ method, path }) =>
              method !== "GET" && path !== "/api.php/v1/tokens",
          ),
      ).toEqual([]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("复用固定对象，逐项回读，只关不删并跳过未确认的 UR 与人工事实", async () => {
    const zen = fakeZentao({ issue12: true, executionProducts: [29] });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(zen.sends("/v2/stories")).toHaveLength(2);
      expect(zen.sends("/executions/315/tasks")).toHaveLength(1);
      expect(zen.sends("/v2/task/batchCreate")).toHaveLength(1);
      expect(zen.sends("/api.php/v2/product/browse")).toHaveLength(0);
      expect(
        zen.entries.some(
          ({ method, path }) =>
            method === "DELETE" || path.includes("/requirement/"),
        ),
      ).toBe(false);
      expect(result.attempts).toEqual(
        expect.arrayContaining([
          ...[
            "story.edit.fields",
            "story.change",
            "story.reopen",
            "task.start",
            "task.pause",
            "task.restart",
            "task.cancel",
            "task.activate",
            "task.edit",
            "task.assign",
            "task.comment",
          ].map((capability) =>
            expect.objectContaining({ capability, status: "confirmed" }),
          ),
          ...[
            "story.review",
            "task.recordEffort",
            "task.finish",
            "requirement.linkStory",
          ].map((capability) =>
            expect.objectContaining({
              capability,
              status: "not_executed",
              skipped: true,
            }),
          ),
        ]),
      );
      expect(zen.sends("/story/review")).toHaveLength(0);
      expect(zen.sends("/task/recordEstimate")).toHaveLength(0);
      expect(zen.sends("/finish")).toHaveLength(0);
      expect(
        [...zen.stories.values()].every(({ status }) => status === "closed"),
      ).toBe(true);
      expect(
        [...zen.tasks.values()].every(({ status }) => status === "closed"),
      ).toBe(true);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("响应不明且重启时换 BZT_HOME 仍不能重新建需求或任务", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      uncertainCreate: true,
    });
    const homeDir = await makeIssue12Home();
    try {
      const first = await runProbeWrite({ ...runtime, homeDir, cli: defaults });
      expect(first.attempts).toContainEqual(
        expect.objectContaining({
          capability: "story.create",
          status: "unknown",
        }),
      );
      expect(
        await runProbeWrite({
          ...runtime,
          homeDir,
          env: { ...env, BZT_HOME: join(homeDir, "override") },
          cli: defaults,
        }),
      ).toMatchObject({ ok: false });
      expect(zen.sends("/v2/stories")).toHaveLength(1);
      expect(zen.sends("/executions/315/tasks")).toHaveLength(0);
      expect(first.cleanup).toContainEqual(
        expect.objectContaining({
          capability: "story.close",
          status: "confirmed",
        }),
      );
      const journal = await readFile(
        join(homeDir, ".better-zentao", "probe-issue-12.jsonl"),
        "utf8",
      );
      expect(journal).toContain(first.reference);
      expect(journal).toContain('"status":"unknown"');
      expect(journal).toContain('"status":"confirmed"');
      assertNoSensitiveData(journal, [
        password,
        account,
        token,
        env.ZENTAO_BASE_URL,
      ]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "只关联和撤销固定 UR 的本轮一条边，失败留回执 %s",
    async (unlinkRejected) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        requirementProduct: 29,
        unlinkRejected,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, requirement: "4878" },
        });
        const linked = zen.sends("/requirement/linkStory");
        expect(linked).toHaveLength(1);
        expect(linked[0]?.path).toBe(
          "/api.php/v2/requirement/linkStory?storyID=4878",
        );
        const storyId = (linked[0]?.body?.stories as number[])[0];
        expect(zen.sends("/requirement/unlinkStory")).toHaveLength(1);
        expect(zen.sends("/requirement/unlinkStory")[0]?.path).toContain(
          `storyID=4878&linkedStoryID=${storyId}`,
        );
        expect(zen.storyLinks.get(4878)).toEqual(
          unlinkRejected ? [889, storyId] : [889],
        );
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "requirement.linkStory",
            status: "confirmed",
          }),
        );
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            capability: "requirement.unlinkStory",
            status: unlinkRejected ? "unknown" : "confirmed",
          }),
        );
        expect(result.ok).toBe(!unlinkRejected);
        const recovery = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, dryRun: true },
        });
        expect(recovery.preview?.recovery?.links).toEqual([
          expect.objectContaining({
            storyId,
            requirementId: 4878,
            status: unlinkRejected ? "linked" : "absent",
          }),
        ]);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "只发送终端录入并逐项确认的审核与实际工时 %s",
    async (confirm) => {
      const zen = fakeZentao({ issue12: true, executionProducts: [29] });
      const homeDir = await makeIssue12Home();
      const review = { result: "pass", comment: "本轮人工录入的审核意见" };
      const effort = {
        date: "2027-01-15",
        consumed: 1.5,
        left: 0.5,
        work: "本轮实际工作",
      };
      const finish = {
        realStarted: "2027-01-15 14:00:00",
        finishedDate: "2027-01-15 16:00:00",
        currentConsumed: 0.5,
        left: 0,
      };
      const confirmation = vi.fn(async () => confirm);
      const out = join(homeDir, "evidence");
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          manual: {
            read: async (action) =>
              ({
                "story.review": review,
                "task.recordEffort": effort,
                "task.finish": finish,
              })[action],
            confirm: confirmation,
          },
          cli: { ...defaults, manualFacts: true, out },
        });
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
        expect(confirmation).toHaveBeenCalledTimes(3);
        expect(zen.sends("/story/review").map(({ body }) => body)).toEqual(
          confirm ? [review] : [],
        );
        expect(
          zen.sends("/task/recordEstimate").map(({ body }) => body),
        ).toEqual(confirm ? [effort] : []);
        expect(zen.sends("/finish").map(({ body }) => body)).toEqual(
          confirm ? [finish] : [],
        );
        for (const action of [
          "story.review",
          "task.recordEffort",
          "task.finish",
        ])
          expect(result.attempts).toContainEqual(
            expect.objectContaining({
              capability: action,
              status: confirm ? "confirmed" : "not_executed",
            }),
          );
        const journal = await readFile(
          join(homeDir, ".better-zentao", "probe-issue-12.jsonl"),
          "utf8",
        );
        expect(journal).not.toContain(review.comment);
        expect(journal).not.toContain(effort.work);
        const fixtures = await readdir(out);
        if (confirm)
          expect(fixtures.some((file) => file.startsWith("task-close."))).toBe(
            false,
          );
        for (const file of fixtures) {
          const contents = await readFile(join(out, file), "utf8");
          expect(contents).not.toContain(review.comment);
          expect(contents).not.toContain(effort.work);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );
});

describe("WP-30 Phase A", () => {
  it("串行探通所有配方、复读子任务及父任务关闭，落盘夹具通过 S01", async () => {
    const zen = fakeZentao({
      executionProducts: [29],
      requirementProduct: 29,
      fixtureSecret: true,
    });
    const out = await mkdtemp(join(tmpdir(), "bzt-wp30-"));
    try {
      const result = await phaseA(undefined, out);
      expect(result.ok).toBe(true);
      for (const capability of [
        "story.create.plan",
        "story.edit",
        "story.linkExecution",
        "story.linkStory",
        "task.create",
        "task.close",
      ]) {
        expect(result.attempts).toContainEqual(
          expect.objectContaining({ capability, status: "confirmed" }),
        );
      }
      expect(zen.sends("/api.php/v1/tasks/").map(({ path }) => path)).toEqual([
        "/api.php/v1/tasks/71/close",
        "/api.php/v1/tasks/70/close",
      ]);
      for (const [id, task] of zen.tasks) {
        expect(task.status).toBe("closed");
        const closed = zen.entries.findIndex(
          ({ path }) => path === `/api.php/v1/tasks/${id}/close`,
        );
        expect(zen.entries.slice(closed + 1)).toContainEqual(
          expect.objectContaining({
            method: "GET",
            path: `/api.php/v1/tasks/${id}`,
          }),
        );
      }
      expect(
        [...zen.stories.values()].every(({ status }) => status === "closed"),
      ).toBe(true);
      const putBody = zen.entries.find(({ method }) => method === "PUT")?.body;
      expect(putBody).toMatchObject({
        title: expect.any(String),
        keywords: expect.stringContaining("WP-05-"),
        plan: 33,
      });
      expect(putBody).not.toHaveProperty("spec");
      const files = await readdir(out);
      expect(files).toEqual(
        expect.arrayContaining([
          "task-create.70.json",
          "task-create.71.json",
          "task-cancel.70.json",
          "task-cancel.71.json",
          "task-close.70.json",
          "task-close.71.json",
        ]),
      );
      for (const file of files) {
        const fixture: unknown = JSON.parse(
          await readFile(join(out, file), "utf8"),
        );
        expect(fixture).toMatchObject({
          endpoint: expect.any(String),
          status: expect.any(Number),
          body: { request: expect.any(Object), response: expect.anything() },
        });
        assertNoSensitiveData(fixture, [
          password,
          token,
          account,
          env.ZENTAO_BASE_URL,
        ]);
      }
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it("story.linkExecution 关联前先激活草稿需求并直连 v2/execution/linkStory", async () => {
    const zen = fakeZentao({ executionProducts: [29] });
    const result = await phaseA("story.linkExecution");
    expect(result.ok).toBe(true);
    expect(zen.sends("/executions/60/stories")).toHaveLength(0);
    expect(zen.sends("/execution/linkStory")).toHaveLength(1);
    const putIndex = zen.entries.findIndex(({ method }) => method === "PUT");
    const linkIndex = zen.entries.findIndex(
      ({ method, path }) =>
        method === "POST" && path.includes("/execution/linkStory"),
    );
    expect(putIndex).toBeGreaterThanOrEqual(0);
    expect(linkIndex).toBeGreaterThan(putIndex);
    expect(result.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: "story.activate",
          status: "confirmed",
        }),
        expect.objectContaining({
          capability: "story.linkExecution",
          status: "confirmed",
        }),
      ]),
    );
  });

  it("execution/linkStory 返回 503 时仅记录 unknown 不盲目重试", async () => {
    const zen = fakeZentao({ executionProducts: [29], linkStatus: 503 });
    const result = await phaseA("story.linkExecution");
    expect(result.ok).toBe(false);
    expect(zen.sends("/executions/60/stories")).toHaveLength(0);
    expect(zen.sends("/execution/linkStory")).toHaveLength(1);
    expect(result.attempts.at(-1)).toMatchObject({
      capability: "story.linkExecution",
      status: "unknown",
    });
  });

  it("execution 已包含需求时幂等跳过不再发关联请求", async () => {
    const zen = fakeZentao({
      executionProducts: [29],
      prelinkedExecution: true,
    });
    const result = await phaseA("story.linkExecution");
    expect(result.ok).toBe(true);
    expect(zen.sends("/execution/linkStory")).toHaveLength(0);
    expect(zen.sends("/executions/60/stories")).toHaveLength(0);
    expect(result.attempts.at(-1)).toMatchObject({
      capability: "story.linkExecution",
      status: "confirmed",
      skipped: true,
    });
  });

  it.each([
    { executionProducts: [29, 42] },
    { executionProducts: [29], projectProducts: [29, 42] },
    { executionProducts: [] },
    { requirementProduct: 42 },
  ])("ADR-19 跨产品或缺归属时没有业务写入 %#", async (options) => {
    const zen = fakeZentao(options);
    const result = await phaseA(
      options.requirementProduct ? "requirement.linkStory" : "task.create",
    );
    expect(result.ok).toBe(false);
    expect(
      zen.entries.filter(
        ({ method, path }) => method !== "GET" && path !== "/api.php/v1/tokens",
      ),
    ).toEqual([]);
  });

  it("常规单项命令即使有可见用户需求也不选取默认对象", async () => {
    const zen = fakeZentao({ requirementProduct: 29 });
    const result = await phaseA("requirement.linkStory");
    expect(result.attempts).toContainEqual(
      expect.objectContaining({
        capability: "requirement.linkStory",
        status: "not_executed",
        reason: expect.stringContaining("4878"),
      }),
    );
    expect(zen.entries).toEqual([]);
  });

  it("父任务创建未返回 ID 时按本次身份反查并收尾，禁止重建或继续建子任务", async () => {
    const zen = fakeZentao({ executionProducts: [29], unreportedTasks: true });
    const result = await phaseA("task.create");
    expect(result.attempts.at(-1)).toMatchObject({
      capability: "task.create",
      status: "unknown",
      taskId: 70,
    });
    expect(zen.sends("/executions/60/tasks")).toHaveLength(1);
    expect(zen.sends("/task/batchCreate")).toHaveLength(0);
    expect(zen.tasks.get(70)?.status).toBe("closed");
  });

  it("子任务回读的父编号不符时，仅报告创建结果不明并关闭两条任务", async () => {
    const zen = fakeZentao({ executionProducts: [29], childParent: 0 });
    const result = await phaseA("task.create");
    expect(result.ok).toBe(false);
    expect(result.attempts.at(-1)).toMatchObject({
      capability: "task.create",
      status: "unknown",
      taskId: 71,
    });
    expect(zen.sends("/task/batchCreate")).toHaveLength(1);
    expect(result.cleanup.slice(0, 2)).toMatchObject([
      { capability: "task.close", taskId: 71, status: "confirmed" },
      { capability: "task.close", taskId: 70, status: "confirmed" },
    ]);
  });

  it("子任务回执误指父任务时，反查子任务并保留父任务清理记录", async () => {
    const zen = fakeZentao({ executionProducts: [29], batchReceiptId: 70 });
    const result = await phaseA("task.create");
    expect(result.attempts.at(-1)).toMatchObject({
      status: "unknown",
      taskId: 71,
    });
    expect(result.cleanup.slice(0, 2)).toMatchObject([
      { capability: "task.close", taskId: 71, status: "confirmed" },
      { capability: "task.close", taskId: 70, status: "confirmed" },
    ]);
    expect(zen.sends("/task/batchCreate")).toHaveLength(1);
  });

  it.each(["story.linkStory", "task.close"])(
    "可独立运行 %s 并回读确认",
    async (capability) => {
      const zen = fakeZentao({
        executionProducts: [29],
        requirementProduct: 29,
      });
      const result = await phaseA(capability);
      expect(result.ok).toBe(true);
      expect(result.attempts.at(-1)).toMatchObject({
        capability,
        status: "confirmed",
      });
      expect(zen.sends("/task/batchCreate")).toHaveLength(0);
    },
  );

  it("task.create --visible-tag 在剥离 HTML 注释时仍确认阶段微标签，并按取消后关闭收尾", async () => {
    const zen = fakeZentao({
      executionProducts: [29],
      normalizeSpec: (text) => text.replace(/<!--[\s\S]*?-->/gu, ""),
    });
    const result = await runProbeWrite({
      ...runtime,
      cli: {
        action: "write",
        product: "29",
        capability: "task.create",
        visibleTag: true,
      },
    });
    expect(result.ok).toBe(true);
    expect(zen.sends("/task/cancel")).toHaveLength(2);
    expect(zen.sends("/api.php/v1/tasks/")).toHaveLength(2);
    expect(zen.tasks.get(70)?.status).toBe("closed");
    expect(zen.tasks.get(71)?.status).toBe("closed");
  });

  it("v1 任务关闭未改状态时回退到 v2/task/close 并回读确认", async () => {
    const zen = fakeZentao({
      executionProducts: [29],
      v1TaskCloseNoop: true,
    });
    const result = await phaseA("task.close");
    expect(result.ok).toBe(true);
    expect(zen.sends("/v2/task/cancel")).toHaveLength(1);
    expect(zen.sends("/v1/tasks/70/close")).toHaveLength(1);
    expect(zen.sends("/v2/task/close")).toHaveLength(1);
    expect(zen.tasks.get(70)?.status).toBe("closed");
  });
});

const stripRoleComment = (spec: string) =>
  spec.replace(/<!-- bzt:v1 [^<>]+ -->/gu, "");
const visibleFooter = /<p style="[^"]+">(\[bzt:v1 [^\]]+\])<\/p>/u;

describe("WP-05 #29 探查闭环", () => {
  it("注释被服务器剥离时保留原探查结果，关闭已建需求且不自动改用微标签重建", async () => {
    const zen = fakeZentao({ normalizeSpec: stripRoleComment });
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", all: true, assignee: alternate },
    });
    expect(result.attempts).toEqual([
      expect.objectContaining({
        capability: "story.create",
        status: "unknown",
        storyId: 101,
        readback: { htmlStructure: true, roleTag: false },
      }),
    ]);
    expect(zen.sends("/v2/stories")).toHaveLength(1);
    expect(zen.sends("/close")).toHaveLength(1);
    expect(zen.stories.get(101)?.status).toBe("closed");
  });

  it.each([
    "<p>$1</p>",
    '<p>\n<span style="font-size: 12px">$1</span>\n</p>',
    "<br />\n$1<br>",
  ])(
    "CLI 显式选用微标签，并在编辑回读接受服务器规范化的页脚 %s",
    async (footer) => {
      const zen = fakeZentao({
        normalizeSpec: (spec) =>
          stripRoleComment(spec).replace(visibleFooter, footer),
      });
      const cli = {
        ...runtime,
        nodeVersion: "24.11.0",
        stdout: vi.fn(),
        stderr: vi.fn(),
      };
      expect(
        await runCli(
          ["probe", "write", "story.edit", "--product", "29", "--visible-tag"],
          cli,
        ),
      ).toBe(0);
      expect(zen.sends("/v2/stories")).toHaveLength(1);
      expect(zen.sends("/v2/stories")[0]?.body?.spec).toMatch(visibleFooter);
      expect(
        zen.entries.filter((entry) => entry.method === "PUT"),
      ).toHaveLength(1);
      expect(zen.stories.get(101)?.status).toBe("closed");
      const report: unknown = JSON.parse(String(cli.stdout.mock.calls[0]?.[0]));
      expect(report).toMatchObject({
        attempts: [
          {
            capability: "story.create",
            status: "confirmed",
            readback: { htmlStructure: true, roleTag: true },
          },
          { capability: "story.edit", status: "confirmed" },
        ],
      });
    },
  );

  it.each([
    (spec: string) =>
      spec.replace(
        visibleFooter,
        (_, tag: string) => `<!-- ${tag.slice(1, -1)} -->`,
      ),
    (spec: string) =>
      spec.replace(`receiver=${account};`, `receiver=${alternate};`),
  ])("拒绝错误标签格式或内容，即使 HTML 正文仍完整", async (normalizeSpec) => {
    const zen = fakeZentao({ normalizeSpec });
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", all: true, visibleTag: true },
    });
    expect(result.attempts).toEqual([
      expect.objectContaining({
        capability: "story.create",
        status: "unknown",
        readback: { htmlStructure: true, roleTag: false },
      }),
    ]);
    expect(zen.sends("/v2/stories")).toHaveLength(1);
    expect(zen.stories.get(101)?.status).toBe("closed");
  });

  it("创建保留 HTML 标签与换行，指派覆盖同值跳过和实际改派，自动关闭所有变体并存脱敏证据", async () => {
    const zen = fakeZentao({ fixtureSecret: true });
    const dir = await mkdtemp(join(tmpdir(), "bzt-write-fixtures-"));
    try {
      const result = await runProbeWrite({
        ...runtime,
        cli: {
          action: "write",
          product: "29",
          all: true,
          assignee: alternate,
          out: dir,
        },
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true,
        scope: { moduleIds: [11], openPlanIds: [33] },
      });
      expect(result.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            capability: "story.create",
            status: "confirmed",
            readback: { htmlStructure: true, roleTag: true },
          }),
          expect.objectContaining({
            capability: "story.assign",
            status: "confirmed",
            skipped: true,
          }),
          expect.objectContaining({
            capability: "story.assign",
            status: "confirmed",
            httpStatus: 200,
          }),
          expect.objectContaining({
            capability: "story.create.plan",
            status: "confirmed",
          }),
        ]),
      );
      expect(zen.sends("/assign")).toHaveLength(1);
      expect([...zen.stories.values()].map(({ status }) => status)).toEqual([
        "closed",
        "closed",
        "closed",
        "closed",
        "closed",
        "closed",
      ]);
      const files = await readdir(dir);
      expect(files.length).toBeGreaterThan(7);
      for (const file of files) {
        const contents = await readFile(join(dir, file), "utf8");
        assertNoSensitiveData(contents, [
          account,
          alternate,
          password,
          token,
          "私有姓名测试",
          env.ZENTAO_BASE_URL,
        ]);
      }
      assertNoSensitiveData(result, [
        account,
        alternate,
        password,
        token,
        env.ZENTAO_BASE_URL,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([{ planStatus: "closed" }, { planDeleted: true }])(
    "排除关闭和删除计划 %o",
    async (options) => {
      const zen = fakeZentao(options);
      const result = await runProbeWrite({
        ...runtime,
        cli: {
          action: "write",
          product: "29",
          capability: "story.create.plan",
        },
      });
      expect(result.attempts).toEqual([
        expect.objectContaining({ status: "not_executed", fields: ["plan"] }),
      ]);
      expect(zen.sends("/v2/stories")).toHaveLength(0);
    },
  );

  it.each([[directoryUser(alternate)], [directoryUser(account, true)]])(
    "不存在及被删除的账号不得写入",
    async (user) => {
      const zen = fakeZentao({ users: [user] });
      const result = await runProbeWrite({
        ...runtime,
        cli: { action: "write", product: "29", capability: "story.create" },
      });
      expect(result.attempts).toEqual([
        expect.objectContaining({
          status: "not_executed",
          fields: ["assignedTo"],
        }),
      ]);
      expect(zen.sends("/v2/stories")).toHaveLength(0);
    },
  );

  it("必填缺项直接返回允许公开的字段，无模块则不写", async () => {
    const zen = fakeZentao({ sources: ["title", "keywords"] });
    const cli = {
      action: "write" as const,
      product: "29",
      capability: "story.create",
    };
    expect((await runProbeWrite({ ...runtime, cli })).attempts).toEqual([
      expect.objectContaining({ status: "not_executed", fields: ["keywords"] }),
    ]);
    expect(zen.sends("/v2/stories")).toHaveLength(0);
    const withoutModule = fakeZentao({ module: 0 });
    expect((await runProbeWrite({ ...runtime, cli })).attempts).toEqual([
      expect.objectContaining({ status: "not_executed", fields: ["module"] }),
    ]);
    expect(withoutModule.sends("/v2/stories")).toHaveLength(0);
  });

  it.each([
    { uncertainCreate: true },
    { missingId: true },
    { badFirstDetail: true },
  ])("不确定结果反查或保留已知 ID 并清理，创建只发一次 %o", async (options) => {
    const zen = fakeZentao(options);
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", capability: "story.create" },
    });
    expect(result.attempts[0]).toMatchObject({
      status: "unknown",
      storyId: 101,
    });
    expect(result.cleanup).toEqual([
      expect.objectContaining({ status: "confirmed", storyId: 101 }),
    ]);
    expect(zen.sends("/v2/stories")).toHaveLength(1);
    expect(zen.stories.get(101)?.status).toBe("closed");
  });

  it("候选路由只有明确未落库并读回后才回退", async () => {
    const zen = fakeZentao({
      commentUnsupported: true,
      activateUnsupported: true,
    });
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", all: true },
    });
    const mutations = zen.entries.map(
      ({ method, path }) => `${method} ${path}`,
    );
    expect(mutations).toContain(
      "POST /api.php/v2/action/comment?objectType=story&objectID=101",
    );
    expect(mutations).toContain("PUT /api.php/v1/stories/101");
    expect(result.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: "story.comment",
          status: "failed",
          httpStatus: 404,
        }),
        expect.objectContaining({
          capability: "story.comment",
          status: "confirmed",
        }),
        expect.objectContaining({
          capability: "story.activate",
          status: "failed",
          httpStatus: 405,
        }),
        expect.objectContaining({
          capability: "story.activate",
          status: "confirmed",
        }),
      ]),
    );
  });

  it("cleanup 确认需求归属才能发送，非 #29 或异常参数均不得发送", async () => {
    const zen = fakeZentao({ includeOtherStory: true });
    const cleanup = { action: "cleanup" as const, product: "29", story: "91" };
    expect((await runProbeWrite({ ...runtime, cli: cleanup })).ok).toBe(false);
    expect(zen.sends("/close")).toHaveLength(0);
    const count = zen.entries.length;
    expect(
      (await runProbeWrite({ ...runtime, cli: { ...cleanup, product: "42" } }))
        .ok,
    ).toBe(false);
    expect(zen.entries).toHaveLength(count);
  });

  it("创建回执指向同产品其他需求时只反查并关闭本次新建需求", async () => {
    const zen = fakeZentao({ unrelatedReceiptId: true });
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", capability: "story.create" },
    });
    expect(result.attempts[0]).toMatchObject({
      status: "unknown",
      storyId: 102,
    });
    expect(zen.stories.get(90)?.status).toBe("draft");
    expect(zen.stories.get(102)?.status).toBe("closed");
    expect(zen.sends("/close")).toHaveLength(1);
  });

  it("当前测试需求无法确认关闭时，不继续创建其他变体", async () => {
    const zen = fakeZentao({ closeUnsupported: true });
    const result = await runProbeWrite({
      ...runtime,
      cli: { action: "write", product: "29", all: true, assignee: alternate },
    });
    expect(result.ok).toBe(false);
    expect(result.cleanup).toEqual([
      expect.objectContaining({ status: "failed", httpStatus: 404 }),
    ]);
    expect(zen.sends("/v2/stories")).toHaveLength(1);
    expect(zen.sends("/close")).toHaveLength(1);
  });

  it("CLI 在进入网络前拒绝跨产品、重复和冲突参数", async () => {
    const zen = fakeZentao();
    const cli = {
      ...runtime,
      nodeVersion: "24.11.0",
      stdout: vi.fn(),
      stderr: vi.fn(),
    };
    for (const args of [
      ["probe", "write", "story.create", "--product", "42"],
      ["probe", "write", "story.create", "--all", "--product", "29"],
      ["probe", "write", "story.create", "--product", "42", "--product", "29"],
      ["probe", "cleanup", "--product", "29", "--story", "4e2"],
      ["probe", "write", "story.delete", "--product", "29"],
      ["probe", "write", "--all", "--product", "29", "--live"],
      [
        "probe",
        "write",
        "--all",
        "--product",
        "29",
        "--visible-tag",
        "--visible-tag",
      ],
      [
        "probe",
        "cleanup",
        "--product",
        "29",
        "--story",
        "101",
        "--visible-tag",
      ],
      ["probe", "capture", "--visible-tag"],
      ["doctor", "--visible-tag"],
    ])
      expect(await runCli(args, cli)).not.toBe(0);
    expect(zen.entries).toHaveLength(0);
  });
});
