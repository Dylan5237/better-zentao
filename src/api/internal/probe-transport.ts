import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import { civilDate } from "../../core/calendar.ts";
import {
  PROBE_APPROVAL_MAX_TTL_MS,
  PROBE_PRODUCT_ID,
  probeSettings,
  resolveZentaoTimeout,
} from "../../core/config.ts";
import { zId } from "../../core/dto/common.ts";
import { BztError } from "../../core/errors.ts";
import { withInstanceWriteLock } from "../../core/http-policy.ts";
import type { ZentaoReadClient } from "../client.ts";
import { assertNoBusinessError } from "./business-error.ts";
import {
  assertProbeStoryOwnership,
  hasOpenProbePlan,
  hasProbeOwnership,
  ISSUE_12_PROBE_SCOPE,
  parseProbeBaseUrl,
  probeDenied,
  readProbeExecutions,
  readProbeExecutionStories,
  readProbeStoryLinks,
  readProbeTask,
} from "./probe-scope.ts";
import type { ProbeStoryIdentity, VerifiedOwnership } from "./probe-scope.ts";
import {
  isManualProbeAction,
  lifecycleProbeRequests,
  lifecycleProbeRoute,
  type LifecycleProbeRequest,
} from "./probe-lifecycle.ts";
import { getReadClient } from "./read-client.ts";

const draftPath = "/api.php/v2/stories?productID=" + PROBE_PRODUCT_ID;
const productId = z.literal(PROBE_PRODUCT_ID);
const id = z.int().positive();
// 校验必填文本，同时保留批准所绑定的原始请求体。
const requiredText = z.string().refine((value) => value.trim() !== "");
// docs/06 §6.1 的表单枚举，兼容 strict-ai 使用的来源。
const storySource = z.enum([
  "customer",
  "user",
  "po",
  "market",
  "service",
  "operation",
  "support",
  "competitor",
  "partner",
  "dev",
  "tester",
  "bug",
  "forum",
  "other",
  "ai",
]);

const draftRequest = z.strictObject({
  action: z.literal("story.create"),
  productId,
  body: z.strictObject({
    product: productId,
    type: z.literal("story").optional(),
    module: id,
    modules: z.tuple([id]),
    plan: id.optional(),
    title: requiredText,
    category: z.enum(["feature", "design"]).optional(),
    source: storySource.optional(),
    sourceNote: z.string().optional(),
    feedbackBy: z.string().optional(),
    pri: z.int().min(1).max(4).optional(),
    estimate: z.number().nonnegative().optional(),
    spec: requiredText,
    verify: requiredText,
    keywords: z.string().optional(),
    assignedTo: requiredText,
    reviewer: z.tuple([]),
    status: z.literal("draft"),
  }),
});

const storyRef = { productId, id };
const comment = requiredText.optional();
const editBody = z
  .strictObject({
    title: requiredText.optional(),
    spec: requiredText.optional(),
    keywords: z.string().optional(),
    plan: id.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined));
const linkBody = z.strictObject({ stories: z.tuple([id]) });
const taskFields = {
  module: id,
  story: id,
  name: requiredText,
  type: z.literal("devel"),
  assignedTo: requiredText,
  pri: z.int().min(1).max(4),
  estStarted: civilDate,
  deadline: civilDate,
  desc: requiredText.refine(
    (text) =>
      text.startsWith("<!-- bzt:stage=dev -->") ||
      /<p[^>]*>\s*\[bzt:stage=dev\]\s*<\/p\s*>$/u.test(text.trim()),
  ),
};
const taskBody = z.strictObject({ execution: id, ...taskFields });
const childBody = z.strictObject({
  module: z.tuple([taskFields.module]),
  story: z.tuple([taskFields.story]),
  name: z.tuple([taskFields.name]),
  type: z.tuple([taskFields.type]),
  assignedTo: z.tuple([taskFields.assignedTo]),
  pri: z.tuple([taskFields.pri]),
  estStarted: z.tuple([taskFields.estStarted]),
  deadline: z.tuple([taskFields.deadline]),
  desc: z.tuple([taskFields.desc]),
});
const extendedRequests = [
  z.strictObject({
    action: z.literal("story.linkExecution"),
    ...storyRef,
    candidate: z.literal("v2").optional(),
    body: linkBody,
  }),
  z.strictObject({
    action: z.literal("story.linkStory"),
    ...storyRef,
    body: linkBody,
  }),
  z.strictObject({
    action: z.literal("requirement.linkStory"),
    productId,
    id: z.literal(ISSUE_12_PROBE_SCOPE.requirement),
    body: linkBody,
  }),
  z.strictObject({
    action: z.literal("requirement.unlinkStory"),
    productId,
    id: z.literal(ISSUE_12_PROBE_SCOPE.requirement),
    linkedStoryId: id,
    body: z.strictObject({}),
  }),
  z.strictObject({
    action: z.literal("task.create"),
    ...storyRef,
    body: taskBody,
  }),
  z.strictObject({
    action: z.enum(["task.create", "task.create.subtask"]),
    ...storyRef,
    candidate: z.literal("batch"),
    parent: id,
    body: childBody,
  }),
  z.strictObject({
    action: z.literal("task.close"),
    ...storyRef,
    candidate: z.enum(["cancel", "v2"]).optional(),
    body: z.strictObject({ comment }),
  }),
] as const;
export type ExtendedProbeRequest = z.input<(typeof extendedRequests)[number]>;

