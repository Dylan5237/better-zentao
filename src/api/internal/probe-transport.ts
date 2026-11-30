import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import {
  civilDate,
  formatLocalDate,
  parseZentaoDateTime,
} from "../../core/calendar.ts";
import {
  PROBE_APPROVAL_MAX_TTL_MS,
  PROBE_PRODUCT_ID,
  probeSettings,
  resolveZentaoTimeout,
} from "../../core/config.ts";
import { zBool, zId, zNullableId } from "../../core/dto/common.ts";
import { taskEffortColumns } from "../../core/dto/task-write.ts";
import type { StoryDetail } from "../../core/dto/story.ts";
import type { Task } from "../../core/dto/task.ts";
import type { TaskDetail } from "../../core/dto/task.ts";
import { BztError } from "../../core/errors.ts";
import { withInstanceWriteLock } from "../../core/http-policy.ts";
import type { ZentaoReadClient } from "../client.ts";
import { getStoryChangeForm, prepareStoryChangeBody } from "../story-change.ts";
import { getTaskExecutionTeam } from "../task-write.ts";
import { getTaskEfforts, listExecutionTasks } from "../task.ts";
import { assertNoBusinessError } from "./business-error.ts";
import {
  assertIsolatedProbeStory,
  assertProbeStoryOwnership,
  assertProbeStatisticsEnumeration,
  assertProbeTaskEditFacts,
  hasOpenProbePlan,
  hasProbeOwnership,
  ISSUE_12_PROBE_SCOPE,
  parseProbeBaseUrl,
  probeDenied,
  readProbeExecutions,
  readProbeExecutionStories,
  readProbeScopedTasks,
  readProbeRelationSet,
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
import { pageSchema } from "./read-page.ts";
import {
  prepareProbeStoryReview,
  readProbeStoryPair,
  readProbeStorySubmission,
  storyPairBaseline,
  unlinkStoryRequest,
  type StoryPairBaseline,
} from "./probe-story-actions.ts";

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
const relationKey = z.string().regex(/^(?:story|requirement|epic):[1-9]\d*$/u);
const linkBaseline = z.strictObject({
  forward: z.array(relationKey),
  reverse: z.array(relationKey),
});
const taskFields = {
  module: id,
  story: id,
  name: requiredText,
  type: z.literal("devel"),
  assignedTo: requiredText,
  pri: z.int().min(1).max(4),
  estimate: z.number().nonnegative().optional(),
  estStarted: civilDate,
  deadline: civilDate,
  desc: requiredText.refine(
    (text) =>
      text.startsWith("<!-- bzt:stage=dev -->") ||
      /<p[^>]*>\s*\[bzt:stage=dev\]\s*<\/p\s*>$/u.test(text.trim()),
  ),
};
const taskBody = z.strictObject({ execution: id, ...taskFields });
const completionTaskBody = taskBody.extend({
  type: z.literal("test"),
  desc: requiredText.regex(
    /<p[^>]*>\s*\[bzt:stage=(?:test|acceptance)\]\s*<\/p\s*>$/u,
  ),
});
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
  estimate: z.tuple([z.number().nonnegative()]),
  level: z.tuple([z.literal(0)]),
  isParent: z.tuple([z.literal(0)]),
});
const taskCloseIdentity = z.strictObject({
  name: requiredText,
  alternateName: requiredText.optional(),
  openedBy: requiredText,
  story: id,
  parent: z.union([id, z.null()]),
  execution: z.literal(ISSUE_12_PROBE_SCOPE.execution),
  project: z.literal(ISSUE_12_PROBE_SCOPE.project),
  module: z.literal(ISSUE_12_PROBE_SCOPE.module),
  status: z.enum(["wait", "doing", "pause", "cancel", "done"]),
  children: z
    .array(
      z.strictObject({
        id,
        name: requiredText,
        alternateName: requiredText.optional(),
        openedBy: requiredText,
      }),
    )
    .max(6),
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
    baseline: storyPairBaseline.optional(),
  }),
  unlinkStoryRequest,
  z.strictObject({
    action: z.literal("requirement.linkStory"),
    productId,
    id: z.literal(ISSUE_12_PROBE_SCOPE.requirement),
    body: linkBody,
    baseline: linkBaseline,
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
    action: z.literal("task.create"),
    ...storyRef,
    phase: z.enum(["test", "acceptance"]),
    body: completionTaskBody,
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
    identity: taskCloseIdentity.optional(),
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
    identity: z
      .strictObject({ title: requiredText, openedBy: requiredText })
      .optional(),
  }),
  z.strictObject({
    action: z.literal("story.close.done"),
    ...storyRef,
    body: z.strictObject({ closedReason: z.literal("done") }),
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
    case "story.close.done":
      return postRoute(
        `/api.php/v1/stories/${id}/close`,
        "/api.php/v1/stories/{id}/close",
        id,
      );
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
    case "story.unlinkStory": {
      const path = "/api.php/v2/story/linkStory";
      return postRoute(
        `${path}?storyID=${id}&type=remove&linkedStoryID=${request.linkedStoryId}`,
        path,
        id,
      );
    }
    case "requirement.unlinkStory": {
      // ZenTao 22.6 requirement::linkStory delegates the remove branch to story::linkStory.
      const path = "/api.php/v2/requirement/linkStory";
      return postRoute(
        `${path}?storyID=${id}&type=remove&linkedStoryID=${request.linkedStoryId}`,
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
  isStoryDoneEligible?(story: StoryDetail): Promise<boolean>;
  canCreateCompletionStage?(
    phase: "test" | "acceptance",
    story: StoryDetail,
  ): boolean;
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
  readonly issue12Reviewer?: string | undefined;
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
    preflightProof?: string;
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
    linkedRequirementStory?: number;
    linkedIssueStory?: boolean;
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
interface RequirementLinkAttempt {
  readonly baseline: z.output<typeof linkBaseline>;
  accepted: boolean;
  unlinkAttempted: boolean;
}
const attemptedRequirementLinks = new WeakMap<
  ZentaoReadClient,
  Map<number, RequirementLinkAttempt>
>();

function exactLinks(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  return (
    actual.length === expected.length &&
    actual.every((id) => expected.includes(id))
  );
}

interface IssueStoryLinkAttempt {
  readonly id: number;
  readonly peer: number;
  readonly baseline: StoryPairBaseline;
  accepted: boolean;
  unlinkAttempted: boolean;
}
const attemptedIssueStoryLinks = new WeakMap<
  ZentaoReadClient,
  IssueStoryLinkAttempt
>();
const attemptedStorySubmissions = new WeakSet<ZentaoReadClient>();

function exactStoryPair(
  actual: StoryPairBaseline,
  expected: StoryPairBaseline,
): boolean {
  return (["forward", "reverse"] as const).every(
    (side) =>
      actual[side].length === expected[side].length &&
      actual[side].every((link) => expected[side].includes(link)),
  );
}

function relationPreflightChanged(linking: boolean): BztError {
  const reason = linking
    ? "当前双向关联与本轮基线不一致，或已有一次关联记录，已跳过建立关联。"
    : "双向关联与本轮记录不一致，或无法确认这条关联仍可由本轮撤销，已保留现场待核对。";
  return new BztError("PERMISSION_DENIED", reason, {
    probeGuard: "storyRelation",
  });
}

function encodePreflightProof(request: ProbeRequest): string | undefined {
  if (request.action === "story.change") return JSON.stringify(request.basis);
  if (
    request.action === "requirement.linkStory" ||
    (request.action === "story.linkStory" && request.baseline !== undefined)
  )
    return JSON.stringify(request.baseline);
  if (
    (request.action === "task.close" || request.action === "story.close") &&
    request.identity
  )
    return JSON.stringify(request.identity);
  if (request.action === "task.create" && "phase" in request)
    return request.phase;
}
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

function encodeBody(request: ProbeRequest): string {
  const { action } = request;
  const body =
    action === "task.recordEffort"
      ? taskEffortColumns(request.body)
      : action === "task.pause" ||
          action === "task.cancel" ||
          action === "task.close"
        ? { ...request.body, comment: "" }
        : request.body;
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
    bodyHash: hashBody(encodeBody(request)),
    preflightProof: encodePreflightProof(request),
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
  if (request.action === "story.close.done") {
    if (!client || !options.issue12) throw probeDenied();
    const current = await assertRunStory(client, baseUrl, request.id, true);
    if ((await options.preflight?.isStoryDoneEligible?.(current)) !== true)
      throw probeDenied();
    await assertIsolatedProbeStory(client, current);
    return;
  }
  if (request.action === "story.close" && options.issue12) {
    if (!client || request.identity?.openedBy !== getReadClient(client).account)
      throw probeDenied();
    const story = await assertProbeStoryOwnership(
      client,
      baseUrl,
      request.id,
      request.identity,
    );
    await assertIsolatedProbeStory(client, story);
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
    const forward = await readProbeRelationSet(
      client,
      request.id,
      "requirement",
    );
    const reverse = await readProbeRelationSet(client, sr, "story");
    const toStory = `story:${sr}`;
    const toRequirement = `requirement:${request.id}`;
    const attempt = attemptedRequirementLinks.get(client)?.get(sr);
    if (linking) {
      if (
        attempt ||
        forward.includes(toStory) ||
        reverse.includes(toRequirement) ||
        !exactLinks(forward, request.baseline.forward) ||
        !exactLinks(reverse, request.baseline.reverse)
      )
        throw relationPreflightChanged(true);
    } else if (
      !attempt?.accepted ||
      attempt.unlinkAttempted ||
      !exactLinks(forward, [...attempt.baseline.forward, toStory]) ||
      !exactLinks(reverse, [...attempt.baseline.reverse, toRequirement])
    )
      throw relationPreflightChanged(false);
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
  if (
    request.action === "story.linkStory" ||
    request.action === "story.unlinkStory"
  ) {
    if (!client || getReadClient(client).baseUrl !== baseUrl.href)
      throw probeDenied();
    const linking = request.action === "story.linkStory";
    const peer = linking ? request.body.stories[0] : request.linkedStoryId;
    if (request.id === peer) throw probeDenied();
    const [other, story] = await Promise.all([
      assertRunStory(client, baseUrl, peer, options.issue12),
      assertRunStory(client, baseUrl, request.id, options.issue12),
    ]);
    if (
      options.issue12 &&
      (other.status === "closed" || story.status === "closed")
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "其中一条需求已关闭，已跳过关联操作。",
        {
          probeGuard: "storyRelation",
        },
      );
    if (linking && !options.issue12 && request.baseline === undefined) return;
    if (!options.issue12) throw probeDenied();
    const current = await readProbeStoryPair(client, request.id, peer);
    const attempt = attemptedIssueStoryLinks.get(client);
    if (linking) {
      if (
        attempt ||
        !request.baseline ||
        !exactStoryPair(current, request.baseline) ||
        [...current.forward, ...current.reverse].some(
          (link) =>
            link.endsWith(":" + request.id) || link.endsWith(":" + peer),
        )
      )
        throw relationPreflightChanged(true);
    } else if (
      !attempt?.accepted ||
      attempt.unlinkAttempted ||
      attempt.id !== request.id ||
      attempt.peer !== peer ||
      !exactStoryPair(current, {
        forward: [...attempt.baseline.forward, "story:" + peer],
        reverse: [...attempt.baseline.reverse, "story:" + request.id],
      })
    )
      throw relationPreflightChanged(false);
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
  }
  if (
    request.action !== "story.close" &&
    (options.issue12 || request.action !== "story.assign")
  ) {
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
  if (options.issue12 && request.action !== "story.comment") {
    if (!client) throw probeDenied();
    await assertIsolatedProbeStory(client, story, routeFor(request).method);
  }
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
  const task = await readProbeTask(client, id, true);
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

function isSingleLeaf(task: TaskDetail) {
  const expectedPath =
    task.parent === null ? `,${task.id},` : `,${task.parent},${task.id},`;
  return (
    !task.isParent &&
    !task.children.length &&
    !task.team.length &&
    task.mode === null &&
    task.fromBug === null &&
    task.path === expectedPath
  );
}

async function readTaskChildren(client: ZentaoReadClient, task: TaskDetail) {
  const list = await listExecutionTasks(client, task.execution);
  const active = list.items.filter(({ deleted }) => !deleted);
  if (
    list.truncated ||
    !active.some(
      (row) =>
        row.id === task.id &&
        row.parent === task.parent &&
        row.execution === task.execution &&
        row.story === task.story,
    )
  )
    throw probeDenied();
  return active.filter(({ parent }) => parent === task.id);
}

async function assertRunLeaf(
  client: ZentaoReadClient,
  baseUrl: URL,
  task: TaskDetail,
  issue12?: boolean,
) {
  if (!isSingleLeaf(task) || (await readTaskChildren(client, task)).length)
    throw probeDenied();
  if (task.parent === null) return;
  const parent = await assertRunTask(client, baseUrl, task.parent, issue12);
  const children = await readTaskChildren(client, parent);
  if (
    !parent.isParent ||
    parent.parent !== null ||
    parent.story !== task.story ||
    parent.execution !== task.execution ||
    parent.team.length ||
    parent.mode !== null ||
    parent.fromBug !== null ||
    parent.path !== `,${parent.id},` ||
    children.length !== 1 ||
    children[0]?.id !== task.id ||
    parent.children.length !== 1 ||
    parent.children[0]?.id !== task.id
  )
    throw probeDenied();
}

const taskScopeStatus = {
  id: zId,
  status: z.string(),
  deleted: zBool.optional(),
};
const leafExecution = z.object({
  ...taskScopeStatus,
  project: zId,
  path: z.string().optional(),
});
const projectStatus = z.object({
  project: z.object({
    ...taskScopeStatus,
    parent: zNullableId,
    path: z.string().optional(),
  }),
});
const programStatus = z.object({ ...taskScopeStatus, parent: zNullableId });

async function assertTaskStatsScope(
  client: ZentaoReadClient,
  task: Pick<TaskDetail, "project" | "execution">,
) {
  const deny = (message: string) =>
    new BztError("PERMISSION_DENIED", message, {
      probeGuard: "taskStatsScope",
    });
  const { http } = getReadClient(client);
  const { project, execution } = task;
  if (project == null)
    throw deny("缺少可信的任务所属项目，已跳过可能重算统计的动作。");
  // Native refreshProjectStats recalculates every execution and each node on its path.
  const [catalog, detail] = await Promise.all([
    http
      .read(
        {
          pathTemplate: "/api.php/v1/projects/{id}/executions",
          params: { id: project },
          query: { status: "all", limit: 2, page: 1 },
        },
        pageSchema("executions", leafExecution),
      )
      .catch(() => undefined),
    http
      .read(
        {
          pathTemplate: "/api.php/v1/executions/{id}",
          params: { id: execution },
        },
        leafExecution,
      )
      .catch(() => undefined),
  ]);
  if (!catalog || catalog.total !== catalog.items.length)
    throw deny("缺少完整的项目执行目录，已跳过可能重算统计的动作。");
  const active = catalog.items.filter(({ deleted }) => !deleted);
  if (active.some((row) => row.id !== execution || row.project !== project))
    throw deny("项目含本轮未批准的执行，已跳过可能重算其统计的动作。");
  if (
    active.length !== 1 ||
    detail?.id !== execution ||
    detail.project !== project ||
    detail.deleted ||
    !detail.path ||
    !/^(?:,[1-9]\d*)+,$/u.test(detail.path) ||
    !detail.path.endsWith(`,${execution},`)
  )
    throw deny("缺少可信的原生执行统计路径，已跳过可能重算统计的动作。");
  if (
    detail.path !== `,${execution},` &&
    detail.path !== `,${project},${execution},`
  )
    throw deny(
      "原生执行统计路径包含本轮未批准的上级，已跳过可能重算其统计的动作。",
    );
  assertProbeStatisticsEnumeration();
}

export async function assertProbeSubtaskScope(
  client: ZentaoReadClient,
  parent: Pick<TaskDetail, "id" | "project" | "execution">,
) {
  const { http } = getReadClient(client);
  const deny = (message: string) =>
    new BztError("RULE_VIOLATION", message, { probeGuard: "taskSubtask" });
  const execution = await http
    .read(
      {
        pathTemplate: "/api.php/v1/executions/{id}",
        params: { id: parent.execution },
      },
      leafExecution.extend({ type: z.string().min(1) }),
    )
    .catch(() => undefined);
  if (
    !execution ||
    execution.id !== parent.execution ||
    execution.project !== parent.project ||
    execution.deleted ||
    !["wait", "doing"].includes(execution.status)
  )
    throw deny("缺少当前原生执行类型、状态或归属，已跳过拆分。");
  if (execution.type === "kanban") throw deny("原生看板执行不允许拆分父任务。");
  if (execution.type !== "sprint" && execution.type !== "stage")
    throw deny("当前执行类型尚无合法拆分证据。");
  const menu = await http
    .read(
      {
        pathTemplate: "/api.php/v1/tasks/{id}",
        params: { id: parent.id },
        objectId: parent.id,
        schemaFields: ["id", "execution", "operateMenu"],
      },
      z.object({ id: zId, execution: zId, operateMenu: z.array(z.string()) }),
    )
    .catch(() => undefined);
  if (
    !menu ||
    menu.id !== parent.id ||
    menu.execution !== parent.execution ||
    !menu.operateMenu.some((action) => action.toLowerCase() === "batchcreate")
  )
    throw deny("当前父任务未证明允许原生拆分，已跳过。");
  await assertTaskStatsScope(client, parent);
}

async function assertTaskParentsAlreadyStarted(
  client: ZentaoReadClient,
  task: Pick<TaskDetail, "project" | "execution">,
) {
  const deny = (message: string) =>
    new BztError("PERMISSION_DENIED", message, {
      probeGuard: "taskParentStatus",
    });
  const { http } = getReadClient(client);
  const execution = await http.read(
    {
      pathTemplate: "/api.php/v1/executions/{id}",
      params: { id: task.execution },
    },
    leafExecution,
  );
  if (
    execution.id !== task.execution ||
    execution.project !== task.project ||
    execution.deleted
  )
    throw deny("原生执行归属已变化，未派发同步上级状态的动作。");
  if (execution.status !== "doing")
    throw deny("原生执行未处于进行中，已跳过可能推进其状态的动作。");
  const { project } = await http.read(
    {
      pathTemplate: "/api.php/v2/project/view",
      query: { projectID: execution.project },
    },
    projectStatus,
  );
  if (project.id !== execution.project || project.deleted)
    throw deny("原生项目归属已变化，未派发同步上级状态的动作。");
  if (project.status !== "doing")
    throw deny("原生项目未处于进行中，已跳过可能推进其状态的动作。");
  if (project.parent === null) return;
  // syncProgramStatus consumes the DB path, so verify that exact ancestry and every status.
  if (!project.path || !/^(?:,[1-9]\d*)+,$/u.test(project.path))
    throw deny("缺少可核对的项目集归属，已跳过可能推进上级状态的动作。");
  const path = project.path.slice(1, -1).split(",").map(Number);
  if (
    path.length > 16 ||
    new Set(path).size !== path.length ||
    path.pop() !== project.id ||
    path.at(-1) !== project.parent
  )
    throw deny("原生项目集路径不一致，已跳过可能推进上级状态的动作。");
  for (const [position, id] of path.entries()) {
    const program = await http.read(
      {
        pathTemplate: "/api.php/v1/programs/{id}",
        params: { id },
      },
      programStatus,
    );
    if (
      program.id !== id ||
      program.parent !== (path[position - 1] ?? null) ||
      !["doing", "suspended", "closed", "done"].includes(program.status) ||
      program.deleted
    )
      throw deny("项目集归属或状态不允许在本轮同步上级，已跳过。");
  }
}

export async function assertProbeCompletionScope(client: ZentaoReadClient) {
  await assertTaskParentsAlreadyStarted(client, ISSUE_12_PROBE_SCOPE);
  await assertTaskStatsScope(client, ISSUE_12_PROBE_SCOPE);
}

async function assertTaskActionFacts(
  options: ProbeWriteContext,
  client: ZentaoReadClient,
  task: TaskDetail,
  request: LifecycleProbeRequest,
) {
  const { action } = request;
  if (action === "task.edit") {
    if (!isSingleLeaf(task)) throw probeDenied();
    const estimate = await assertProbeTaskEditFacts(client, task);
    if (
      request.body.estimate !== estimate ||
      (request.body.estimate > 0 && task.left !== request.body.estimate)
    )
      await assertTaskStatsScope(client, task);
    return;
  }
  if (action === "task.activate") {
    const { body } = request;
    if (
      task.left !== body.left ||
      body.assignedTo !== getReadClient(client).account ||
      (body.status === "doing" && task.realStarted == null) ||
      body.status !==
        (task.realStarted == null && task.status === "cancel"
          ? "wait"
          : "doing")
    )
      throw probeDenied();
    return;
  }
  if (
    action !== "task.start" &&
    action !== "task.restart" &&
    action !== "task.recordEffort" &&
    action !== "task.finish"
  )
    return;
  const { account, timezone } = getReadClient(client);
  if (
    task.assignedTo !== account ||
    task.consumed === null ||
    task.left == null ||
    task.left <= 0
  )
    throw probeDenied();
  const now = options.clock();
  if (action === "task.start" || action === "task.restart") {
    const { body } = request;
    const began = parseZentaoDateTime(body.realStarted, timezone);
    if (
      began == null ||
      began > now ||
      body.assignedTo !== task.assignedTo ||
      body.consumed !== task.consumed ||
      body.left !== task.left ||
      (action === "task.restart"
        ? began !== task.realStarted
        : task.realStarted != null && began !== task.realStarted)
    )
      throw probeDenied();
  } else {
    if (task.realStarted == null || task.realStarted > now) throw probeDenied();
    if (action === "task.recordEffort") {
      const { date } = request.body;
      const entries = await getTaskEfforts(client, task.id);
      if (
        date < formatLocalDate(task.realStarted, timezone) ||
        date > formatLocalDate(now, timezone) ||
        entries.some((row) => row.date > date)
      )
        throw probeDenied();
    } else {
      const { body } = request;
      const began = parseZentaoDateTime(body.realStarted, timezone);
      const ended = parseZentaoDateTime(body.finishedDate, timezone);
      if (
        began !== task.realStarted ||
        ended == null ||
        ended > now ||
        task.consumed + body.currentConsumed <= 0
      )
        throw probeDenied();
    }
  }
  await assertTaskParentsAlreadyStarted(client, task);
  if (action === "task.recordEffort" || action === "task.finish")
    await assertTaskStatsScope(client, task);
}

function storyFormChanged(reason: string) {
  return new BztError(
    "RULE_VIOLATION",
    "原生表单" + reason + "，本次操作已跳过。",
    { probeGuard: "storyNativeForm" },
  );
}

// 仅标记发送前的表单读取。请求发出后的同类回读错误仍应进入 unknown。
function unavailableStoryForm(error: unknown): never {
  if (
    error instanceof BztError &&
    ["ZENTAO_SCHEMA_MISMATCH", "PERMISSION_DENIED", "RULE_VIOLATION"].includes(
      error.code,
    )
  ) {
    throw new BztError(
      error.code,
      "发送前无法核对原生表单的孪生关系、字段或审核资格，本次操作已跳过。",
      { probeGuard: "storyNativeForm" },
    );
  }
  throw error;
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
    action === "story.submitReview" ||
    action === "story.review" ||
    action === "story.reopen"
  ) {
    const story = await assertRunStory(client, baseUrl, id, options.issue12);
    if (action === "story.change") {
      const form = await getStoryChangeForm(client, id).catch(
        unavailableStoryForm,
      );
      if (
        story.module === null ||
        story.module === undefined ||
        story.version !== request.basis.version ||
        story.lastEditedDate !== request.basis.editedAt ||
        request.body.reviewer.some(
          (reviewer) =>
            (reviewer !== getReadClient(client).account &&
              reviewer !== options.issue12Reviewer) ||
            !options.preflight?.isAssigneeActive(baseUrl.href, reviewer),
        )
      )
        throw storyFormChanged("的版本、模块、修改时间或审核人已变化");
      let body;
      try {
        body = prepareStoryChangeBody(
          form,
          { id, product: PROBE_PRODUCT_ID, module: story.module },
          request.basis,
          request.body,
        );
      } catch (error) {
        return unavailableStoryForm(error);
      }
      if (encodeBody({ ...request, body }) !== encodeBody(request))
        throw storyFormChanged("的变更保留字段与预览不一致");
    }
    if (action === "story.submitReview") {
      const [reviewer] = request.body.reviewer;
      if (
        !options.issue12 ||
        attemptedStorySubmissions.has(client) ||
        (reviewer !== getReadClient(client).account &&
          reviewer !== options.issue12Reviewer)
      )
        throw probeDenied();
      if (
        story.status !== "draft" ||
        !options.preflight?.isAssigneeActive(baseUrl.href, reviewer)
      )
        throw storyFormChanged("的草稿状态或所选审核人资格已变化");
      const form = await readProbeStorySubmission(client, id, reviewer).catch(
        unavailableStoryForm,
      );
      if (form.status !== "draft" || !form.reviewerAllowed)
        throw storyFormChanged("的草稿状态或所选审核人资格已变化");
    }
    if (action === "story.review") {
      if (!options.issue12) throw probeDenied();
      if (story.status !== "reviewing" || story.version !== 1)
        throw storyFormChanged("的首次审核状态或版本已变化");
      const account = getReadClient(client).account;
      const form = await readProbeStorySubmission(client, id).catch(
        unavailableStoryForm,
      );
      const submitted = form.actions.reduce(
        (max, entry) =>
          entry.actor === account &&
          entry.action.toLowerCase() === "submitreview" &&
          entry.history?.some(
            ({ field, old, new: next }) =>
              field === "status" && old === "draft" && next === "reviewing",
          )
            ? Math.max(max, entry.id)
            : max,
        0,
      );
      if (
        form.status !== "reviewing" ||
        form.currentReviewers.length !== 1 ||
        form.currentReviewers[0] !== account ||
        submitted === 0 ||
        form.actions.some(
          ({ action, actor, id }) =>
            id > submitted &&
            actor === account &&
            action.toLowerCase() === "reviewed",
        )
      )
        throw storyFormChanged("的待审人、送审历史或审核状态已变化");
      const body = await prepareProbeStoryReview(
        client,
        id,
        request.body.result,
        request.body.comment,
      ).catch(unavailableStoryForm);
      if (encodeBody({ ...request, body }) !== encodeBody(request))
        throw storyFormChanged("的审核保留字段与预览不一致");
    }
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
    if (options.issue12)
      await assertIsolatedProbeStory(client, story, routeFor(request).method);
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
  if (action === "task.start" && !options.issue12) throw probeDenied();
  if (action === "task.finish" && (!options.issue12 || task.status !== "doing"))
    throw probeDenied();
  if (
    action === "task.recordEffort" &&
    (!options.issue12 || task.status !== "doing")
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
    (request.executionId !== task.execution ||
      !["wait", "doing", "pause"].includes(task.status) ||
      options.preflight?.isAssigneeActive(
        baseUrl.href,
        request.body.assignedTo,
      ) !== true ||
      !(await getTaskExecutionTeam(client, task.execution)).includes(
        request.body.assignedTo,
      ))
  )
    throw probeDenied();
  await assertTaskActionFacts(options, client, task, request);
  await assertRunLeaf(client, baseUrl, task, options.issue12);
  const latest = await readProbeTask(client, id, true);
  if (
    !isSingleLeaf(latest) ||
    latest.name !== task.name ||
    latest.parent !== task.parent ||
    latest.story !== task.story ||
    latest.project !== task.project ||
    latest.execution !== task.execution ||
    latest.module !== task.module ||
    latest.openedBy !== task.openedBy ||
    latest.assignedTo !== task.assignedTo ||
    latest.status !== task.status ||
    latest.realStarted !== task.realStarted ||
    latest.consumed !== task.consumed ||
    latest.left !== task.left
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
  if (request.action === "task.close" && options.issue12) {
    const { identity, candidate } = request;
    if (!identity || (candidate !== "cancel" && candidate !== "v2"))
      throw probeDenied();
    if (
      candidate === "cancel"
        ? !["wait", "doing", "pause"].includes(identity.status)
        : !["cancel", "done"].includes(identity.status)
    )
      throw probeDenied();
    const { executions } = await readProbeExecutions(client, true);
    if (
      !executions.some(
        ({ id, project }) =>
          id === identity.execution && project === identity.project,
      )
    )
      throw probeDenied();
    await assertRunStory(client, baseUrl, identity.story, true);
    const registered = new Map(
      identity.children.map((child) => [child.id, child]),
    );
    if (
      registered.size !== identity.children.length ||
      (identity.parent !== null && registered.size !== 0)
    )
      throw probeDenied();
    const matchesChild = (
      child: Pick<
        Task,
        | "id"
        | "name"
        | "openedBy"
        | "status"
        | "isParent"
        | "deleted"
        | "parent"
        | "story"
        | "execution"
        | "module"
        | "project"
        | "product"
      >,
    ) => {
      const expected = registered.get(child.id);
      return (
        expected !== undefined &&
        !child.deleted &&
        !child.isParent &&
        child.status === "closed" &&
        child.parent === request.id &&
        child.story === identity.story &&
        child.execution === identity.execution &&
        child.module === identity.module &&
        (child.project == null || child.project === identity.project) &&
        (child.product == null || child.product === PROBE_PRODUCT_ID) &&
        child.openedBy === expected.openedBy &&
        (child.name === expected.name || child.name === expected.alternateName)
      );
    };
    const onlyRegisteredChildren = (children: readonly Task[]) =>
      children.length === registered.size &&
      new Set(children.map(({ id }) => id)).size === children.length &&
      children.every(matchesChild);
    const active = (await readProbeScopedTasks(client)).filter(
      (task) => !task.deleted,
    );
    if (
      !active.some(({ id }) => id === request.id) ||
      !onlyRegisteredChildren(
        active.filter(({ parent }) => parent === request.id),
      ) ||
      active.some(({ parent }) => parent != null && registered.has(parent))
    )
      throw probeDenied();
    if (identity.parent !== null) {
      const parentId = identity.parent;
      const registry = currentProbeTasks.get(client)?.get(parentId);
      const listed = active.find(({ id }) => id === parentId);
      const ancestor = await readProbeTask(client, parentId, true).catch(
        () => undefined,
      );
      const child = ancestor?.children[0];
      const directChildren = active.filter(({ parent }) => parent === parentId);
      if (
        !registry ||
        !listed ||
        !ancestor ||
        !ancestor.isParent ||
        !["wait", "doing", "pause", "done", "cancel"].includes(
          ancestor.status,
        ) ||
        ancestor.status !== listed.status ||
        registry.parent !== null ||
        ancestor.parent !== null ||
        listed.parent !== null ||
        ancestor.path !== `,${parentId},` ||
        registry.story !== identity.story ||
        ancestor.story !== identity.story ||
        listed.story !== identity.story ||
        registry.execution !== identity.execution ||
        ancestor.execution !== identity.execution ||
        ancestor.project !== identity.project ||
        (listed.project != null && listed.project !== identity.project) ||
        ancestor.module !== identity.module ||
        listed.module !== identity.module ||
        ancestor.openedBy !== registry.openedBy ||
        listed.openedBy !== registry.openedBy ||
        ancestor.name !== registry.name ||
        listed.name !== registry.name ||
        directChildren.length !== 1 ||
        directChildren[0]?.id !== request.id ||
        ancestor.children.length !== 1 ||
        child?.id !== request.id ||
        child.deleted ||
        child.parent !== parentId ||
        child.story !== identity.story ||
        child.execution !== identity.execution ||
        child.module !== identity.module ||
        child.status !== identity.status ||
        child.openedBy !== identity.openedBy ||
        (child.name !== identity.name && child.name !== identity.alternateName)
      ) {
        throw new BztError(
          "PERMISSION_DENIED",
          "无法核对本轮任务祖先的身份、归属、路径或可收尾状态。",
          { probeGuard: "taskCleanupAncestor" },
        );
      }
    }
    for (const id of registered.keys()) {
      const child = await readProbeTask(client, id, true);
      if (
        !matchesChild(child) ||
        child.path !== `,${request.id},${id},` ||
        child.project !== identity.project ||
        child.children.some((task) => !task.deleted)
      )
        throw probeDenied();
    }
    // 在所有其他归属检查之后重读任务，避免回读取消与关闭发送之间改挂对象。
    const latest = await readProbeTask(client, request.id, true);
    const path =
      identity.parent === null
        ? `,${request.id},`
        : `,${identity.parent},${request.id},`;
    if (
      latest.story !== identity.story ||
      latest.parent !== identity.parent ||
      latest.execution !== identity.execution ||
      latest.module !== identity.module ||
      latest.project !== identity.project ||
      latest.path !== path ||
      latest.openedBy !== identity.openedBy ||
      latest.status !== identity.status ||
      latest.isParent !== registered.size > 0 ||
      !onlyRegisteredChildren(
        latest.children.filter((task) => !task.deleted),
      ) ||
      (latest.name !== identity.name && latest.name !== identity.alternateName)
    )
      throw probeDenied();
    return;
  }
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
    const story = await assertRunStory(
      client,
      baseUrl,
      request.body.stories[0],
      options.issue12,
    );
    if (options.issue12) await assertIsolatedProbeStory(client, story);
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
    const subject = await assertRunStory(
      client,
      baseUrl,
      story,
      options.issue12,
    );
    if (
      !(await readProbeExecutionStories(client, execution.id)).some(
        ({ id }) => id === story,
      )
    )
      throw probeDenied();
    if (request.action === "task.create" && "phase" in request) {
      if (
        !options.issue12 ||
        !request.body.desc.includes(`[bzt:stage=${request.phase}]`) ||
        options.preflight?.canCreateCompletionStage?.(
          request.phase,
          subject,
        ) !== true
      )
        throw probeDenied();
      await assertProbeCompletionScope(client);
    }
    if (batch) {
      const parent = await assertRunTask(
        client,
        baseUrl,
        request.parent,
        options.issue12,
      );
      if (
        parent.execution !== execution.id ||
        parent.story !== story ||
        parent.module !== module ||
        parent.project !== execution.project ||
        parent.parent !== null ||
        !isSingleLeaf(parent) ||
        parent.status !== "wait" ||
        parent.consumed !== 0 ||
        parent.realStarted != null ||
        (await readTaskChildren(client, parent)).length !== 0 ||
        (await getTaskEfforts(client, parent.id)).length !== 0
      )
        throw probeDenied();
      const latest = await readProbeTask(client, parent.id, true);
      if (
        !isSingleLeaf(latest) ||
        latest.status !== "wait" ||
        latest.consumed !== 0 ||
        latest.realStarted != null ||
        latest.parent !== null ||
        latest.story !== parent.story ||
        latest.execution !== parent.execution ||
        latest.module !== parent.module ||
        latest.project !== parent.project ||
        latest.openedBy !== parent.openedBy ||
        latest.name !== parent.name
      )
        throw probeDenied();
      await assertProbeSubtaskScope(client, latest);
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
  const encodedBody = encodeBody(request);
  if (
    request.action !== binding.action ||
    `${route.method} ${route.path}` !== binding.route ||
    hashBody(encodedBody) !== binding.bodyHash ||
    encodePreflightProof(request) !== binding.preflightProof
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
    if (request.action === "requirement.linkStory") {
      const links =
        attemptedRequirementLinks.get(client) ??
        new Map<number, RequirementLinkAttempt>();
      links.set(request.body.stories[0], {
        baseline: request.baseline,
        accepted: false,
        unlinkAttempted: false,
      });
      attemptedRequirementLinks.set(client, links);
    } else {
      const attempt = attemptedRequirementLinks
        .get(client)
        ?.get(request.linkedStoryId);
      if (!attempt) throw probeDenied();
      attempt.unlinkAttempted = true;
    }
  }
  if (client && options.issue12) {
    if (request.action === "story.submitReview")
      attemptedStorySubmissions.add(client);
    if (request.action === "story.linkStory" && request.baseline) {
      attemptedIssueStoryLinks.set(client, {
        id: request.id,
        peer: request.body.stories[0],
        baseline: request.baseline,
        accepted: false,
        unlinkAttempted: false,
      });
    } else if (request.action === "story.unlinkStory") {
      const attempt = attemptedIssueStoryLinks.get(client);
      if (!attempt) throw probeDenied();
      attempt.unlinkAttempted = true;
    }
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
        linkedRequirementStory:
          request.action === "requirement.linkStory"
            ? request.body.stories[0]
            : undefined,
        linkedIssueStory:
          options.issue12 === true && request.action === "story.linkStory",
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
    if (
      receipt.linkedIssueStory &&
      parsed.success &&
      (parsed.data.result === "success" || parsed.data.status === "success")
    ) {
      const attempt = attemptedIssueStoryLinks.get(receipt.client);
      if (attempt) attempt.accepted = true;
    }
    if (receipt.linkedRequirementStory !== undefined) {
      const attempt = attemptedRequirementLinks
        .get(receipt.client)
        ?.get(receipt.linkedRequirementStory);
      if (attempt) attempt.accepted = true;
    }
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
