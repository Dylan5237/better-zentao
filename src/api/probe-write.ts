import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { PROBE_PRODUCT_ID } from "../core/config-checks.ts";
import type { Action } from "../core/dto/action.ts";
import type { Bug } from "../core/dto/bug.ts";
import type { RequiredFieldsMap } from "../core/dto/metadata.ts";
import { zCount, zId } from "../core/dto/common.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import type { ZentaoReadClient } from "./client.ts";
import { createCaptureFixtures } from "./internal/capture-fixture.ts";
import {
  getProbeOwnershipOptions,
  ISSUE_12_PROBE_SCOPE as issue12Scope,
  readProbeExecutionStories,
  readProbeExecutions,
  readProbeOpenBugs,
  readProbeScopedTasks,
  readProbeOwnership,
  readProbeRelationSet,
  readProbeStoryLinks,
  readProbeTask,
  assertProbeTaskEditFacts,
} from "./internal/probe-scope.ts";
import {
  assertProbeCompletionScope,
  assertProbeSubtaskScope,
  createProbeWriteApproval,
  getProbeWriteRoute,
  readProbeWriteResponse,
  sendAuthenticatedProbeWrite,
} from "./internal/probe-transport.ts";
import type { LifecycleProbeRequest } from "./internal/probe-lifecycle.ts";
import {
  isManualProbeAction as isManualAction,
  parseManualProbeRequest as parseManualRequest,
} from "./internal/probe-lifecycle.ts";
import type { ManualProbeRequest } from "./internal/probe-lifecycle.ts";
import type { ExtendedProbeRequest } from "./internal/probe-transport.ts";
import {
  prepareProbeStoryReview,
  readProbeStoryPair,
  readProbeStorySubmission,
} from "./internal/probe-story-actions.ts";
import { getReadClient } from "./internal/read-client.ts";
import { assertSanitizedJson } from "./internal/fixture-sensitivity.ts";
import { getRequiredFields, listUsers } from "./org.ts";
import type { SanitizedFixture } from "./probe-capture.ts";

export const ISSUE_12_PROBE_SCOPE = Object.freeze({ ...issue12Scope });
export type ManualProbeAction = ManualProbeRequest["action"];
export type ProbeCompletionPhase = "test" | "acceptance";

export function isManualProbeAction(
  action: string,
): action is ManualProbeAction {
  return isManualAction(action);
}

export function parseManualProbeRequest(input: {
  action: ManualProbeAction;
  id: number;
  productId: 29;
  body?: Readonly<Record<string, string | number>>;
}): ManualProbeRequest | undefined {
  if (
    input.action === "story.submitReview" &&
    input.body &&
    Object.keys(input.body).length === 1 &&
    typeof input.body.reviewer === "string"
  )
    return parseManualRequest({
      ...input,
      body: { reviewer: [input.body.reviewer] },
    });
  return parseManualRequest(input);
}

export interface ProbeManualPreview {
  readonly action: ManualProbeAction;
  readonly id: number;
  readonly route: string;
  readonly body: Readonly<ManualProbeRequest["body"]>;
}

export interface ProbeDraft {
  product: 29;
  type: "story";
  module: number;
  modules: readonly number[];
  plan?: number;
  category: "feature" | "design";
  source: "user";
  feedbackBy?: string;
  title: string;
  pri: number;
  spec: string;
  verify: string;
  assignedTo: string;
  reviewer: readonly never[];
  status: "draft";
}

export type ProbeRequest =
  | ExtendedProbeRequest
  | LifecycleProbeRequest
  | ({ productId: 29 } & (
      | { action: "story.create"; body: ProbeDraft }
      | ({ id: number } & (
          | { action: "story.assign"; body: { assignedTo: string } }
          | {
              action: "story.close";
              body: { closedReason: "cancel" };
              identity?: { title: string; openedBy: string };
            }
          | { action: "story.close.done"; body: { closedReason: "done" } }
          | {
              action: "story.edit";
              body: {
                title: string;
                keywords: string;
                spec?: string;
                plan?: number;
              };
            }
          | {
              action: "story.comment";
              body: { comment: string };
              candidate?: "v2";
            }
          | {
              action: "story.activate";
              body: { comment?: string };
              candidate?: undefined;
            }
          | {
              action: "story.activate";
              body: { status: "active" };
              candidate: "put";
            }
        ))
    ));