const writeRequest = z.union([
  draftRequest,
  z.strictObject({
    action: z.literal("story.assign"),
    ...storyRef,
    body: z.strictObject({ assignedTo: requiredText, comment }),
  }),
  z.strictObject({
    action: z.literal("story.close"),
    ...storyRef,
    body: z.strictObject({ closedReason: z.literal("cancel"), comment }),
  }),
  z.strictObject({
    action: z.literal("story.comment"),
    ...storyRef,
    candidate: z.literal("v2").optional(),
    body: z.strictObject({ comment: requiredText }),
  }),
  z.strictObject({
    action: z.literal("story.edit"),
    ...storyRef,
    body: editBody,
  }),
  z.strictObject({
    action: z.literal("story.activate"),
    ...storyRef,
    body: z.strictObject({ comment }),
  }),
  z.strictObject({
    action: z.literal("story.activate"),
    ...storyRef,
    candidate: z.literal("put"),
    body: z.strictObject({ status: z.literal("active") }),
  }),
  ...extendedRequests,
  ...lifecycleProbeRequests,
]);
type ProbeRequest = z.infer<typeof writeRequest>;

interface ProbeRoute {
  method: "POST" | "PUT";
  path: string;
  pathTemplate: string;
  objectId?: number;
}

function isLifecycleProbe(
  request: ProbeRequest,
): request is LifecycleProbeRequest {
  return lifecycleProbeRequests.some(
    (schema) => schema.shape.action.safeParse(request.action).success,
  );
}

function routeFor(request: ProbeRequest): ProbeRoute {
  if (isLifecycleProbe(request)) return lifecycleProbeRoute(request);
  if (request.action === "story.create") {
    return {
      method: "POST",
      path: draftPath,
      pathTemplate: "/api.php/v2/stories",
    };
  }
  if (request.action === "story.comment" && request.candidate === "v2") {
    return {
      method: "POST",
      path: `/api.php/v2/action/comment?objectType=story&objectID=${request.id}`,
      pathTemplate: "/api.php/v2/action/comment",
      objectId: request.id,
    };
  }
  const { id } = request;
  switch (request.action) {
    case "story.linkExecution":
      return request.candidate === "v2"
        ? postRoute(
            `/api.php/v2/execution/linkStory?objectID=${id}`,
            "/api.php/v2/execution/linkStory",
            id,
          )
        : postRoute(
            `/api.php/v1/executions/${id}/stories`,
            "/api.php/v1/executions/{id}/stories",
            id,
          );
    case "story.linkStory":
    case "requirement.linkStory": {
      const path = `/api.php/v2/${request.action.split(".")[0]}/linkStory`;
      return postRoute(`${path}?storyID=${id}`, path, id);
    }
    case "requirement.unlinkStory": {
      const path = "/api.php/v2/requirement/unlinkStory";
      return postRoute(
        `${path}?storyID=${id}&linkedStoryID=${request.linkedStoryId}&confirm=yes`,
        path,
        id,
      );
    }
    case "task.create":
    case "task.create.subtask":
      return "candidate" in request
        ? postRoute(
            `/api.php/v2/task/batchCreate?executionID=${id}&storyID=${request.body.story[0]}&moduleID=${request.body.module[0]}&taskID=${request.parent}`,
            "/api.php/v2/task/batchCreate",
            id,
          )
        : postRoute(
            `/api.php/v1/executions/${id}/tasks`,
            "/api.php/v1/executions/{id}/tasks",
            id,
          );
    case "task.close":
      return request.candidate === "cancel"
        ? postRoute(
            `/api.php/v2/task/cancel?taskID=${id}`,
            "/api.php/v2/task/cancel",
            id,
          )
        : request.candidate === "v2"
          ? postRoute(
              `/api.php/v2/task/close?taskID=${id}`,
              "/api.php/v2/task/close",
              id,
            )
          : postRoute(
              `/api.php/v1/tasks/${id}/close`,
              "/api.php/v1/tasks/{id}/close",
              id,
            );
  }

  const put =
    request.action === "story.edit" ||
    (request.action === "story.activate" && "candidate" in request);
  const suffix = put ? "" : request.action.slice("story".length + 1);
  const actionPath = suffix ? `/${suffix}` : "";
  return {
    method: put ? "PUT" : "POST",
    path: `/api.php/v1/stories/${request.id}${actionPath}`,
    pathTemplate: `/api.php/v1/stories/{id}${actionPath}`,
    objectId: request.id,
  };
}

