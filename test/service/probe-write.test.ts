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
import { z } from "zod";
import { runCli } from "../../src/adapters/cli/run-cli.ts";
import * as nativeProbeScope from "../../src/api/internal/probe-scope.ts";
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
const assertNativeStatistics =
  nativeProbeScope.assertProbeStatisticsEnumeration;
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
  closedReason?: string;
  actions: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
    extra?: string;
    history?: { field: string; old: string; new: string }[];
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
    executionType?: "sprint" | "kanban";
    omitBatchMenu?: boolean;
    statsAuthority?: boolean;
    editResetsStart?: boolean;
    linkStatus?: number;
    prelinkedExecution?: boolean;
    requirementProduct?: number;
    omitRequirementRelations?: boolean;
    unreportedTasks?: boolean;
    omitTaskList?: boolean;
    childParent?: number;
    batchReceiptId?: number;
    parentConsumed?: number;
    extraChildAfterSplit?: boolean;
    taskScopeStatus?:
      "execution-wait" | "project-wait" | "program-wait" | "program-doing";
    taskStatsScope?:
      | "sibling"
      | "missing-total"
      | "incomplete"
      | "missing-path"
      | "late-sibling";
    omitLifecycleChildren?: boolean;
    v1TaskCloseNoop?: boolean;
    issue12?: boolean;
    executionTeam?: string[];
    nativeReview?: "ready" | "twin" | "wrong-history" | "exempt" | "self";
    driftForm?: "change" | "submitReview" | "review";
    changePreservedFields?: boolean;
    requireReviewDate?: boolean;
    nativeChange?:
      "ready" | "no-reviewer" | "twin" | "drift" | "approved-review";
    storyLinkEvidence?: "drift" | "unlink-fault";
    unlinkRejected?: boolean;
    requirementLinkEvidence?:
      | "one-sided"
      | "failed-after-write"
      | "link-drift"
      | "unlink-drift"
      | "sender-drift"
      | "other-kind-drift";
    taskCloseRejected?: boolean;
    taskCloseIdentityDrift?: boolean;
    cleanupAncestorDrift?: "before-cancel" | "after-cancel";
    ambiguousTaskCreate?: boolean;
    storyCloseScope?: "twin" | "child" | "parent" | "missing";
    storyScopeAfter?: "plan" | "activation" | "finish";
    nativePutLinks?: "linked" | "missing" | "grouped" | "empty-array";
    cleanupDescendants?: "foreign" | "grandchild" | "incomplete" | "reopened";
    doneClose?:
      | "ready"
      | "blocker"
      | "bad-readback"
      | "wrong-reason"
      | "factless"
      | "wrong-finisher"
      | "missing-effort";
    validationBlocker?: boolean;
    validationParentsDrift?: boolean;
    validationChildrenOmitted?: boolean;
    validationRiskMissingTotal?: boolean;
  } = {},
) {
  // Positive substitutes model an isolated native project. The ACL regression exercises
  // the production guard unchanged, even though the visible catalog says total=1.
  vi.spyOn(
    nativeProbeScope,
    "assertProbeStatisticsEnumeration",
  ).mockImplementation(
    options.statsAuthority === false ? assertNativeStatistics : () => {},
  );
  const entries: Entry[] = [];
  const stories = new Map<number, FakeStory>();
  const tasks = new Map<number, Record<string, unknown>>();
  const efforts = new Map<number, Record<string, unknown>[]>();
  function addEffort(
    taskId: number,
    date: string,
    consumed: number,
    left: number,
    work: string,
  ) {
    const rows = efforts.get(taskId) ?? [];
    rows.push({
      id: rows.length + 1,
      objectID: taskId,
      objectType: "task",
      account,
      date,
      consumed,
      left,
      work,
      deleted: false,
    });
    efforts.set(taskId, rows);
  }
  const taskDefaults = {
    isParent: false,
    mode: "",
    fromBug: 0,
    realStarted: null,
    finishedBy: null,
    finishedDate: null,
    closedDate: null,
    canceledBy: null,
    canceledDate: null,
    closedBy: null,
    estimate: 0,
    consumed: 0,
    left: 0,
  };
  const executionStories = new Set<number>();
  const storyLinks = new Map<number, number[]>();
  const requirementLinks = new Map<number, number[]>();
  let postLinkRequirementReads = 0;
  let descendantsChanged = false;
  let nativePairReads = 0;
  const nativeReviewers = new Map<number, string[]>();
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
    ...(options.nativeChange ? { lastEditedDate: date } : {}),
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
    const lateForm =
      options.driftForm !== undefined &&
      path === "/api.php/v2/story/" + options.driftForm &&
      method === "GET" &&
      entries.filter(
        (entry) => entry.path === path + url.search && entry.method === "GET",
      ).length >= 2;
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
    if (path === "/api.php/v1/products/29/bugs") {
      const bugs =
        options.doneClose === "blocker" || options.validationBlocker
          ? [
              {
                id: 95,
                product: 29,
                story: 101,
                title: "待处理的严重缺陷",
                severity: 2,
                status: "active",
              },
            ]
          : [];
      return respond({
        bugs,
        total: options.validationRiskMissingTotal ? undefined : bugs.length,
      });
    }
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
    const programParent = options.taskScopeStatus?.startsWith("program-")
      ? 44
      : 0;
    const execution = {
      id: executionId,
      project: projectId,
      status: options.taskScopeStatus === "execution-wait" ? "wait" : "doing",
      type: options.executionType ?? "sprint",
      products: options.executionProducts,
      teamMembers: options.executionTeam ?? [account, alternate],
      path:
        options.taskStatsScope === "missing-path"
          ? undefined
          : `,${programParent ? `${programParent},` : ""}${projectId},${executionId},`,
    };
    if (
      path === "/api.php/v2/project/view" &&
      url.searchParams.get("projectID") === String(projectId)
    ) {
      const parent = programParent;
      return respond({
        project: {
          id: projectId,
          multiple: true,
          parent,
          status:
            options.taskScopeStatus === "project-wait" ||
            (options.validationParentsDrift && tasks.get(71)?.status === "done")
              ? "wait"
              : "doing",
          path: parent ? `,${parent},${projectId},` : `,${projectId},`,
        },
      });
    }
    if (
      path === "/api.php/v1/programs/44" &&
      options.taskScopeStatus?.startsWith("program-")
    )
      return respond({
        id: 44,
        parent: 0,
        status: options.taskScopeStatus === "program-wait" ? "wait" : "doing",
      });
    if (path === `/api.php/v1/projects/${projectId}/executions`) {
      const started = [...tasks.values()].some(
        ({ realStarted }) => !!realStarted,
      );
      const sibling =
        options.taskStatsScope === "sibling" ||
        (options.taskStatsScope === "late-sibling" && started);
      return respond({
        executions: sibling
          ? [execution, { ...execution, id: executionId + 1, status: "closed" }]
          : [execution],
        total:
          options.taskStatsScope === "missing-total"
            ? undefined
            : sibling ||
                (options.taskStatsScope === "incomplete" &&
                  url.searchParams.get("status") === "all")
              ? 2
              : 1,
      });
    }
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
    ) {
      return options.omitTaskList
        ? respond({ tasks: [], total: 0 })
        : respond({ tasks: [...tasks.values()], total: tasks.size });
    }
    if (
      path === `/api.php/v1/executions/${executionId}/tasks` &&
      method === "POST"
    ) {
      const optionalPhase = body?.type === "test";
      const id = optionalPhase
        ? String(body?.name).startsWith("【测试】")
          ? 72
          : 73
        : 70;
      expect(executionStories.has(Number(body?.story))).toBe(true);
      expect(body).toMatchObject({
        execution: executionId,
        module: moduleId,
        type: optionalPhase ? "test" : "devel",
        assignedTo: account,
        pri: 3,
        estStarted: "2027-01-15",
        deadline: "2027-01-15",
        desc: expect.stringContaining("bzt:stage="),
      });
      const rawDesc = String(body?.desc ?? "");
      tasks.set(id, {
        ...taskDefaults,
        ...body,
        desc: options.normalizeSpec?.(rawDesc) ?? rawDesc,
        id,
        project: projectId,
        parent: 0,
        left: body?.estimate,
        consumed: options.parentConsumed ?? 0,
        status: "wait",
        openedBy: account,
      });
      if (options.ambiguousTaskCreate) {
        tasks.set(150, { ...tasks.get(id), id: 150 });
        return respond({}, 201);
      }
      return respond(options.unreportedTasks ? {} : { id, token }, 201);
    }
    if (path === "/api.php/v2/task/batchCreate") {
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        executionID: String(executionId),
        moduleID: String(moduleId),
        taskID: "70",
      });
      expect(body).toMatchObject({ level: [0], isParent: [0] });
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
        project: projectId,
        execution: executionId,
        parent: options.childParent ?? 70,
        status: "wait",
        left: task?.estimate,
        openedBy: account,
      });
      if (options.extraChildAfterSplit)
        tasks.set(72, { ...tasks.get(71), id: 72, name: "合成额外子任务" });
      if (options.cleanupAncestorDrift === "before-cancel") {
        const ancestor = tasks.get(70);
        if (ancestor) ancestor.story = 995;
      }
      return respond({
        status: "success",
        changes: options.unreportedTasks
          ? {}
          : { objectList: [options.batchReceiptId ?? 71] },
        password,
      });
    }
    const lifecycleTask =
      /^\/api\.php\/v2\/task\/(pause|activate|assignTo)$/u.exec(path)?.[1];
    if (lifecycleTask && method === "POST") {
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      if (!task) return respond({}, 404);
      if (lifecycleTask === "assignTo") {
        expect(url.searchParams.get("executionID")).toBe(String(executionId));
        task.assignedTo = body?.assignedTo;
      } else if (lifecycleTask === "activate") {
        expect(body).toMatchObject({ left: task.left, assignedTo: account });
        task.status = body?.status;
      } else {
        expect(body).toEqual({ comment: "" });
        task.status = "pause";
      }
      return respond({ status: "success" });
    }
    const start = /^\/api\.php\/v1\/tasks\/(\d+)\/(start|restart)$/u.exec(path);
    if (start && method === "POST") {
      const task = tasks.get(Number(start[1]));
      if (!task) return respond({}, 404);
      expect(task.status).toBe(start[2] === "start" ? "wait" : "pause");
      expect(body).toMatchObject({
        assignedTo: account,
        consumed: task.consumed,
        left: task.left,
      });
      Object.assign(task, { realStarted: body?.realStarted, status: "doing" });
      return respond({ id: task.id });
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
      if (task.id === 71 && options.cleanupAncestorDrift === "after-cancel") {
        const ancestor = tasks.get(70);
        if (ancestor) ancestor.story = 995;
      }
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
    const estimate = /^\/api\.php\/v1\/tasks\/(\d+)\/estimate$/u.exec(path);
    if (estimate) {
      const id = Number(estimate[1]);
      const task = tasks.get(id);
      if (!task) return respond({}, 404);
      if (method === "GET")
        return respond({
          effort: Object.fromEntries(
            (efforts.get(id) ?? []).map((row) => [String(row.id), row]),
          ),
        });
      const value = z
        .object({
          date: z.tuple([z.string()]),
          consumed: z.tuple([z.number()]),
          left: z.tuple([z.number()]),
          work: z.tuple([z.string()]),
        })
        .parse(body);
      addEffort(
        id,
        value.date[0],
        value.consumed[0],
        value.left[0],
        value.work[0],
      );
      task.consumed = Number(task.consumed) + value.consumed[0];
      task.left = value.left[0];
      return respond({ id });
    }
    const finish = /^\/api\.php\/v1\/tasks\/(\d+)\/finish$/u.exec(path);
    if (finish && method === "POST") {
      const id = Number(finish[1]);
      const task = tasks.get(id);
      if (!task) return respond({}, 404);
      const consumed = Number(body?.currentConsumed);
      if (consumed > 0)
        addEffort(id, String(body?.finishedDate).slice(0, 10), consumed, 0, "");
      Object.assign(task, {
        status: "done",
        finishedBy: account,
        realStarted: String(body?.realStarted).slice(0, 16) + ":00",
        finishedDate: body?.finishedDate,
        consumed: Number(task.consumed) + consumed,
        left: 0,
      });
      if (options.doneClose && id === 71) {
        for (const [stageTaskId, name] of [
          [900, "【测试】阶段"],
          [901, "【验收】阶段"],
        ] as const) {
          const finisher = stageTaskId === 900 ? alternate : account;
          const hasFacts = options.doneClose !== "factless";
          // 合成替身把既有阶段证据同时投影到需求和任务回读。
          tasks.set(stageTaskId, {
            ...taskDefaults,
            id: stageTaskId,
            name,
            product: 29,
            project: projectId,
            execution: executionId,
            module: moduleId,
            story: task.story,
            parent: 0,
            status: "done",
            type: "devel",
            openedBy: alternate,
            assignedTo: finisher,
            finishedBy: hasFacts
              ? options.doneClose === "wrong-finisher"
                ? "synthetic_unrelated"
                : finisher
              : null,
            realStarted: hasFacts ? "2027-01-15 14:00:00" : null,
            finishedDate: hasFacts ? "2027-01-15 15:00:00" : null,
            consumed: hasFacts ? 0.5 : 0,
            estStarted: null,
            deadline: null,
          });
          if (hasFacts && options.doneClose !== "missing-effort") {
            addEffort(stageTaskId, "2027-01-15", 0.5, 0, "合成阶段核验");
            const evidence = efforts.get(stageTaskId)?.[0];
            if (evidence) evidence.account = finisher;
          }
        }
      }
      return respond({ id: task.id });
    }
    const taskRoute = /^\/api\.php\/v1\/tasks\/(\d+)(\/close)?$/u.exec(path);
    if (taskRoute) {
      const task = tasks.get(Number(taskRoute[1]));
      if (!task) return respond({}, 404);
      if (
        method === "GET" &&
        task.id === 70 &&
        options.cleanupDescendants &&
        !descendantsChanged &&
        tasks.get(71)?.status === "closed"
      ) {
        descendantsChanged = true;
        const child = tasks.get(71);
        if (child && options.cleanupDescendants === "reopened")
          child.status = "doing";
        if (
          child &&
          (options.cleanupDescendants === "foreign" ||
            options.cleanupDescendants === "grandchild")
        )
          tasks.set(81, {
            ...child,
            id: 81,
            name: "非本轮任务",
            openedBy: alternate,
            status: "wait",
            parent: options.cleanupDescendants === "foreign" ? 70 : 71,
          });
      }
      if (
        method === "GET" &&
        task.id === 71 &&
        task.status === "cancel" &&
        options.taskCloseIdentityDrift &&
        entries
          .slice(
            entries.findLastIndex(
              ({ method, path }) =>
                method === "POST" &&
                path === "/api.php/v2/task/cancel?taskID=71",
            ) + 1,
          )
          .some(({ path }) =>
            path.startsWith(`/api.php/v1/executions/${executionId}/tasks`),
          )
      ) {
        stories.set(991, makeStory(991));
        Object.assign(task, { story: 991, parent: 992 });
      }
      if (method === "PUT") {
        Object.assign(task, body);
        if (options.editResetsStart) task.realStarted = null;
      }
      if (
        method === "POST" &&
        !options.v1TaskCloseNoop &&
        (task.status === "cancel" || task.status === "done")
      )
        task.status = "closed";
      const children = [...tasks.values()]
        .filter((child) => child.parent === task.id)
        .map((child) => ({
          ...child,
          isParent: [...tasks.values()].some(
            (other) => other.parent === child.id,
          ),
        }));
      const incomplete =
        task.id === 70 &&
        (options.omitLifecycleChildren ||
          (options.validationChildrenOmitted &&
            tasks.get(71)?.status === "done") ||
          (descendantsChanged && options.cleanupDescendants === "incomplete"));
      const path =
        Number(task.parent) > 0
          ? `,${task.parent},${task.id},`
          : `,${task.id},`;
      return respond({
        ...task,
        operateMenu: options.omitBatchMenu
          ? ["edit", "close"]
          : ["batchCreate", "edit", "close"],
        path,
        isParent: children.length > 0,
        ...(incomplete ? {} : { children }),
      });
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
      path === "/api.php/v2/story/change" &&
      method === "GET" &&
      options.nativeChange
    ) {
      const story = stories.get(Number(url.searchParams.get("storyID")));
      if (!story) return respond({}, 404);
      return respond({
        story: {
          ...story,
          twins:
            options.nativeChange === "twin" ||
            (lateForm && !options.changePreservedFields)
              ? "951"
              : "",
          color:
            lateForm && options.changePreservedFields ? "#338844" : "#336699",
          lastEditedDate:
            options.nativeChange === "drift" ? "2027-01-15 16:00:01" : date,
        },
        forceReview: true,
        needReview: false,
        fields: {
          reviewer: {
            default:
              options.nativeChange === "no-reviewer" ||
              (options.nativeChange === "approved-review" &&
                !story.actions.some(
                  (entry) =>
                    entry.action === "reviewed" && entry.extra === "pass",
                ))
                ? []
                : [account],
            options: { [account]: "专项测试账号" },
          },
          color: {
            default:
              lateForm && options.changePreservedFields ? "#338844" : "#336699",
          },
          comment: { required: false },
        },
      });
    }
    if (
      path === "/api.php/v2/story/review" &&
      method === "GET" &&
      options.nativeReview === "self"
    ) {
      const id = Number(url.searchParams.get("storyID"));
      const story = stories.get(id);
      if (!story) return respond({}, 404);
      return respond({
        story: {
          ...story,
          parent: 0,
          twins: lateForm && !options.changePreservedFields ? "951" : "",
          changedBy: "",
          pri: lateForm && options.changePreservedFields ? 2 : 3,
          estimate: 0,
        },
        reviewers: { [account]: "" },
        isLastOne: true,
        fields: {
          result: {
            options: { pass: "通过", clarify: "有待明确", reject: "拒绝" },
          },
          reviewedDate: { required: options.requireReviewDate ?? false },
          assignedTo: { default: account },
          estimate: { default: 0 },
          pri: { default: lateForm && options.changePreservedFields ? 2 : 3 },
        },
      });
    }
    if (path === "/api.php/v2/story/submitReview" && options.nativeReview) {
      const id = Number(url.searchParams.get("storyID"));
      const story = stories.get(id);
      if (!story) return respond({}, 404);
      const reviewer = options.nativeReview === "self" ? account : alternate;
      if (method === "POST") {
        expect(body).toEqual({ reviewer: [reviewer] });
        expect(story.status).toBe("draft");
        story.status = "reviewing";
        nativeReviewers.set(id, [reviewer]);
        story.actions.push({
          id: 100,
          actor: options.nativeReview === "wrong-history" ? alternate : account,
          action: "submitReview",
          date,
          comment: "",
          history: [{ field: "status", old: "draft", new: "reviewing" }],
        });
        return respond({ result: "success" });
      }
      return respond({
        story: {
          ...story,
          twins:
            options.nativeReview === "twin" ||
            (lateForm && id === 103 && !options.changePreservedFields)
              ? "951"
              : "",
          reviewer: nativeReviewers.get(id) ?? [],
        },
        reviewers:
          lateForm && id === 103 && options.changePreservedFields
            ? {}
            : { [reviewer]: "具备专项权限的测试审核人" },
        needReview:
          options.nativeReview === "exempt" ? "checked='checked'" : "",
        actions: story.actions,
      });
    }
    if (
      path === "/api.php/v2/story/linkStory" &&
      url.searchParams.get("type") === "remove"
    ) {
      expect(method).toBe("POST");
      expect(body).toEqual({});
      const id = Number(url.searchParams.get("storyID"));
      const target = Number(url.searchParams.get("linkedStoryID"));
      if (options.storyLinkEvidence === "unlink-fault") return respond({}, 503);
      expect(stories.has(id) && stories.has(target)).toBe(true);
      storyLinks.set(
        id,
        (storyLinks.get(id) ?? []).filter((link) => link !== target),
      );
      storyLinks.set(
        target,
        (storyLinks.get(target) ?? []).filter((link) => link !== id),
      );
      return respond({ result: "success" });
    }
    if (
      path === "/api.php/v2/story/view" ||
      path === "/api.php/v2/requirement/view"
    ) {
      const id = Number(url.searchParams.get("storyID"));
      if (id === requirementId && (storyLinks.get(id)?.length ?? 0) > 1) {
        postLinkRequirementReads++;
        if (
          (options.requirementLinkEvidence === "unlink-drift" &&
            postLinkRequirementReads === 2) ||
          (options.requirementLinkEvidence === "sender-drift" &&
            postLinkRequirementReads === 3)
        )
          storyLinks.set(id, [...(storyLinks.get(id) ?? []), 890]);
      }
      if (
        options.storyLinkEvidence === "drift" &&
        id !== requirementId &&
        (storyLinks.get(id)?.length ?? 0) > 0 &&
        ++nativePairReads === 3
      ) {
        storyLinks.set(id, [...(storyLinks.get(id) ?? []), 950]);
      }
      const closeScope =
        id === 101 &&
        (!options.storyScopeAfter ||
          (options.storyScopeAfter === "activation" &&
            stories.get(id)?.status === "active") ||
          (options.storyScopeAfter === "plan" &&
            stories.get(id)?.plan === 771) ||
          (options.storyScopeAfter === "finish" &&
            entries.some(
              ({ method, path }) =>
                method === "POST" && path === "/api.php/v1/tasks/71/finish",
            )))
          ? options.storyCloseScope
          : undefined;
      return respond({
        story: {
          ...(id === requirementId ? requirement : stories.get(id)),
          ...(id === 101 && options.nativePutLinks === "missing"
            ? {}
            : {
                linkStories:
                  id === 101 && options.nativePutLinks === "linked"
                    ? "995"
                    : id === 101 && options.nativePutLinks === "empty-array"
                      ? []
                      : (storyLinks.get(id) ?? []).join(","),
              }),
          linkRequirements: (requirementLinks.get(id) ?? []).join(","),
          ...(closeScope === "missing"
            ? {}
            : {
                parent: closeScope === "parent" ? 995 : 0,
                isParent: closeScope === "child" ? "1" : "0",
                children: closeScope === "child" ? [{ id: 995 }] : [],
                twins: closeScope === "twin" ? "995" : "",
              }),
        },
        actions: stories.get(id)?.actions ?? [],
        ...(id === requirementId && options.omitRequirementRelations
          ? {}
          : {
              relations:
                id === 101 && options.nativePutLinks === "grouped"
                  ? { story: { "995": { id: 995, title: "合成关联需求" } } }
                  : [],
            }),
      });
    }
    if (
      (path === "/api.php/v2/story/linkStory" ||
        path === "/api.php/v2/requirement/linkStory") &&
      url.searchParams.get("type") !== "remove"
    ) {
      const id = Number(url.searchParams.get("storyID"));
      const [target] = body?.stories as number[];
      storyLinks.set(id, [...(storyLinks.get(id) ?? []), Number(target)]);
      if (id !== requirementId) storyLinks.set(Number(target), [id]);
      else if (options.requirementLinkEvidence !== "one-sided")
        requirementLinks.set(Number(target), [id]);
      if (
        id === requirementId &&
        options.requirementLinkEvidence === "link-drift"
      )
        storyLinks.set(id, [...(storyLinks.get(id) ?? []), 890]);
      if (
        id === requirementId &&
        options.requirementLinkEvidence === "other-kind-drift"
      )
        storyLinks.set(Number(target), [891]);
      if (
        id === requirementId &&
        options.requirementLinkEvidence === "failed-after-write"
      )
        throw new Error(token);
      return respond({ status: "success", password });
    }
    if (
      path === "/api.php/v2/requirement/linkStory" &&
      url.searchParams.get("type") === "remove" &&
      method === "POST"
    ) {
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
        if (options.nativeChange) {
          expect(body).toMatchObject({
            status: "changing",
            reviewer: [account],
            color: "#336699",
            lastEditedDate: date,
          });
          expect(body).not.toHaveProperty("needNotReview");
          story.actions.push({
            id: 102,
            actor: account,
            action: "changed",
            date,
            comment: "",
          });
        }
        story.status = "changing";
        story.title = String(body?.title);
        story.spec = String(body?.spec);
        story.verify = String(body?.verify);
        story.version++;
      } else {
        story.status = "active";
        if (path.endsWith("/review")) {
          story.actions.push({
            id: 101,
            action: "reviewed",
            actor: account,
            date,
            comment: String(body?.comment),
            extra: String(body?.result),
          });
        }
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
      return respond({
        ...story,
        executions: executionStories.has(story.id)
          ? [{ id: executionId, name: "专项执行", project: projectId }]
          : [],
        tasks: [...tasks.values()].filter((task) => task.story === story.id),
        bugs: [],
      });
    }
    expect(story.product).toBe(29);
    if (action === "assign") story.assignedTo = String(body?.assignedTo);
    if (action === "close" && options.closeUnsupported) return respond({}, 404);
    if (action === "close") {
      if (body?.closedReason === "done" && options.doneClose === "bad-readback")
        return respond({ id: story.id });
      story.status = "closed";
      story.closedReason =
        body?.closedReason === "done" && options.doneClose === "wrong-reason"
          ? "cancel"
          : String(body?.closedReason);
    }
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
  "task.activate",
  "task.comment",
])("B-04 显式候选 %s 的合成回读与清理", async (capability) => {
  const zen = fakeZentao({
    executionProducts: [29],
    includeOtherStory: true,
    ...(capability === "story.change" ? { nativeChange: "ready" } : {}),
  });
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

it("B-04 人工审核、开始、工时或完成缺少本人输入时不送出写入", async () => {
  const zen = fakeZentao({ executionProducts: [29] });
  expect(await phaseA("story.review")).toMatchObject({
    attempts: [{ capability: "story.review", status: "not_executed" }],
  });
  expect(await phaseA("task.start")).toMatchObject({
    attempts: [{ capability: "task.start", status: "not_executed" }],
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

it.each(["task.pause", "task.restart"])(
  "%s 跳过缺少开始事实的前置状态",
  async (capability) => {
    const zen = fakeZentao({ executionProducts: [29] });
    const result = await phaseA(capability);
    expect(result.attempts).toContainEqual(
      expect.objectContaining({ capability, status: "not_executed" }),
    );
    expect(zen.sends("/start")).toHaveLength(0);
    expect(zen.sends("/pause")).toHaveLength(0);
    expect(zen.sends("/restart")).toHaveLength(0);
  },
);

it.each([
  { parentConsumed: 1, expected: "not_executed", count: 0 },
  { omitLifecycleChildren: true, expected: "not_executed", count: 0 },
  { extraChildAfterSplit: true, expected: "unknown", count: 1 },
] as const)(
  "L4 要求完整的原生叶子证据和精确的一条新子任务 $expected",
  async ({ expected, count, ...options }) => {
    const zen = fakeZentao({ executionProducts: [29], ...options });
    const result = await phaseA("task.create.subtask");
    expect(result.attempts).toContainEqual(
      expect.objectContaining({
        capability: "task.create.subtask",
        status: expected,
      }),
    );
    expect(zen.sends("/task/batchCreate")).toHaveLength(count);
  },
);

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

  it.each([true, false])(
    "仅指定任务接收人时，按执行成员改派且保留原需求指派和审核范围：成员 %s",
    async (member) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        executionTeam: member ? [account, alternate] : [account],
        nativeReview: "ready",
      });
      const homeDir = await makeIssue12Home();
      const stdout = vi.fn();
      const probePrompt = vi.fn(async (prompt: string) => {
        if (prompt.includes("#29 story.submitReview")) return "录入";
        if (prompt.includes("请选择该需求原生审核人账号")) return alternate;
        return "";
      });
      try {
        await runCli(
          [
            "probe",
            "write",
            "--product",
            "29",
            "--issue-12",
            "--task-assignee",
            alternate,
            "--manual-facts",
          ],
          {
            ...runtime,
            homeDir,
            nodeVersion: "24.11.0",
            stdout,
            stderr: vi.fn(),
            probePrompt,
          },
        );
        expect(stdout).toHaveBeenCalledOnce();
        const report = JSON.parse(String(stdout.mock.lastCall?.[0]));
        expect(report.attempts).toContainEqual(
          expect.objectContaining({
            capability: "task.assign",
            status: member ? "confirmed" : "not_executed",
          }),
        );
        expect(
          zen.sends("/task/assignTo").map(({ body }) => body?.assignedTo),
        ).toEqual(member ? [alternate] : []);
        expect(
          zen.entries.filter(
            ({ method, body, path }) =>
              method !== "GET" &&
              body?.assignedTo === alternate &&
              !path.includes("/task/assignTo"),
          ),
        ).toEqual([]);
        expect(report.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.submitReview",
            status: "not_executed",
            reason: expect.stringContaining("已经指定的测试账号"),
          }),
        );
        expect(zen.sends("/story/submitReview")).toHaveLength(0);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["--all", "--task-assignee", alternate],
    ["--issue-12", "--task-assignee", alternate, "--assignee", alternate],
    ["--issue-12", "--task-assignee", " "],
  ])("拒绝不明确的专项任务接收人参数 %j", async (...flags) => {
    const zen = fakeZentao({ issue12: true });
    expect(
      await runCli(["probe", "write", "--product", "29", ...flags], {
        ...runtime,
        nodeVersion: "24.11.0",
        stdout: vi.fn(),
        stderr: vi.fn(),
      }),
    ).toBe(2);
    expect(zen.entries).toHaveLength(0);
  });

  it("只在明确审核人、本轮无孪生草稿与双 SR 的确切边上执行送审和撤销", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      nativeReview: "ready",
    });
    const homeDir = await makeIssue12Home();
    const read = vi.fn(async (action: string) =>
      action === "story.submitReview" ? { reviewer: alternate } : undefined,
    );
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, manualFacts: true },
        manual: {
          read,
          confirm: async ({ action }) => action === "story.submitReview",
        },
      });
      expect(result.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            capability: "story.submitReview",
            status: "confirmed",
            storyId: 103,
          }),
          expect.objectContaining({
            capability: "story.reopen",
            status: "confirmed",
            storyId: 102,
          }),
        ]),
      );
      expect(result.cleanup).toContainEqual(
        expect.objectContaining({
          capability: "story.unlinkStory",
          status: "confirmed",
        }),
      );
      const submitted = zen.sends("/story/submitReview");
      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.body).toEqual({ reviewer: [alternate] });
      expect(zen.sends("type=remove")).toHaveLength(1);
      expect(zen.sends("/v2/stories")).toHaveLength(3);
      expect(result.cleanup).toContainEqual(
        expect.objectContaining({
          capability: "story.close",
          status: "confirmed",
          storyId: 103,
        }),
      );
      const journal = await readFile(
        join(homeDir, ".better-zentao", "probe-issue-12.jsonl"),
        "utf8",
      );
      expect(journal).toContain('"capability":"story.submitReview"');
      expect(journal).toContain('"capability":"story.unlinkStory"');
      expect(journal).not.toContain(alternate);
      const preview = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, dryRun: true },
      });
      expect(preview.preview?.recovery?.storyLinks).toEqual([
        expect.objectContaining({
          storyId: 101,
          peerStoryId: 102,
          status: "absent",
        }),
      ]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "有本人待审和可保留配置时才登记人工审结：需另填日期 %s",
    async (requireReviewDate) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        nativeReview: "self",
        nativeChange: "approved-review",
        requireReviewDate,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, manualFacts: true },
          manual: {
            read: async (
              action,
            ): Promise<
              Readonly<Record<string, string | number>> | undefined
            > => {
              if (action === "story.submitReview") return { reviewer: account };
              if (action === "story.review")
                return { result: "pass", comment: "本人核对意见" };
              return undefined;
            },
            confirm: async () => true,
          },
        });
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.review",
            storyId: 103,
            status: requireReviewDate ? "not_executed" : "confirmed",
          }),
        );
        expect(zen.sends("/story/review").map(({ body }) => body)).toEqual(
          requireReviewDate
            ? []
            : [
                {
                  result: "pass",
                  comment: "本人核对意见",
                  assignedTo: account,
                  estimate: 0,
                  pri: 3,
                },
              ],
        );
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.reopen",
            storyId: 102,
            status: "confirmed",
          }),
        );
        if (requireReviewDate)
          expect(zen.sends("/story/change")).toHaveLength(0);
        else {
          expect(result.attempts).toContainEqual(
            expect.objectContaining({
              capability: "story.change",
              storyId: 103,
              status: "confirmed",
            }),
          );
          expect(zen.sends("/story/change").map(({ path }) => path)).toEqual([
            "/api.php/v2/story/change?storyID=103",
          ]);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["ready", "no-reviewer", "twin", "drift"] as const)(
    "备用评审配置、无孪生和版本时间证据保护原生变更：%s",
    async (nativeChange) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        nativeChange,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        const positive = nativeChange === "ready";
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.change",
            status: positive ? "confirmed" : "not_executed",
          }),
        );
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.review",
            status: "not_executed",
            skipped: true,
          }),
        );
        expect(zen.sends("/story/change")).toHaveLength(positive ? 1 : 0);
        expect(zen.sends("/story/review")).toHaveLength(0);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["twin", "wrong-history", "exempt"] as const)(
    "没有同轮限定、需要评审的配置或原生送审历史时不能报送审确认：%s",
    async (nativeReview) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        nativeReview,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, manualFacts: true },
          manual: {
            read: async (action) =>
              String(action) === "story.submitReview"
                ? { reviewer: alternate }
                : undefined,
            confirm: async () => true,
          },
        });
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.submitReview",
            status:
              nativeReview === "wrong-history" ? "unknown" : "not_executed",
          }),
        );
        expect(zen.sends("/story/submitReview")).toHaveLength(
          nativeReview === "wrong-history" ? 1 : 0,
        );
        expect(zen.sends("/v2/stories")).toHaveLength(
          nativeReview === "wrong-history" ? 3 : 2,
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["drift", "unlink-fault"] as const)(
    "双 SR 关系漂移或撤销结果不明时保留证据，避免重复派发：%s",
    async (storyLinkEvidence) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        storyLinkEvidence,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            capability: "story.unlinkStory",
            status: storyLinkEvidence === "drift" ? "not_executed" : "unknown",
            ...(storyLinkEvidence === "drift" && {
              skipped: true,
              reason: expect.stringContaining("双向关联与本轮记录不一致"),
            }),
          }),
        );
        expect(result.ok).toBe(false);
        expect(zen.sends("type=remove")).toHaveLength(
          storyLinkEvidence === "drift" ? 0 : 1,
        );
        expect(zen.sends("/v2/stories")).toHaveLength(2);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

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
          plannedAtMost: { stories: 3, tasks: expect.any(Number) },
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

  it.each(["--manual-facts", "--complete-validation", "--requirement=99"])(
    "拒绝缺少人工录入条件或错用 UR %s",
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
          { kind: "task", id: 70, status: "wait" },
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
            "story.reopen",
            "task.cancel",
            "task.activate",
            "task.edit",
            "task.assign",
            "task.comment",
          ].map((capability) =>
            expect.objectContaining({ capability, status: "confirmed" }),
          ),
          ...[
            "story.change",
            "story.review",
            "task.start",
            "task.pause",
            "task.restart",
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
      expect(zen.sends("/tasks/71/start")).toHaveLength(0);
      expect(zen.sends("/tasks/71/estimate")).toHaveLength(0);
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
        const linked = zen
          .sends("/requirement/linkStory")
          .filter(({ path }) => !path.includes("type=remove"));
        expect(linked).toHaveLength(1);
        expect(linked[0]?.path).toBe(
          "/api.php/v2/requirement/linkStory?storyID=4878",
        );
        const storyId = (linked[0]?.body?.stories as number[])[0];
        expect(
          zen.sends("/requirement/linkStory?storyID=4878&type=remove"),
        ).toHaveLength(1);
        expect(
          zen.sends("/requirement/linkStory?storyID=4878&type=remove")[0]?.path,
        ).toContain(`storyID=4878&type=remove&linkedStoryID=${storyId}`);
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
        expect(result.ok, JSON.stringify(result)).toBe(!unlinkRejected);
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

  it.each([
    "one-sided",
    "failed-after-write",
    "link-drift",
    "unlink-drift",
    "sender-drift",
    "other-kind-drift",
  ] as const)(
    "关联未完整证明或双向集合漂移时不发送撤销 %s",
    async (requirementLinkEvidence) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        requirementProduct: 29,
        requirementLinkEvidence,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, requirement: "4878" },
        });
        expect(
          zen
            .sends("/requirement/linkStory?storyID=4878")
            .filter(({ path }) => !path.includes("type=remove")),
        ).toHaveLength(1);
        expect(
          zen.sends("/requirement/linkStory?storyID=4878&type=remove"),
        ).toHaveLength(0);
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            capability: "requirement.unlinkStory",
            status: "not_executed",
            storyId: 101,
            requirementId: 4878,
          }),
        );
        const review = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, dryRun: true },
        });
        expect(review.preview?.recovery?.links).toEqual([
          expect.objectContaining({
            status: "unknown",
            storyId: 101,
            requirementId: 4878,
          }),
        ]);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    {
      mode: "approved",
      phaseTasks: 2,
      doneWrites: 1,
      prompts: ["test", "acceptance"],
    },
    { mode: "wrong-owner", phaseTasks: 0, doneWrites: 0, prompts: [] },
    { mode: "declined", phaseTasks: 0, doneWrites: 0, prompts: ["test"] },
    { mode: "blocker", phaseTasks: 1, doneWrites: 0, prompts: ["test"] },
    { mode: "parents-changed", phaseTasks: 0, doneWrites: 0, prompts: [] },
    {
      mode: "version-changed",
      phaseTasks: 0,
      doneWrites: 0,
      prompts: ["test"],
    },
    { mode: "children-incomplete", phaseTasks: 0, doneWrites: 0, prompts: [] },
    {
      mode: "risk-incomplete",
      phaseTasks: 1,
      doneWrites: 0,
      prompts: ["test"],
    },
  ] as const)(
    "按需建立真实完成阶段：$mode",
    async ({ mode, phaseTasks, doneWrites, prompts }) => {
      const options = {
        issue12: true,
        executionProducts: [29],
        omitTaskList: false,
        validationBlocker: mode === "blocker",
        validationParentsDrift: mode === "parents-changed",
        validationChildrenOmitted: mode === "children-incomplete",
        validationRiskMissingTotal: mode === "risk-incomplete",
      };
      const zen = fakeZentao(options);
      const homeDir = await makeIssue12Home();
      try {
        const config = join(homeDir, "probe-team.json");
        await writeFile(
          config,
          JSON.stringify({
            products: {
              29: { name: "专项产品", state: "runtime", probeOnly: true },
            },
            modules: {
              "29:564": {
                name: "专项模块",
                testLead: mode === "wrong-owner" ? alternate : account,
              },
            },
          }),
        );
        const cli = {
          ...defaults,
          config,
          manualFacts: true,
          completeValidation: true,
        } as const;
        if (mode === "approved") {
          const stdout = vi.fn();
          expect(
            await runCli(
              [
                "probe",
                "write",
                "--issue-12",
                "--product",
                "29",
                "--config",
                config,
                "--manual-facts",
                "--complete-validation",
                "--dry-run",
              ],
              {
                ...runtime,
                homeDir,
                stdout,
                stderr: vi.fn(),
                nodeVersion: "24.11.0",
              },
            ),
          ).toBe(0);
          expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({
            preview: {
              plannedAtMost: { tasks: 4 },
              completionValidation: { enabledForAccount: true },
            },
          });
          expect(
            zen.entries.filter(
              ({ method, path }) =>
                method !== "GET" && path !== "/api.php/v1/tokens",
            ),
          ).toEqual([]);
        }
        const approveCompletionStage = vi.fn<
          (preview: { phase: string }) => Promise<boolean>
        >(async () => {
          if (mode === "version-changed") {
            const story = zen.stories.get(101);
            if (story) story.version = Number(story.version ?? 1) + 1;
          }
          return mode !== "declined";
        });
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli,
          manual: {
            approveCompletionStage,
            read: async (
              action,
              id,
            ): Promise<
              Readonly<Record<string, string | number>> | undefined
            > => {
              if (action === "task.start")
                return {
                  realStarted: "2027-01-15 14:00:00",
                  consumed: 0,
                  left: 2,
                };
              if (action === "task.recordEffort" && id !== 71)
                return {
                  date: "2027-01-15",
                  consumed: 0.5,
                  left: 1.5,
                  work: "替身中由操作人报告的实际阶段工作",
                };
              if (action === "task.finish")
                return {
                  realStarted: "2027-01-15 14:00:00",
                  finishedDate: "2027-01-15 15:00:00",
                  currentConsumed: 0.5,
                };
              return undefined;
            },
            confirm: async () => true,
          },
        });
        expect(
          approveCompletionStage.mock.calls.map(([preview]) => preview.phase),
        ).toEqual(prompts);
        expect(
          zen
            .sends("/executions/315/tasks")
            .filter(({ body }) => body?.type === "test"),
        ).toHaveLength(phaseTasks);
        expect(
          zen
            .sends("/stories/101/close")
            .filter(({ body }) => body?.closedReason === "done"),
        ).toHaveLength(doneWrites);
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.close.done",
            status: doneWrites === 1 ? "confirmed" : "not_executed",
          }),
        );
        const ledger = await readFile(
          join(homeDir, ".better-zentao", "probe-issue-12.jsonl"),
          "utf8",
        );
        expect(
          ledger
            .split("\n")
            .filter((line) => line.includes('"event":"reserve","kind":"task"')),
        ).toHaveLength(2 + phaseTasks);
        expect(zen.sends("/executions/315/tasks")).toHaveLength(1 + phaseTasks);
        expect(zen.sends("/task/batchCreate")).toHaveLength(1);
        if (mode === "approved") {
          options.omitTaskList = true;
          const before = zen.entries.length;
          const preview = await runProbeWrite({
            ...runtime,
            homeDir,
            cli: { ...cli, dryRun: true },
          });
          expect(
            preview.preview?.recovery?.objects.filter(
              ({ kind }) => kind === "task",
            ),
          ).toEqual(
            [70, 71, 72, 73].map((id) => ({
              kind: "task",
              id,
              status: "closed",
            })),
          );
          const reads = zen.entries.slice(before);
          expect(
            reads.some(({ path }) => path.includes("/executions/315/tasks")),
          ).toBe(false);
          expect(
            reads.filter(
              ({ method, path }) =>
                method !== "GET" && path !== "/api.php/v1/tokens",
            ),
          ).toEqual([]);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("缺少完整关系集合时在首笔业务写之前退出", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      requirementProduct: 29,
      omitRequirementRelations: true,
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, requirement: "4878" },
      });
      expect(result.ok).toBe(false);
      expect(
        zen.entries.filter(
          ({ method, path }) =>
            method !== "GET" && path !== "/api.php/v1/tokens",
        ),
      ).toEqual([]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["foreign", "grandchild", "incomplete", "reopened"] as const)(
    "父任务收尾前验证本轮已关闭的直接子任务 %s",
    async (cleanupDescendants) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        cleanupDescendants,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        const childClosed = zen.entries.findIndex(
          ({ path, method }) =>
            method === "POST" && path === "/api.php/v2/task/close?taskID=71",
        );
        expect(childClosed).toBeGreaterThanOrEqual(0);
        expect(
          zen.entries
            .slice(childClosed + 1)
            .filter(
              ({ path, method }) =>
                method === "POST" &&
                /\/task\/(?:cancel|close)\?taskID=70$/u.test(path),
            ),
        ).toEqual([]);
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            capability: "task.close",
            taskId: 70,
            status: "not_executed",
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("取消回读后发现任务需求和父级漂移，不发送关闭", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      taskCloseIdentityDrift: true,
    });
    const homeDir = await makeIssue12Home();
    try {
      const config = join(homeDir, "probe-team.json");
      await writeFile(
        config,
        JSON.stringify({
          write: { disableCapabilities: ["task.assign", "task.activate"] },
        }),
      );
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, config },
      });
      expect(zen.sends("/task/cancel?taskID=71")).toHaveLength(1);
      expect(zen.sends("/task/close?taskID=71")).toHaveLength(0);
      expect(result.cleanup).toContainEqual(
        expect.objectContaining({
          capability: "task.close",
          taskId: 71,
          reason: "PERMISSION_DENIED",
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["before-cancel", "after-cancel"] as const)(
    "本轮子任务收尾发现祖先变更归属：%s",
    async (cleanupAncestorDrift) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        cleanupAncestorDrift,
      });
      const homeDir = await makeIssue12Home();
      try {
        const config = join(homeDir, "probe-team.json");
        await writeFile(
          config,
          JSON.stringify({
            write: {
              disableCapabilities: [
                "task.assign",
                "task.edit",
                "task.cancel",
                "task.activate",
                "task.comment",
              ],
            },
          }),
        );
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, config },
        });
        expect(zen.sends("/task/batchCreate")).toHaveLength(1);
        expect(zen.sends("/task/cancel?taskID=71")).toHaveLength(
          cleanupAncestorDrift === "before-cancel" ? 0 : 1,
        );
        expect(zen.sends("/task/close?taskID=71")).toHaveLength(0);
        expect(zen.sends("/task/close?taskID=70")).toHaveLength(0);
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            taskId: 71,
            reason: expect.stringContaining("祖先"),
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("创建回执丢失且存在两个同名候选时保留台账，零任务收尾", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      ambiguousTaskCreate: true,
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(zen.sends("/executions/315/tasks")).toHaveLength(1);
      for (const id of [70, 150]) {
        expect(zen.sends(`/task/close?taskID=${id}`)).toEqual([]);
        expect(zen.sends(`/task/cancel?taskID=${id}`)).toEqual([]);
        expect(zen.tasks.get(id)?.status).toBe("wait");
      }
      expect(zen.sends("/stories/101/close")).toEqual([]);
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "task.create",
          storyId: 101,
          status: "unknown",
        }),
      );
      const preview = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, dryRun: true },
      });
      expect(
        preview.preview?.recovery?.objects.filter(
          ({ kind }) => kind === "task",
        ),
      ).toEqual([
        expect.objectContaining({
          status: "unknown",
          name: expect.stringContaining(" 父任务"),
        }),
      ]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["linked", "missing", "grouped"] as const)(
    "原生编辑保留已有关联，互链字段为 %s 时跳过 PUT",
    async (nativePutLinks) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        nativePutLinks,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        expect(
          zen.sends("/stories/101").filter(({ method }) => method === "PUT"),
        ).toEqual([]);
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story.edit",
            storyId: 101,
            skipped: true,
            reason: expect.stringContaining("互链"),
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("互链字段与关系表均为空数组时可编辑独立需求", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      nativePutLinks: "empty-array",
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "story.edit",
          storyId: 101,
          status: "confirmed",
        }),
      );
      expect(zen.stories.get(101)?.plan).toBe(771);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("激活后关联执行前关系变化，回执写明跳过原因", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      storyCloseScope: "twin",
      storyScopeAfter: "activation",
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "story.linkExecution",
          status: "not_executed",
          skipped: true,
          reason: expect.stringContaining("孪生"),
        }),
      );
      expect(zen.sends("/execution/linkStory")).toEqual([]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(
    (["change", "submitReview", "review"] as const).flatMap((driftForm) =>
      [false, true].map((changePreservedFields) => ({
        driftForm,
        changePreservedFields,
      })),
    ),
  )(
    "原生 $driftForm 表单在准备后变化，保留发送前跳过回执（保留字段变化=$changePreservedFields）",
    async ({ driftForm, changePreservedFields }) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        nativeReview: "self",
        nativeChange: "approved-review",
        driftForm,
        changePreservedFields,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, manualFacts: true },
          manual: {
            read: async (
              action,
            ): Promise<
              Readonly<Record<string, string | number>> | undefined
            > => {
              if (action === "story.submitReview") return { reviewer: account };
              if (action === "story.review")
                return { result: "pass", comment: "合成业务回归" };
              return undefined;
            },
            confirm: async () => true,
          },
        });
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "story." + driftForm,
            storyId: 103,
            status: "not_executed",
            skipped: true,
            reason: expect.stringContaining(
              changePreservedFields
                ? {
                    change: "变更保留字段",
                    submitReview: "审核人资格",
                    review: "审核保留字段",
                  }[driftForm]
                : "原生表单",
            ),
          }),
        );
        expect(zen.sends("/story/" + driftForm)).toEqual([]);
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("本轮挂接计划后关系变化，激活前重新核对原生详情", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      storyCloseScope: "twin",
      storyScopeAfter: "plan",
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(zen.stories.get(101)).toMatchObject({
        status: "draft",
        plan: 771,
      });
      expect(zen.sends("/stories/101/activate")).toEqual([]);
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "story.activate",
          storyId: 101,
          status: "not_executed",
          reason: expect.stringContaining("孪生"),
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["twin", "child", "parent", "missing"] as const)(
    "原生关系不明确时保留本轮草稿，跳过激活、修改及关闭：%s",
    async (storyCloseScope) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        storyCloseScope,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        expect(zen.sends("/stories/101/close")).toEqual([]);
        expect(zen.sends("/stories/101/activate")).toEqual([]);
        expect(
          zen.sends("/stories/101").filter(({ method }) => method === "PUT"),
        ).toEqual([]);
        expect(zen.stories.get(101)?.status).toBe("draft");
        expect(result.cleanup).toContainEqual(
          expect.objectContaining({
            capability: "story.close",
            storyId: 101,
            status: "not_executed",
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    {
      name: "完整阶段",
      doneClose: "ready",
      expected: "confirmed",
      doneWrites: 1,
    },
    {
      name: "严重缺陷",
      doneClose: "blocker",
      expected: "not_executed",
      doneWrites: 0,
    },
    {
      name: "关闭写入后回读不明",
      doneClose: "bad-readback",
      expected: "unknown",
      doneWrites: 1,
    },
    {
      name: "状态关闭但原生原因不符",
      doneClose: "wrong-reason",
      expected: "unknown",
      doneWrites: 1,
    },
    {
      name: "普通样本缺测试和验收",
      doneClose: undefined,
      expected: "not_executed",
      doneWrites: 0,
    },
    {
      name: "测试和验收仅有 done 状态",
      doneClose: "factless",
      expected: "not_executed",
      doneWrites: 0,
    },
    {
      name: "测试或验收由错误角色完成",
      doneClose: "wrong-finisher",
      expected: "not_executed",
      doneWrites: 0,
    },
    {
      name: "测试或验收没有实际工时回执",
      doneClose: "missing-effort",
      expected: "not_executed",
      doneWrites: 0,
    },
    {
      name: "有真实阶段但原生孪生关联漂移",
      doneClose: "ready",
      storyCloseScope: "twin",
      expected: "not_executed",
      doneWrites: 0,
    },
  ] as const)("完成关闭须有可信证据：$name", async (testCase) => {
    const { doneClose, expected, doneWrites } = testCase;
    const storyCloseScope =
      "storyCloseScope" in testCase ? testCase.storyCloseScope : undefined;
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      doneClose,
      storyCloseScope,
      storyScopeAfter: "finish",
    });
    const homeDir = await makeIssue12Home();
    try {
      const config = join(homeDir, "probe-team.json");
      await writeFile(
        config,
        JSON.stringify({
          products: {
            29: { name: "专项产品", state: "runtime", probeOnly: true },
          },
          modules: { "29:564": { name: "专项模块", testLead: alternate } },
        }),
      );
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, config, manualFacts: true },
        manual: {
          read: async (
            action,
          ): Promise<Readonly<Record<string, string | number>> | undefined> => {
            if (action === "story.review")
              return { result: "pass", comment: "脱敏测试用确认意见" };
            if (action === "task.start")
              return {
                realStarted: "2027-01-15 14:00:00",
                consumed: 0,
                left: 2,
              };
            if (action === "task.finish")
              return {
                realStarted: "2027-01-15 14:00:00",
                finishedDate: "2027-01-15 15:00:00",
                currentConsumed: 0.5,
              };
            return undefined;
          },
          confirm: async () => true,
        },
      });
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "task.finish",
          taskId: 71,
          status: "confirmed",
        }),
      );
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "story.close.done",
          storyId: 101,
          status: expected,
        }),
      );
      const mainCloses = zen.sends("/stories/101/close");
      expect(
        mainCloses.filter(({ body }) => body?.closedReason === "done"),
      ).toHaveLength(doneWrites);
      expect(mainCloses).toHaveLength(storyCloseScope ? 0 : 1);
      if (expected === "confirmed")
        expect(zen.stories.get(101)).toMatchObject({
          status: "closed",
          closedReason: "done",
        });
      if (doneClose === "bad-readback")
        expect(zen.stories.get(101)?.status).toMatch(/^(active|changing)$/u);
      if (doneClose === "wrong-reason")
        expect(zen.stories.get(101)).toMatchObject({
          status: "closed",
          closedReason: "cancel",
        });
      expect(zen.sends("/executions/315/tasks")).toHaveLength(1);
      expect(zen.sends("/task/batchCreate")).toHaveLength(1);
      expect(zen.sends("/task/close?taskID=900")).toHaveLength(0);
      expect(zen.sends("/task/close?taskID=901")).toHaveLength(0);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("拆分未确认时不把预定父任务转作生命周期探查", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      parentConsumed: 1,
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "task.create.subtask",
          status: "not_executed",
        }),
      );
      expect(
        result.attempts.some(
          ({ capability, taskId }) =>
            capability === "task.edit" && taskId === 70,
        ),
      ).toBe(false);
      expect(zen.sends("/task/activate?taskID=70")).toHaveLength(0);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    [{ statsAuthority: false }, "账号可见"],
    [{ executionType: "kanban" }, "看板"],
    [{ omitBatchMenu: true }, "原生拆分"],
  ] as const)(
    "未经独立统计证明或原生执行不允许时零拆分 %#",
    async (overrides, reason) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        ...overrides,
      });
      const homeDir = await makeIssue12Home();
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: defaults,
        });
        expect(zen.sends("/task/batchCreate")).toHaveLength(0);
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "task.create.subtask",
            status: "not_executed",
            skipped: true,
            reason: expect.stringContaining(reason),
          }),
        );
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "task.comment",
            taskId: 70,
            status: "confirmed",
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("专项编辑先于人工开始，原生清空字段的默认不能覆盖本人真实开始", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      editResetsStart: true,
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, manualFacts: true },
        manual: {
          read: async (action) =>
            action === "task.start"
              ? { realStarted: "2027-01-15 14:00:00", consumed: 0, left: 2 }
              : undefined,
          confirm: async () => true,
        },
      });
      const taskWrites = zen.entries.filter(
        ({ method, path }) =>
          (method === "PUT" && path === "/api.php/v1/tasks/71") ||
          (method === "POST" && path === "/api.php/v1/tasks/71/start"),
      );
      expect(taskWrites.map(({ method }) => method)).toEqual(["PUT", "POST"]);
      expect(zen.tasks.get(71)?.realStarted).toBe("2027-01-15 14:00:00");
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "task.edit",
          status: "confirmed",
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    [{ taskStatsScope: "sibling" }, "本轮未批准的执行"],
    [{ taskStatsScope: "missing-total" }, "完整的项目执行目录"],
    [{ taskStatsScope: "incomplete" }, "完整的项目执行目录"],
    [{ taskStatsScope: "missing-path" }, "原生执行统计路径"],
    [{ taskScopeStatus: "program-doing" }, "本轮未批准的上级"],
  ] as const)("拆分前核对项目统计写入范围 %j", async (options, reason) => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      ...options,
    });
    const homeDir = await makeIssue12Home();
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: defaults,
      });
      expect(zen.sends("/task/batchCreate")).toHaveLength(0);
      expect(result.attempts).toContainEqual(
        expect.objectContaining({
          capability: "task.create.subtask",
          status: "not_executed",
          skipped: true,
          reason: expect.stringContaining(reason),
        }),
      );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it("核对工时和完成前新增的兄弟执行，并运行合法纯状态步骤", async () => {
    const zen = fakeZentao({
      issue12: true,
      executionProducts: [29],
      taskStatsScope: "late-sibling",
    });
    const homeDir = await makeIssue12Home();
    const realStarted = "2027-01-15 14:00:00";
    try {
      const result = await runProbeWrite({
        ...runtime,
        homeDir,
        cli: { ...defaults, manualFacts: true },
        manual: {
          read: async (
            action,
          ): Promise<Record<string, string | number> | undefined> =>
            action === "task.start"
              ? { realStarted, consumed: 0, left: 2 }
              : action === "task.recordEffort"
                ? { date: "2027-01-15", consumed: 1, left: 1, work: "合成工时" }
                : action === "task.finish"
                  ? {
                      realStarted,
                      finishedDate: "2027-01-15 16:00:00",
                      currentConsumed: 0.5,
                    }
                  : undefined,
          confirm: async () => true,
        },
      });
      expect(zen.sends("/task/batchCreate")).toHaveLength(1);
      expect(zen.sends("/task/pause?taskID=71")).toHaveLength(1);
      expect(zen.sends("/tasks/71/restart")).toHaveLength(1);
      expect(zen.sends("/task/activate?taskID=71")).toHaveLength(1);
      expect(zen.sends("/tasks/71/estimate")).toHaveLength(0);
      expect(zen.sends("/tasks/71/finish")).toHaveLength(0);
      for (const capability of ["task.recordEffort", "task.finish"])
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability,
            taskId: 71,
            status: "not_executed",
            skipped: true,
            reason: expect.stringContaining("本轮未批准的执行"),
          }),
        );
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    "execution-wait",
    "project-wait",
    "program-wait",
    "program-doing",
  ] as const)(
    "只在已开始的执行、项目及项目集上派发任务开始 %s",
    async (taskScopeStatus) => {
      const zen = fakeZentao({
        issue12: true,
        executionProducts: [29],
        taskScopeStatus,
      });
      const homeDir = await makeIssue12Home();
      const allowed = taskScopeStatus === "program-doing";
      try {
        const config = join(homeDir, "probe-team.json");
        const taskId = taskScopeStatus.startsWith("program-") ? 70 : 71;
        await writeFile(
          config,
          JSON.stringify({
            write: {
              disableCapabilities: taskId === 70 ? ["task.create.subtask"] : [],
            },
          }),
        );
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          cli: { ...defaults, manualFacts: true, config },
          manual: {
            read: async (action) =>
              action === "task.start"
                ? { realStarted: "2027-01-15 14:00:00", consumed: 0, left: 2 }
                : undefined,
            confirm: async () => true,
          },
        });
        expect(zen.sends(`/tasks/${taskId}/start`)).toHaveLength(
          allowed ? 1 : 0,
        );
        expect(
          zen.sends(`/tasks/${taskId === 70 ? 71 : 70}/start`),
        ).toHaveLength(0);
        expect(result.attempts).toContainEqual(
          expect.objectContaining({
            capability: "task.start",
            taskId,
            status: allowed ? "confirmed" : "not_executed",
          }),
        );
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "只发送逐项确认的叶子任务开始、登记工时和完成 %s",
    async (confirm) => {
      const zen = fakeZentao({ issue12: true, executionProducts: [29] });
      const homeDir = await makeIssue12Home();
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
      };
      const start = { realStarted: finish.realStarted, consumed: 0, left: 2 };
      const confirmation = vi.fn(async () => confirm);
      const out = join(homeDir, "evidence");
      try {
        const result = await runProbeWrite({
          ...runtime,
          homeDir,
          manual: {
            read: async (action) =>
              action === "story.submitReview" || action === "story.review"
                ? undefined
                : {
                    "task.start": start,
                    "task.recordEffort": effort,
                    "task.finish": finish,
                  }[action],
            confirm: confirmation,
          },
          cli: { ...defaults, manualFacts: true, out },
        });
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
        expect(confirmation).toHaveBeenCalledTimes(confirm ? 3 : 1);
        expect(zen.sends("/tasks/71/estimate").map(({ body }) => body)).toEqual(
          confirm
            ? [
                {
                  date: [effort.date],
                  consumed: [effort.consumed],
                  left: [effort.left],
                  work: [effort.work],
                },
              ]
            : [],
        );
        expect(zen.sends("/tasks/71/start").map(({ body }) => body)).toEqual(
          confirm ? [{ ...start, assignedTo: account }] : [],
        );
        expect(zen.sends("/tasks/71/restart")).toHaveLength(confirm ? 1 : 0);
        expect(zen.sends("/task/pause?taskID=71")).toHaveLength(
          confirm ? 1 : 0,
        );
        expect(zen.sends("/tasks/70/start")).toHaveLength(0);
        expect(zen.sends("/tasks/70/finish")).toHaveLength(0);
        expect(zen.sends("/finish").map(({ body }) => body)).toEqual(
          confirm ? [finish] : [],
        );
        for (const action of ["task.start", "task.recordEffort", "task.finish"])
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
        expect(journal).not.toContain(effort.work);
        const fixtures = await readdir(out);
        if (confirm)
          expect(fixtures.some((file) => file.startsWith("task-close."))).toBe(
            false,
          );
        for (const file of fixtures) {
          const contents = await readFile(join(out, file), "utf8");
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