export interface ProbeWriteScope {
  readonly moduleIds: readonly number[];
  readonly openPlanIds: readonly number[];
  readonly projectsCount: number | null;
  readonly executionsCount: number | null;
  readonly executionIds: readonly number[];
}

export interface ProbeWriteResponse {
  readonly route: string;
  readonly httpStatus?: number;
  readonly storyId?: number;
  readonly taskIds?: readonly number[];
  readonly accepted: boolean;
  readonly clearlyRejected: boolean;
  readonly candidateUnavailable?: boolean;
  readonly missingFields?: readonly string[];
  readonly fixture?: SanitizedFixture;
  readonly fixtureFailed?: boolean;
  readonly manualDeclined?: boolean;
}

const nativeStoryAck = z.union([
  z.object({ result: z.literal("success") }),
  z.object({ status: z.literal("success") }),
]);

const reportableFields = new Set([
  "assignedTo",
  "category",
  "closedReason",
  "estimate",
  "feedbackBy",
  "keywords",
  "module",
  "modules",
  "plan",
  "pri",
  "product",
  "reviewer",
  "source",
  "sourceNote",
  "spec",
  "status",
  "title",
  "type",
  "verify",
  "execution",
  "name",
  "estStarted",
  "deadline",
  "desc",
  "realStarted",
  "finishedDate",
  "currentConsumed",
  "left",
]);

function checkRequired(
  request: ProbeRequest,
  fields: RequiredFieldsMap,
  active: ReadonlySet<string>,
): readonly string[] {
  const required =
    request.action === "story.create"
      ? fields.story.create
      : request.action === "story.edit"
        ? fields.story.edit
        : request.action === "story.close" ||
            request.action === "story.close.done"
          ? fields.story.close
          : request.action === "task.create" ||
              request.action === "task.create.subtask"
            ? "candidate" in request
              ? fields.task.batchcreate
              : fields.task.create
            : request.action === "task.finish"
              ? fields.task.finish
              : undefined;
  const body: Readonly<Record<string, unknown>> = { ...request.body };
  const missing = (required ?? []).filter((field) => {
    const value = Object.hasOwn(body, field) ? body[field] : undefined;
    return (
      value === undefined || (typeof value === "string" && value.trim() === "")
    );
  });
  if (
    (request.action === "story.create" ||
      request.action === "story.assign" ||
      request.action === "task.assign") &&
    !active.has(request.body.assignedTo)
  )
    missing.push("assignedTo");
  return [
    ...new Set(
      missing.map((field) =>
        reportableFields.has(field) ? field : "[未知字段]",
      ),
    ),
  ];
}

const productLinksDto = z.object({
  id: zId.refine((id) => id === PROBE_PRODUCT_ID),
  projects: zCount.optional(),
  executions: zCount.optional(),
  projectsCount: zCount.optional(),
  executionsCount: zCount.optional(),
});

async function readProbeProductLinks(client: ZentaoReadClient) {
  // 研究记录 §六。旧实例未返回计数时不从其他产品的执行列表推断归属。
  try {
    return await getReadClient(client).http.read(
      {
        pathTemplate: "/api.php/v1/products/{id}",
        params: { id: PROBE_PRODUCT_ID },
        query: { fields: "projects,executions" },
        objectId: PROBE_PRODUCT_ID,
      },
      productLinksDto,
    );
  } catch {
    return undefined;
  }
}