function postRoute(
  path: string,
  pathTemplate: string,
  objectId: number,
): ProbeRoute {
  return { method: "POST", path, pathTemplate, objectId };
}

function parseWriteRequest(input: unknown): ProbeRequest {
  const parsed = writeRequest.safeParse(input);
  if (!parsed.success) throw probeDenied();
  return parsed.data;
}

export function getProbeWriteRoute(input: unknown): string {
  const { method, path } = routeFor(parseWriteRequest(input));
  return `${method} ${path}`;
}

interface ProbePreflight {
  isPlanOpen(instance: string, planId: number): boolean;
  isAssigneeActive(instance: string, account: string): boolean;
}

interface ProbeWriteContext {
  readonly baseUrl: string;
  readonly settings?: unknown;
  readonly env?: Readonly<{ ZENTAO_TIMEOUT_MS?: string }>;
  readonly approval: ProbeWriteApproval;
  readonly ownership?: VerifiedOwnership;
  readonly preflight?: ProbePreflight;
  readonly clock: Clock;
  readonly client?: ZentaoReadClient;
  readonly issue12?: boolean;
  readonly allowIssue12Requirement?: boolean;
}

interface ProbeSender {
  readonly send: typeof fetch;
  readonly sessionToken?: string;
}

export interface ProbeWriteOptions extends ProbeWriteContext {
  readonly send: typeof fetch;
}

interface ProbeWriteApproval {
  readonly nonce: string;
}

const approvals = new WeakMap<
  ProbeWriteApproval,
  {
    baseUrl: string;
    route: string;
    action: ProbeRequest["action"];
    bodyHash: string;
    expiresAt: number;
  }
>();
const receipts = new WeakMap<
  Response,
  {
    client: ZentaoReadClient;
    created?: ProbeStoryIdentity;
    taskCreation?: "single" | "batch";
    taskIdentity?: {
      name: string;
      openedBy: string;
      story: number;
      execution: number;
      parent: number | null;
    };
    nextStoryTitle?: { id: number; title: string };
    nextTaskName?: { id: number; name: string };
    sessionToken: string;
  }
>();
const currentProbeStories = new WeakMap<
  ZentaoReadClient,
  Map<number, ProbeStoryIdentity>
>();
const currentProbeTasks = new WeakMap<
  ZentaoReadClient,
  Map<
    number,
    NonNullable<NonNullable<ReturnType<typeof receipts.get>>["taskIdentity"]>
  >
>();
const attemptedRequirementLinks = new WeakMap<
  ZentaoReadClient,
  Map<number, "link" | "unlink">
>();
const unknownWrite = Object.freeze({
  status: "unknown",
  retryable: false,
  message: "探查写入结果不明，需要回读确认，禁止重新创建。",
} as const);