export async function createProbeWriteSession(
  client: ZentaoReadClient,
  options: {
    account: string;
    password: string;
    clock: Clock;
    timeoutMs: number;
    capture: boolean;
    cleanupOnly: boolean;
    discoverExecutions: boolean;
    issue12?: boolean;
    allowIssue12Requirement?: boolean;
    issue12Reviewer?: string;
    confirmManual?: (preview: ProbeManualPreview) => Promise<boolean>;
    isStoryDoneEligible?: (story: StoryDetail) => Promise<boolean>;
    canCreateCompletionStage?: (
      phase: ProbeCompletionPhase,
      story: StoryDetail,
    ) => boolean;
  },
): Promise<{
  scope?: ProbeWriteScope;
  hasExecutionStory: (execution: number, storyId: number) => Promise<boolean>;
  readStoryLinks: (
    id: number,
    type: "story" | "requirement",
    linkedType?: "story" | "requirement",
  ) => Promise<readonly number[]>;
  readStoryRelationSet: (
    id: number,
    type: "story" | "requirement",
  ) => Promise<readonly string[]>;
  readTask: (id: number, requireChildren?: boolean) => Promise<TaskDetail>;
  readScopedTasks: () => Promise<readonly Task[]>;
  readOpenBugs: () => Promise<readonly Bug[]>;
  checkCompletionScope: () => Promise<void>;
  checkTaskEditFacts: (task: TaskDetail) => Promise<number>;
  checkSubtaskScope: (
    task: Pick<TaskDetail, "id" | "project" | "execution">,
  ) => Promise<void>;
  readStoryPair: (
    id: number,
    peer: number,
  ) => Promise<{ forward: string[]; reverse: string[] }>;
  readStorySubmission: (
    id: number,
    reviewer?: string,
  ) => Promise<{
    status: string;
    assignedTo: string | null;
    version: number;
    stage?: string | null;
    currentReviewers: readonly string[];
    reviewerAllowed: boolean;
    actions: readonly Action[];
  }>;
  prepareStoryReview: (
    id: number,
    result: string,
    comment: string,
  ) => Promise<{
    result: "pass" | "clarify";
    comment: string;
    assignedTo: string;
    estimate: number;
    pri: number;
  }>;
  send: (request: ProbeRequest) => Promise<ProbeWriteResponse>;
}> {
  const { baseUrl } = getReadClient(client);
  const [ownership, links, required, directory, executionScope] =
    await Promise.all([
      options.cleanupOnly ? undefined : readProbeOwnership(client),
      options.cleanupOnly ? undefined : readProbeProductLinks(client),
      getRequiredFields(client),
      options.cleanupOnly ? undefined : listUsers(client),
      options.discoverExecutions
        ? readProbeExecutions(client, options.issue12)
        : undefined,
    ]);
  if (directory?.truncated) {
    throw new BztError("ZENTAO_SCHEMA_MISMATCH", "人员目录回读不完整。");
  }
  const active = new Set(
    directory?.items
      .filter((entry) => !entry.deleted)
      .map(({ account }) => account),
  );
  const owned = ownership ? getProbeOwnershipOptions(ownership) : undefined;
  const scope = owned && {
    moduleIds: owned.modules.filter(
      (id) => !options.issue12 || id === ISSUE_12_PROBE_SCOPE.module,
    ),
    openPlanIds: owned.openPlans.filter(
      (id) => !options.issue12 || id === ISSUE_12_PROBE_SCOPE.plan,
    ),
    projectsCount:
      executionScope?.projectsCount ??
      links?.projects ??
      links?.projectsCount ??
      null,
    executionsCount:
      executionScope?.executions.length ??
      links?.executions ??
      links?.executionsCount ??
      null,
    executionIds: executionScope?.executions.map(({ id }) => id) ?? [],
  };
  const isAssigneeActive = (account: string) => active.has(account);
  let hasManualWrite = false;

  return {
    scope,
    hasExecutionStory: async (execution, storyId) =>
      (await readProbeExecutionStories(client, execution)).some(
        ({ id }) => id === storyId,
      ),
    readStoryLinks: (id, type, linkedType) =>
      readProbeStoryLinks(client, id, type, linkedType),
    readStoryRelationSet: (id, type) => readProbeRelationSet(client, id, type),
    readTask: (id, requireChildren) =>
      readProbeTask(client, id, requireChildren),
    readScopedTasks: () => readProbeScopedTasks(client),
    readOpenBugs: () => readProbeOpenBugs(client),
    checkCompletionScope: () => assertProbeCompletionScope(client),
    checkTaskEditFacts: (task) => assertProbeTaskEditFacts(client, task),
    checkSubtaskScope: (task) => assertProbeSubtaskScope(client, task),
    readStoryPair: (id, peer) => readProbeStoryPair(client, id, peer),
    async readStorySubmission(id, reviewer) {
      const form = await readProbeStorySubmission(client, id, reviewer);
      return {
        ...form,
        reviewerAllowed:
          form.reviewerAllowed &&
          (reviewer === undefined || isAssigneeActive(reviewer)),
      };
    },
    prepareStoryReview: (id, result, comment) =>
      prepareProbeStoryReview(client, id, result, comment),
    async send(request) {
      const missingFields = checkRequired(request, required, active);
      if (missingFields.length)
        return {
          route: "",
          accepted: false,
          clearlyRejected: false,
          missingFields,
        };
      // 只接受由严格配方导出的端点，批准签发后由发送层验证并一次性消耗。
      const route = getProbeWriteRoute(request);
      const manual = parseManualRequest(request);
      const manualConfirmed =
        manual !== undefined &&
        options.issue12 === true &&
        (await options.confirmManual?.(
          Object.freeze({
            action: manual.action,
            id: manual.id,
            route,
            body: Object.freeze({ ...manual.body }),
          }),
        ));
      if (manual && manualConfirmed !== true) {
        return {
          route,
          accepted: false,
          clearlyRejected: false,
          manualDeclined: true,
        };
      }
      if (manualConfirmed === true) hasManualWrite = true;
      const approval = createProbeWriteApproval(
        {
          baseUrl,
          route,
          expiresAt: options.clock() + 30_000,
          clock: options.clock,
          manualConfirmed,
        },
        request,
      );
      const response = await sendAuthenticatedProbeWrite(
        {
          baseUrl,
          clock: options.clock,
          client,
          approval,
          issue12: options.issue12,
          allowIssue12Requirement: options.allowIssue12Requirement,
          issue12Reviewer: options.issue12Reviewer,
          env: { ZENTAO_TIMEOUT_MS: String(options.timeoutMs) },
          ownership,
          preflight: {
            isStoryDoneEligible: options.isStoryDoneEligible,
            canCreateCompletionStage: options.canCreateCompletionStage,
            isPlanOpen: (instance, plan) =>
              instance === baseUrl &&
              (scope?.openPlanIds.includes(plan) ?? false),
            isAssigneeActive: (instance, account) =>
              instance === baseUrl && isAssigneeActive(account),
          },
        },
        request,
      );
      if (!(response instanceof Response)) {
        return { route, accepted: false, clearlyRejected: false };
      }
      const httpStatus = response.status;
      const {
        body,
        createdStoryId: storyId,
        createdTaskIds: taskIds,
        recognizedFailure,
        sessionToken,
      } = await readProbeWriteResponse(response);
      const candidateUnavailable = httpStatus === 404 || httpStatus === 405;
      const clearlyRejected =
        storyId === undefined &&
        !taskIds?.length &&
        (candidateUnavailable || (response.ok && recognizedFailure));
      const strictStoryAck =
        request.action === "story.change" ||
        request.action === "story.submitReview" ||
        request.action === "story.unlinkStory" ||
        (options.issue12 && request.action === "story.linkStory");
      const accepted =
        response.ok &&
        !recognizedFailure &&
        (!strictStoryAck || nativeStoryAck.safeParse(body).success);
      let fixture: SanitizedFixture | undefined;
      let fixtureFailed = false;
      if (options.capture && accepted && !hasManualWrite) {
        try {
          const knownSecrets = [options.password, baseUrl, sessionToken ?? ""];
          const requestBody = Object.fromEntries(
            Object.entries(request.body).filter(
              ([, value]) => value !== undefined,
            ),
          );
          [fixture] = createCaptureFixtures(
            [
              {
                endpoint: route,
                status: httpStatus,
                body: { request: requestBody, response: body },
                sample: "normal",
              },
            ],
            {
              configuredAccount: options.account,
              knownSecrets,
            },
          );
          if (fixture)
            assertSanitizedJson(
              {
                endpoint: fixture.endpoint,
                status: fixture.status,
                body: fixture.body,
              },
              knownSecrets,
              [options.account],
            );
        } catch {
          fixture = undefined;
          fixtureFailed = true;
        }
      }
      return {
        route,
        httpStatus,
        storyId,
        taskIds,
        accepted,
        clearlyRejected,
        candidateUnavailable,
        fixture,
        fixtureFailed,
      };
    },
  };
}