function ensureApprovalLifetime(expiresAt: number, now: number): void {
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt - now > PROBE_APPROVAL_MAX_TTL_MS
  ) {
    throw new BztError("PLAN_EXPIRED", "探查批准已过期或有效期超出允许范围。");
  }
}

function encodeBody(body: ProbeRequest["body"]): string {
  // 配方只有一层对象及定长数组。数组保留顺序，对象键按字典序写入。
  return JSON.stringify(body, Object.keys(body).sort());
}

function hashBody(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function createProbeWriteApproval(
  confirmed: {
    baseUrl: string;
    route: string;
    expiresAt: number;
    clock: Clock;
    manualConfirmed?: boolean;
  },
  input: unknown,
): ProbeWriteApproval {
  const baseUrl = parseProbeBaseUrl(confirmed.baseUrl);
  const request = parseWriteRequest(input);
  if (isManualProbeAction(request.action) && !confirmed.manualConfirmed)
    throw probeDenied();
  const { method, path } = routeFor(request);
  if (confirmed.route !== `${method} ${path}`) throw probeDenied();
  ensureApprovalLifetime(confirmed.expiresAt, confirmed.clock());

  const approval = Object.freeze({ nonce: randomUUID() });
  approvals.set(approval, {
    baseUrl: baseUrl.href,
    route: confirmed.route,
    action: request.action,
    bodyHash: hashBody(encodeBody(request.body)),
    expiresAt: confirmed.expiresAt,
  });
  return approval;
}

function assertDraftPreflight(
  options: ProbeWriteContext,
  baseUrl: URL,
  body: z.infer<typeof draftRequest>["body"],
  live: boolean,
): void {
  if (
    (options.issue12 &&
      (body.module !== ISSUE_12_PROBE_SCOPE.module ||
        body.plan !== undefined)) ||
    body.module !== body.modules[0] ||
    !hasProbeOwnership(options.ownership, baseUrl, body.module, body.plan)
  ) {
    throw probeDenied();
  }
  if (
    (body.plan !== undefined &&
      ((live && !hasOpenProbePlan(options.ownership, baseUrl, body.plan)) ||
        options.preflight?.isPlanOpen(baseUrl.href, body.plan) !== true)) ||
    options.preflight?.isAssigneeActive(baseUrl.href, body.assignedTo) !== true
  ) {
    throw probeDenied();
  }
}

async function assertIdPreflight(
  options: ProbeWriteContext,
  baseUrl: URL,
  request: Exclude<ProbeRequest, z.infer<typeof draftRequest>>,
): Promise<void> {
  const { client } = options;
  if (isLifecycleProbe(request)) {
    if (!client || getReadClient(client).baseUrl !== baseUrl.href)
      throw probeDenied();
    await assertLifecyclePreflight(options, client, baseUrl, request);
    return;
  }
  if (
    request.action === "requirement.linkStory" ||
    request.action === "requirement.unlinkStory"
  ) {
    if (
      !client ||
      !options.issue12 ||
      !options.allowIssue12Requirement ||
      getReadClient(client).baseUrl !== baseUrl.href
    )
      throw probeDenied();
    const linking = request.action === "requirement.linkStory";
    const sr = linking ? request.body.stories[0] : request.linkedStoryId;
    await assertRunStory(client, baseUrl, sr, true);
    const forward = await readProbeStoryLinks(
      client,
      request.id,
      "requirement",
    );
    const reverse = await readProbeStoryLinks(
      client,
      sr,
      "story",
      "requirement",
    );
    const present = forward.includes(sr) || reverse.includes(request.id);
    const attempt = attemptedRequirementLinks.get(client)?.get(sr);
    if (
      linking
        ? present || attempt !== undefined
        : !present || attempt !== "link"
    )
      throw probeDenied();
    return;
  }
  if (
    request.action === "task.close" ||
    request.action === "task.create" ||
    request.action === "task.create.subtask" ||
    request.action === "story.linkExecution"
  ) {
    if (!client || getReadClient(client).baseUrl !== baseUrl.href)
      throw probeDenied();
    await assertExecutionPreflight(options, client, baseUrl, request);
    return;
  }
  if (request.action === "story.linkStory") {
    if (!client || getReadClient(client).baseUrl !== baseUrl.href)
      throw probeDenied();
    if (request.id === request.body.stories[0]) throw probeDenied();
    await assertRunStory(
      client,
      baseUrl,
      request.body.stories[0],
      options.issue12,
    );
    await assertRunStory(client, baseUrl, request.id, options.issue12);
    return;
  }
  let expected: ProbeStoryIdentity | undefined;
  if (request.action === "story.assign") {
    if (
      options.preflight?.isAssigneeActive(
        baseUrl.href,
        request.body.assignedTo,
      ) !== true
    ) {
      throw probeDenied();
    }
  } else if (request.action !== "story.close") {
    expected = client && currentProbeStories.get(client)?.get(request.id);
    if (!expected) throw probeDenied();
    if (
      request.action === "story.edit" &&
      request.body.plan !== undefined &&
      ((options.issue12 && request.body.plan !== ISSUE_12_PROBE_SCOPE.plan) ||
        !hasOpenProbePlan(options.ownership, baseUrl, request.body.plan))
    ) {
      throw probeDenied();
    }
  }
  const story = await assertProbeStoryOwnership(
    client,
    baseUrl,
    request.id,
    expected,
  );
  if (options.issue12 && story.module !== ISSUE_12_PROBE_SCOPE.module)
    throw probeDenied();
}

async function assertRunStory(
  client: ZentaoReadClient,
  baseUrl: URL,
  id: number,
  issue12?: boolean,
) {
  const identity = currentProbeStories.get(client)?.get(id);
  if (!identity) throw probeDenied();
  const story = await assertProbeStoryOwnership(client, baseUrl, id, identity);
  if (issue12 && story.module !== ISSUE_12_PROBE_SCOPE.module)
    throw probeDenied();
  return story;
}

async function assertRunTask(
  client: ZentaoReadClient,
  baseUrl: URL,
  id: number,
  issue12?: boolean,
) {
  const expected = currentProbeTasks.get(client)?.get(id);
  if (!expected) throw probeDenied();
  const task = await readProbeTask(client, id);
  const scope = await readProbeExecutions(client, issue12);
  if (
    task.name !== expected.name ||
    task.openedBy !== expected.openedBy ||
    task.execution !== expected.execution ||
    task.story !== expected.story ||
    task.parent !== expected.parent ||
    (issue12 && task.module !== ISSUE_12_PROBE_SCOPE.module) ||
    !scope.executions.some(
      ({ id, project }) =>
        id === task.execution &&
        (task.project == null || task.project === project),
    )
  )
    throw probeDenied();
  await assertRunStory(client, baseUrl, expected.story, issue12);
  return task;
}

async function assertLifecyclePreflight(
  options: ProbeWriteContext,
  client: ZentaoReadClient,
  baseUrl: URL,
  request: LifecycleProbeRequest,
) {
  const { action, id } = request;
  if (
    action === "story.edit.fields" ||
    action === "story.change" ||
    action === "story.review" ||
    action === "story.reopen"
  ) {
    const story = await assertRunStory(client, baseUrl, id, options.issue12);
    if (
      action === "story.review" &&
      (!options.issue12 ||
        !["draft", "reviewing", "changing"].includes(story.status))
    )
      throw probeDenied();
    if (
      action === "story.edit.fields" &&
      request.body.module !== undefined &&
      ((options.issue12 &&
        request.body.module !== ISSUE_12_PROBE_SCOPE.module) ||
        !hasProbeOwnership(
          options.ownership,
          baseUrl,
          request.body.module,
          undefined,
        ))
    )
      throw probeDenied();
    return;
  }
  const task = await assertRunTask(client, baseUrl, id, options.issue12);
  if (options.issue12) {
    const from: Partial<
      Record<LifecycleProbeRequest["action"], readonly string[]>
    > = {
      "task.start": ["wait"],
      "task.pause": ["doing"],
      "task.restart": ["pause"],
      "task.cancel": ["wait", "doing", "pause"],
      "task.activate": ["done", "cancel", "closed"],
    };
    const allowed = from[action];
    if (allowed && !allowed.includes(task.status)) throw probeDenied();
  }
  if (action === "task.finish" && (!options.issue12 || task.status !== "doing"))
    throw probeDenied();
  if (
    action === "task.recordEffort" &&
    (!options.issue12 || !["doing", "pause"].includes(task.status))
  )
    throw probeDenied();
  if (action === "task.edit") {
    if (
      request.body.module !== undefined &&
      ((options.issue12 &&
        request.body.module !== ISSUE_12_PROBE_SCOPE.module) ||
        !hasProbeOwnership(
          options.ownership,
          baseUrl,
          request.body.module,
          undefined,
        ))
    )
      throw probeDenied();
    if (
      request.body.execution !== undefined &&
      request.body.execution !== task.execution
    ) {
      const { executions } = await readProbeExecutions(client, options.issue12);
      if (
        !executions.some(({ id }) => id === request.body.execution) ||
        task.story == null ||
        !(await readProbeExecutionStories(client, request.body.execution)).some(
          ({ id }) => id === task.story,
        )
      )
        throw probeDenied();
    }
  }
  if (
    action === "task.assign" &&
    options.preflight?.isAssigneeActive(
      baseUrl.href,
      request.body.assignedTo,
    ) !== true
  )
    throw probeDenied();
}

async function assertExecutionPreflight(
  options: ProbeWriteContext,
  client: ZentaoReadClient,
  baseUrl: URL,
  request: Extract<
    ProbeRequest,
    {
      action:
        | "task.create"
        | "task.create.subtask"
        | "task.close"
        | "story.linkExecution";
    }
  >,
): Promise<void> {
  const task =
    request.action === "task.close"
      ? await readProbeTask(client, request.id)
      : undefined;
  const executionId = task?.execution ?? request.id;
  const { executions } = await readProbeExecutions(client, options.issue12);
  const execution = executions.find(({ id }) => id === executionId);
  if (!execution) throw probeDenied();
  if (task) {
    if (task.project != null && task.project !== execution.project)
      throw probeDenied();
    if (
      task.module != null &&
      !hasProbeOwnership(options.ownership, baseUrl, task.module, undefined)
    )
      throw probeDenied();
    if (task.story != null)
      await assertProbeStoryOwnership(client, baseUrl, task.story);
    if (
      options.issue12 &&
      (task.module !== ISSUE_12_PROBE_SCOPE.module || task.story == null)
    )
      throw probeDenied();
  }
  if (request.action === "story.linkExecution") {
    await assertRunStory(
      client,
      baseUrl,
      request.body.stories[0],
      options.issue12,
    );
  }
  if (
    request.action === "task.create" ||
    request.action === "task.create.subtask"
  ) {
    const batch = "candidate" in request;
    const module = batch ? request.body.module[0] : request.body.module;
    const story = batch ? request.body.story[0] : request.body.story;
    const assignee = batch
      ? request.body.assignedTo[0]
      : request.body.assignedTo;
    if (
      (!batch && request.body.execution !== execution.id) ||
      (options.issue12 && module !== ISSUE_12_PROBE_SCOPE.module) ||
      !hasProbeOwnership(options.ownership, baseUrl, module, undefined) ||
      options.preflight?.isAssigneeActive(baseUrl.href, assignee) !== true
    )
      throw probeDenied();
    await assertRunStory(client, baseUrl, story, options.issue12);
    if (
      !(await readProbeExecutionStories(client, execution.id)).some(
        ({ id }) => id === story,
      )
    )
      throw probeDenied();
    if (batch) {
      const parent =
        request.action === "task.create.subtask"
          ? await assertRunTask(
              client,
              baseUrl,
              request.parent,
              options.issue12,
            )
          : await readProbeTask(client, request.parent);
      if (
        parent.execution !== execution.id ||
        parent.story !== story ||
        parent.module !== module ||
        parent.parent !== null ||
        parent.status === "closed" ||
        (parent.project != null && parent.project !== execution.project)
      )
        throw probeDenied();
    }
  }
}

async function sendApprovedProbeWrite(
  options: ProbeWriteContext,
  input: unknown,
  source: ProbeSender | ((route: ProbeRoute) => Promise<ProbeSender>),
): Promise<Response | typeof unknownWrite> {
  const { approval, client } = options;
  const binding = approvals.get(approval);
  const baseUrl = parseProbeBaseUrl(options.baseUrl);
  if (
    !binding ||
    baseUrl.href !== binding.baseUrl ||
    !probeSettings.safeParse(options.settings).success
  ) {
    throw probeDenied();
  }
  const request = parseWriteRequest(input);
  const route = routeFor(request);
  const encodedBody = encodeBody(request.body);
  if (
    request.action !== binding.action ||
    `${route.method} ${route.path}` !== binding.route ||
    hashBody(encodedBody) !== binding.bodyHash
  ) {
    throw probeDenied();
  }

  const timeoutMs = resolveZentaoTimeout(options.env);
  ensureApprovalLifetime(binding.expiresAt, options.clock());
  const live = typeof source === "function";
  if (request.action === "story.create") {
    assertDraftPreflight(options, baseUrl, request.body, live);
  } else {
    await assertIdPreflight(options, baseUrl, request);
  }

  // 从严格配方构造 URL。认证只作用于收到本次批准的实际请求。
  const url = new URL(route.path.slice(1), baseUrl);
  const { send, sessionToken } = live ? await source(route) : source;
  ensureApprovalLifetime(binding.expiresAt, options.clock());
  // 同步消耗批准，覆盖并发和发送后的不确定结果。
  if (!approvals.delete(approval)) throw probeDenied();
  if (
    (request.action === "requirement.linkStory" ||
      request.action === "requirement.unlinkStory") &&
    client
  ) {
    const links =
      attemptedRequirementLinks.get(client) ??
      new Map<number, "link" | "unlink">();
    if (request.action === "requirement.linkStory")
      links.set(request.body.stories[0], "link");
    else links.set(request.linkedStoryId, "unlink");
    attemptedRequirementLinks.set(client, links);
  }
  const controller = new AbortController();
  const expired = Promise.withResolvers<typeof unknownWrite>();
  const timer = setTimeout(() => {
    expired.resolve(unknownWrite);
    controller.abort();
  }, timeoutMs);

  try {
    const response = await Promise.race([
      send(url, {
        method: route.method,
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: encodedBody,
        signal: controller.signal,
      }),
      expired.promise,
    ]);
    if (response instanceof Response && client && sessionToken !== undefined) {
      receipts.set(response, {
        client,
        // 候选写入必须匹配批准中的标题与实际登录身份，避免误用响应中的旧 ID。
        created:
          request.action === "story.create"
            ? {
                title: request.body.title,
                openedBy: getReadClient(client).account,
              }
            : undefined,
        taskCreation:
          request.action === "task.create" ||
          request.action === "task.create.subtask"
            ? "candidate" in request
              ? "batch"
              : "single"
            : undefined,
        taskIdentity:
          request.action === "task.create" ||
          request.action === "task.create.subtask"
            ? {
                name:
                  "candidate" in request
                    ? request.body.name[0]
                    : request.body.name,
                openedBy: getReadClient(client).account,
                story:
                  "candidate" in request
                    ? request.body.story[0]
                    : request.body.story,
                execution: request.id,
                parent: "candidate" in request ? request.parent : null,
              }
            : undefined,
        nextStoryTitle:
          request.action === "story.edit.fields" ||
          request.action === "story.change"
            ? { id: request.id, title: request.body.title }
            : undefined,
        nextTaskName:
          request.action === "task.edit"
            ? { id: request.id, name: request.body.name }
            : undefined,
        sessionToken,
      });
    }
    return response;
  } catch {
    return unknownWrite;
  } finally {
    clearTimeout(timer);
  }
}

export function createProbeWriteSender(options: ProbeWriteOptions) {
  return (input: unknown) =>
    sendApprovedProbeWrite(options, input, { send: options.send });
}

export async function sendAuthenticatedProbeWrite(
  options: ProbeWriteContext & { client: ZentaoReadClient },
  input: unknown,
): Promise<Response | typeof unknownWrite> {
  const { baseUrl, getProbeSender } = getReadClient(options.client);
  if (parseProbeBaseUrl(options.baseUrl).href !== baseUrl) throw probeDenied();
  return withInstanceWriteLock(baseUrl, () =>
    sendApprovedProbeWrite(options, input, getProbeSender),
  );
}

const envelope = z.object({
  id: z.unknown().optional(),
  status: z.unknown().optional(),
  result: z.unknown().optional(),
  success: z.unknown().optional(),
  error: z.unknown().optional(),
  message: z.unknown().optional(),
  story: z.object({ id: z.unknown().optional() }).optional().catch(undefined),
  task: z.object({ id: z.unknown().optional() }).optional().catch(undefined),
  data: z.object({ id: z.unknown().optional() }).optional().catch(undefined),
  changes: z
    .object({
      objectID: z.unknown().optional(),
      objectList: z.unknown().optional(),
    })
    .optional()
    .catch(undefined),
});

function reportedStoryId(body: z.infer<typeof envelope>): number | undefined {
  const ids = new Set<number>();
  for (const input of [
    body.id,
    body.story?.id,
    body.task?.id,
    body.data?.id,
    body.changes?.objectID,
  ]) {
    const parsed = zId.safeParse(input);
    if (parsed.success) ids.add(parsed.data);
  }
  if (ids.size === 1) return ids.values().next().value;
}

function hasRecognizedFailure(body: z.infer<typeof envelope>): boolean {
  if (
    body.success === false ||
    body.status === "fail" ||
    body.status === "failed" ||
    body.status === "error" ||
    body.result === "error" ||
    body.result === "failure"
  ) {
    return true;
  }
  try {
    // v2 写入采用 status=success，通用解码同时兼容 result=success。
    const { result, status, error, message } = body;
    assertNoBusinessError(
      {
        result: result ?? (status === "success" ? "success" : undefined),
        error,
        message,
      },
      true,
    );
    return false;
  } catch {
    return true;
  }
}

export async function readProbeWriteResponse(response: Response): Promise<{
  body: unknown;
  createdStoryId?: number;
  createdTaskIds?: readonly number[];
  recognizedFailure: boolean;
  sessionToken?: string;
}> {
  const receipt = receipts.get(response);
  receipts.delete(response);
  let body: unknown;
  try {
    const text = await response.text();
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // 响应并非 JSON 时交由调用方回读确认。
  }
  const parsed = envelope.safeParse(body);
  const recognizedFailure = parsed.success && hasRecognizedFailure(parsed.data);
  const created = receipt?.created;
  const createdStoryId =
    created && parsed.success ? reportedStoryId(parsed.data) : undefined;
  let createdTaskIds: number[] | undefined;
  if (receipt?.taskCreation && parsed.success) {
    if (receipt.taskCreation === "single") {
      const id = reportedStoryId(parsed.data);
      if (id !== undefined) createdTaskIds = [id];
    } else {
      const list = z.array(zId).safeParse(parsed.data.changes?.objectList);
      if (list.success) createdTaskIds = [...new Set(list.data)];
    }
  }
  if (
    receipt &&
    created &&
    createdStoryId !== undefined &&
    response.ok &&
    !recognizedFailure
  ) {
    const stories =
      currentProbeStories.get(receipt.client) ??
      new Map<number, ProbeStoryIdentity>();
    stories.set(createdStoryId, created);
    currentProbeStories.set(receipt.client, stories);
  }
  if (receipt && response.ok && !recognizedFailure) {
    if (receipt.taskIdentity && createdTaskIds?.length === 1) {
      const [id] = createdTaskIds;
      const tasks =
        currentProbeTasks.get(receipt.client) ??
        new Map<number, typeof receipt.taskIdentity>();
      if (id !== undefined && !tasks.has(id))
        tasks.set(id, receipt.taskIdentity);
      currentProbeTasks.set(receipt.client, tasks);
    }
    if (receipt.nextStoryTitle) {
      const stories = currentProbeStories.get(receipt.client);
      const before = stories?.get(receipt.nextStoryTitle.id);
      if (before)
        stories?.set(receipt.nextStoryTitle.id, {
          ...before,
          title: receipt.nextStoryTitle.title,
        });
    }
    if (receipt.nextTaskName) {
      const tasks = currentProbeTasks.get(receipt.client);
      const before = tasks?.get(receipt.nextTaskName.id);
      if (before)
        tasks?.set(receipt.nextTaskName.id, {
          ...before,
          name: receipt.nextTaskName.name,
        });
    }
  }
  return {
    body,
    createdStoryId,
    createdTaskIds,
    recognizedFailure,
    sessionToken: receipt?.sessionToken,
  };
}
