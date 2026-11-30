import { z } from "zod";
import { PROBE_PRODUCT_ID } from "../../core/config.ts";
import { bugDtoFor } from "../../core/dto/bug.ts";
import {
  dateTimeSchema,
  zAccount,
  zBool,
  zCollection,
  zId,
} from "../../core/dto/common.ts";
import {
  probeExecutionDto,
  probeProjectDto,
  probeProjectViewDto,
} from "../../core/dto/execution.ts";
import { walkProductPlans } from "../../core/dto/plan.ts";
import {
  requirementDetailDtoFor,
  storyDetailV2DtoFor,
} from "../../core/dto/story.ts";
import type { StoryDetail } from "../../core/dto/story.ts";
import {
  taskDetailDtoFor,
  taskDtoFor,
  type TaskDetail,
} from "../../core/dto/task.ts";
import { BztError } from "../../core/errors.ts";
import type { ZentaoReadClient } from "../client.ts";
import { listProductPlans } from "../plan.ts";
import { getProductModules } from "../product.ts";
import { getStoryDetailV2 } from "../story.ts";
import { getTaskDetail, getTaskEfforts } from "../task.ts";
import { normalizeZentaoBaseUrl } from "./base-url.ts";
import type { ReadRequest } from "./http.ts";
import { paginate } from "./paginate.ts";
import { getReadClient } from "./read-client.ts";
import { pageSchema } from "./read-page.ts";
import { readStoryDetail } from "./story-response.ts";

export const ISSUE_12_PROBE_SCOPE = Object.freeze({
  module: 564,
  plan: 771,
  project: 314,
  execution: 315,
  requirement: 4878,
});

export function probeDenied(): BztError {
  return new BztError("PERMISSION_DENIED", "探查请求超出已确认的 #29 范围。");
}

export function parseProbeBaseUrl(input: string): URL {
  const url = normalizeZentaoBaseUrl(input);
  if (!url) throw probeDenied();
  return url;
}

const id = z.int().positive();
const ownedItems = z
  .array(
    z.object({
      id,
      product: id,
      status: z.string().optional(),
      deleted: z.boolean().optional(),
    }),
  )
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
  );
// 阶段 2 的合成响应与正式只读 DTO 共用归属校验及签发。
const ownershipResponse = z.object({ modules: ownedItems, plans: ownedItems });
const ownershipBrand: unique symbol = Symbol("VerifiedOwnership");
export type VerifiedOwnership = Readonly<{ [ownershipBrand]: true }>;

const verified = new WeakMap<
  VerifiedOwnership,
  { baseUrl: string; data: z.infer<typeof ownershipResponse> }
>();

function invalidOwnership(): BztError {
  return new BztError("ZENTAO_SCHEMA_MISMATCH", "无法从回读确认探查归属。");
}

function issueOwnership(baseUrl: string, rows: unknown): VerifiedOwnership {
  const ownership = ownershipResponse.safeParse(rows);
  if (!ownership.success) throw invalidOwnership();

  const evidence: VerifiedOwnership = Object.freeze({ [ownershipBrand]: true });
  verified.set(evidence, { baseUrl, data: ownership.data });
  return evidence;
}

export async function decodeProbeOwnership(
  baseUrl: string,
  response: Response,
): Promise<VerifiedOwnership> {
  const instance = parseProbeBaseUrl(baseUrl);
  if (!response.ok) {
    throw new BztError("ZENTAO_UNAVAILABLE", "探查归属回读失败。", {
      status: response.status,
    });
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw invalidOwnership();
  }
  return issueOwnership(instance.href, raw);
}

export async function readProbeOwnership(
  client: ZentaoReadClient,
): Promise<VerifiedOwnership> {
  const { baseUrl } = getReadClient(client);
  const [modules, plans] = await Promise.all([
    getProductModules(client, PROBE_PRODUCT_ID),
    listProductPlans(client, PROBE_PRODUCT_ID),
  ]);
  if (plans.truncated) throw invalidOwnership();
  return issueOwnership(baseUrl, {
    modules: modules
      .filter(({ id }) => id > 0)
      .map(({ id, productId }) => ({ id, product: productId })),
    plans: Array.from(
      walkProductPlans(plans.items),
      ({ id, product, status, deleted }) => ({ id, product, status, deleted }),
    ),
  });
}

export function getProbeOwnershipOptions(evidence: VerifiedOwnership): {
  modules: number[];
  openPlans: number[];
} {
  const scope = verified.get(evidence);
  if (!scope) throw invalidOwnership();
  return {
    modules: scope.data.modules
      .filter(({ product }) => product === PROBE_PRODUCT_ID)
      .map(({ id }) => id),
    openPlans: scope.data.plans
      .filter(
        ({ product, status, deleted }) =>
          product === PROBE_PRODUCT_ID &&
          status !== undefined &&
          status !== "closed" &&
          deleted === false,
      )
      .map(({ id }) => id),
  };
}

export function hasProbeOwnership(
  evidence: VerifiedOwnership | undefined,
  baseUrl: URL,
  module: number,
  plan: number | undefined,
): boolean {
  if (!evidence) return false;
  const scope = verified.get(evidence);
  if (scope?.baseUrl !== baseUrl.href) return false;
  const matches = (id: number) => (row: { id: number; product: number }) =>
    row.id === id && row.product === PROBE_PRODUCT_ID;
  return (
    scope.data.modules.some(matches(module)) &&
    (plan === undefined || scope.data.plans.some(matches(plan)))
  );
}

export function hasOpenProbePlan(
  evidence: VerifiedOwnership | undefined,
  baseUrl: URL,
  planId: number,
): boolean {
  return (
    evidence !== undefined &&
    verified.get(evidence)?.baseUrl === baseUrl.href &&
    getProbeOwnershipOptions(evidence).openPlans.includes(planId)
  );
}

export interface ProbeStoryIdentity {
  readonly title: string;
  readonly openedBy: string;
}

export async function assertProbeStoryOwnership(
  client: ZentaoReadClient | undefined,
  baseUrl: URL,
  id: number,
  expected?: ProbeStoryIdentity,
) {
  if (!client || getReadClient(client).baseUrl !== baseUrl.href) {
    throw probeDenied();
  }
  const story = await readStoryDetail(client, id);
  if (
    story.id !== id ||
    story.type !== "story" ||
    story.product !== PROBE_PRODUCT_ID ||
    story.deleted ||
    (expected &&
      (story.title !== expected.title || story.openedBy !== expected.openedBy))
  ) {
    throw probeDenied();
  }
  return story;
}

const emptyStoryRelation = z.literal(["", "0", 0, null]);
const emptyRelationGroup = z.union([z.tuple([]), z.strictObject({})]);
const noRelatedStories = z.union([
  z.array(z.object({ id: zId, type: z.enum(["requirement", "epic"]) })),
  z.strictObject({
    story: emptyRelationGroup.optional(),
    requirement: z.unknown().optional(),
    epic: z.unknown().optional(),
  }),
]);
const standaloneStory = z.object({
  relations: z
    .unknown()
    .transform((value) => noRelatedStories.safeParse(value).success)
    .optional(),
  story: z.object({
    id: zId,
    type: z.literal("story"),
    product: zId.refine((id) => id === PROBE_PRODUCT_ID),
    module: zId.refine((id) => id === ISSUE_12_PROBE_SCOPE.module),
    title: z.string(),
    status: z.string(),
    version: zId,
    openedBy: zAccount,
    deleted: zBool.optional(),
    parent: emptyStoryRelation,
    isParent: zBool.refine((value) => !value),
    twins: emptyStoryRelation,
    linkStories: z
      .unknown()
      .transform(
        (value) =>
          emptyStoryRelation.safeParse(value).success ||
          (Array.isArray(value) && value.length === 0),
      )
      .optional(),
    children: zCollection(z.object({ id: zId }), true).refine(
      (rows) => rows.length === 0,
    ),
  }),
});

export async function assertIsolatedProbeStory(
  client: ZentaoReadClient,
  current: StoryDetail,
  method?: "POST" | "PUT",
): Promise<void> {
  const blocked = () =>
    new BztError(
      "PERMISSION_DENIED",
      "无法证明操作仅影响本轮需求，请核对原生孪生和父子关系。",
      { probeGuard: "storyWriteScope" },
    );
  const native = await getReadClient(client)
    .http.read(
      {
        pathTemplate: "/api.php/v2/story/view",
        query: { storyID: current.id },
        objectId: current.id,
        schemaFields: ["story", "relations"],
      },
      standaloneStory,
    )
    .catch(() => {
      throw blocked();
    });
  if (
    native.story.id !== current.id ||
    native.story.title !== current.title ||
    native.story.openedBy !== current.openedBy ||
    native.story.status !== current.status ||
    native.story.version !== current.version ||
    native.story.deleted
  )
    throw blocked();
  // 22.6 v1 编辑对省略的 linkStories 传空串，会同时移除对端的反向关联。
  if (
    method === "PUT" &&
    (native.story.linkStories !== true ||
      native.relations !== true ||
      (current.linkStories?.length ?? 0) > 0)
  ) {
    throw new BztError(
      "PERMISSION_DENIED",
      "原生编辑可能清除需求互链，未能确认互链为空，本次编辑已跳过。",
      { probeGuard: "storyWriteScope" },
    );
  }
}

function assertProbeProducts(products: readonly number[]): void {
  if (
    !products.includes(PROBE_PRODUCT_ID) ||
    products.some((id) => id !== PROBE_PRODUCT_ID)
  )
    throw probeDenied();
}

function isOpen(row: { status: string; deleted?: boolean }): boolean {
  return !row.deleted && (row.status === "wait" || row.status === "doing");
}

async function readScopePage<T>(
  client: ZentaoReadClient,
  request: ReadRequest,
  schema: z.ZodType<{ items: readonly T[]; total?: number }>,
  mode: "v1" | "v2" = "v1",
): Promise<T[]> {
  const { items, truncated } = await paginate(
    getReadClient(client).http,
    request,
    { mode, pageSize: 100, schema },
  );
  if (truncated) throw invalidOwnership();
  return items;
}

// The supported 22.6 catalog is ACL-filtered, including its reported total.
export function assertProbeStatisticsEnumeration(): void {
  throw new BztError(
    "PERMISSION_DENIED",
    "账号可见的执行目录无法证明原生统计涵盖的项目执行全集，已跳过可能重算统计的动作。",
    { probeGuard: "taskStatsScope" },
  );
}

export async function readProbeExecutions(
  client: ZentaoReadClient,
  issue12 = false,
) {
  const projects = await readScopePage(
    client,
    {
      pathTemplate: "/api.php/v1/products/{id}/projects",
      params: { id: PROBE_PRODUCT_ID },
    },
    pageSchema("projects", probeProjectDto),
  );
  const executions: { id: number; project: number }[] = [];
  const { http } = getReadClient(client);
  for (const project of projects) {
    if (issue12 && project.id !== ISSUE_12_PROBE_SCOPE.project) continue;
    if (project.products !== undefined) assertProbeProducts(project.products);
    if (project.multiple === false || !isOpen(project)) continue;
    let verifiedProducts = project.products;
    if (project.multiple === undefined || verifiedProducts === undefined) {
      const view = await http.read(
        {
          pathTemplate: "/api.php/v2/project/view",
          query: { projectID: project.id },
          objectId: project.id,
        },
        probeProjectViewDto,
      );
      if (view.project.id !== project.id) throw probeDenied();
      const products = view.products ?? view.project.products;
      if (products !== undefined) assertProbeProducts(products);
      if (!view.project.multiple || !isOpen(view.project)) continue;
      if (products === undefined) throw probeDenied();
      verifiedProducts = products;
    }
    // 执行关联需求时，禅道也会写入父项目的关联记录。
    if (verifiedProducts === undefined) throw probeDenied();
    const rows = await readScopePage(
      client,
      {
        pathTemplate: "/api.php/v1/projects/{id}/executions",
        params: { id: project.id },
      },
      pageSchema("executions", probeExecutionDto),
    );
    for (const row of rows) {
      if (issue12 && row.id !== ISSUE_12_PROBE_SCOPE.execution) continue;
      if (row.products !== undefined) assertProbeProducts(row.products);
      if (row.project !== project.id) throw probeDenied();
      if (!isOpen(row)) continue;
      const execution = await http.read(
        {
          pathTemplate: "/api.php/v1/executions/{id}",
          params: { id: row.id },
        },
        probeExecutionDto,
      );
      if (execution.id !== row.id || execution.project !== project.id)
        throw probeDenied();
      assertProbeProducts(execution.products ?? []);
      if (isOpen(execution))
        executions.push({ id: execution.id, project: project.id });
    }
  }
  return { projectsCount: projects.length, executions };
}

export async function readProbeExecutionStories(
  client: ZentaoReadClient,
  execution: number,
) {
  const stories = await readScopePage(
    client,
    {
      pathTemplate: "/api.php/v1/executions/{id}/stories",
      params: { id: execution },
    },
    pageSchema("stories", z.object({ id: zId, product: zId })),
  );
  if (stories.some(({ product }) => product !== PROBE_PRODUCT_ID))
    throw probeDenied();
  return stories;
}

export async function readProbeRequirementDetail(
  client: ZentaoReadClient,
  id: number,
) {
  if (id !== ISSUE_12_PROBE_SCOPE.requirement) throw probeDenied();
  const { http, timezone } = getReadClient(client);
  const detail = await http.read(
    {
      pathTemplate: "/api.php/v2/requirement/view",
      query: { storyID: id },
      objectId: id,
    },
    requirementDetailDtoFor(timezone),
  );
  const { story } = detail;
  if (
    story.id !== id ||
    story.product !== PROBE_PRODUCT_ID ||
    story.deleted ||
    story.status === "closed"
  )
    throw probeDenied();
  return detail;
}

async function readProbeRelationDetail(
  client: ZentaoReadClient,
  id: number,
  type: "story" | "requirement",
) {
  const detail =
    type === "requirement"
      ? await readProbeRequirementDetail(client, id)
      : await getStoryDetailV2(client, id);
  const { story } = detail;
  if (story.id !== id || story.product !== PROBE_PRODUCT_ID || story.deleted)
    throw probeDenied();
  return detail;
}

export async function readProbeRelationSet(
  client: ZentaoReadClient,
  id: number,
  type: "story" | "requirement",
): Promise<readonly string[]> {
  if (type === "requirement" && id !== ISSUE_12_PROBE_SCOPE.requirement)
    throw probeDenied();
  const { http, timezone } = getReadClient(client);
  const detail = z.union([
    storyDetailV2DtoFor(timezone),
    requirementDetailDtoFor(timezone),
  ]);
  const snapshot = z
    .looseObject({
      relations: z.union([
        z.array(z.unknown()),
        z.record(z.string(), z.unknown()),
      ]),
    })
    .transform((value, context) => {
      const projected = detail.safeParse(value);
      if (projected.success) return projected.data;
      context.addIssue({
        code: "custom",
        message: "无法投影完整的需求关系回读。",
      });
      return z.NEVER;
    });
  const { story, relations } = await http.read(
    {
      pathTemplate:
        type === "story"
          ? "/api.php/v2/story/view"
          : "/api.php/v2/requirement/view",
      query: { storyID: id },
      objectId: id,
      schemaFields: ["story", "actions", "bugs", "relations"],
    },
    snapshot,
  );
  if (
    story.id !== id ||
    story.product !== PROBE_PRODUCT_ID ||
    story.type !== type ||
    story.deleted ||
    (type === "requirement" && story.status === "closed")
  )
    throw probeDenied();
  if (story.linkStories === undefined || story.linkRequirements === undefined)
    throw invalidOwnership();
  return [
    ...new Set([
      ...story.linkStories.map((id) => `story:${id}`),
      ...story.linkRequirements.map((id) => `requirement:${id}`),
      ...relations.map(
        (reference) => `${reference.type ?? "story"}:${reference.id}`,
      ),
    ]),
  ];
}

export async function readProbeStoryLinks(
  client: ZentaoReadClient,
  id: number,
  type: "story" | "requirement",
  linkedType: "story" | "requirement" = "story",
) {
  const { story, relations } = await readProbeRelationDetail(client, id, type);
  const links =
    linkedType === "story" ? story.linkStories : story.linkRequirements;
  if (
    (type === "requirement" || linkedType === "requirement") &&
    links === undefined
  )
    throw invalidOwnership();
  return [
    ...new Set([
      ...(links ?? []),
      ...relations
        .filter(
          (ref) =>
            ref.type === linkedType ||
            (linkedType === "story" && ref.type === undefined),
        )
        .map((ref) => ref.id),
    ]),
  ];
}

async function readProbeTaskTree(client: ZentaoReadClient, id: number) {
  const { http, timezone } = getReadClient(client);
  const detail = taskDetailDtoFor(timezone);
  const tree = z
    .looseObject({
      children: z.union([
        z.array(z.unknown()),
        z.record(z.string(), z.unknown()),
      ]),
    })
    .transform((value, context) => {
      const projected = detail.safeParse(value);
      if (projected.success) return projected.data;
      context.addIssue({
        code: "custom",
        message: "无法投影完整的任务子级回读。",
      });
      return z.NEVER;
    });
  return http.read(
    {
      pathTemplate: "/api.php/v1/tasks/{id}",
      params: { id },
      objectId: id,
      schemaFields: Object.keys(detail.in.shape),
    },
    tree,
  );
}

export async function readProbeTask(
  client: ZentaoReadClient,
  id: number,
  requireChildren = false,
) {
  const task = requireChildren
    ? await readProbeTaskTree(client, id)
    : await getTaskDetail(client, id);
  if (
    task.id !== id ||
    task.deleted ||
    (task.product != null && task.product !== PROBE_PRODUCT_ID)
  )
    throw probeDenied();
  return task;
}

export async function assertProbeTaskEditFacts(
  client: ZentaoReadClient,
  task: TaskDetail,
): Promise<number> {
  const failure = () =>
    new BztError(
      "RULE_VIOLATION",
      "已有实际开始、完成、取消、关闭或工时事实，或回读不全，已跳过编辑。",
      {
        probeGuard: "taskEditFacts",
      },
    );
  if (
    task.isParent ||
    task.children.length ||
    task.team.length ||
    task.mode !== null ||
    task.status !== "wait" ||
    task.realStarted !== null ||
    task.finishedBy !== null ||
    task.finishedDate !== null ||
    task.closedDate !== null ||
    task.consumed !== 0 ||
    typeof task.estimate !== "number" ||
    typeof task.left !== "number"
  )
    throw failure();
  const { http, timezone } = getReadClient(client);
  const schema = z.object({
    id: zId,
    execution: zId,
    canceledBy: zAccount,
    canceledDate: dateTimeSchema(timezone),
    closedBy: zAccount,
  });
  const [facts, efforts] = await Promise.all([
    http
      .read(
        {
          pathTemplate: "/api.php/v1/tasks/{id}",
          params: { id: task.id },
          objectId: task.id,
          schemaFields: Object.keys(schema.shape),
        },
        schema,
      )
      .catch(() => undefined),
    getTaskEfforts(client, task.id).catch(() => undefined),
  ]);
  if (
    !facts ||
    facts.id !== task.id ||
    facts.execution !== task.execution ||
    facts.canceledBy !== null ||
    facts.canceledDate !== null ||
    facts.closedBy !== null ||
    !efforts ||
    efforts.length !== 0
  )
    throw failure();
  return task.estimate;
}

async function readCompleteProbePage<T extends { id: number }>(
  client: ZentaoReadClient,
  request: ReadRequest,
  schema: z.ZodType<{ items: readonly T[]; total?: number }>,
) {
  let expectedTotal: number | undefined;
  const complete = schema.superRefine(({ total }, context) => {
    if (
      total === undefined ||
      (expectedTotal !== undefined && total !== expectedTotal)
    ) {
      context.addIssue({
        code: "custom",
        message: "无法确认专项列表的完整总数。",
      });
      return;
    }
    expectedTotal = total;
  });
  const items = await readScopePage(client, request, complete);
  if (
    items.length !== expectedTotal ||
    new Set(items.map(({ id }) => id)).size !== items.length
  )
    throw probeDenied();
  return items;
}

export async function readProbeOpenBugs(client: ZentaoReadClient) {
  const { timezone } = getReadClient(client);
  const items = await readCompleteProbePage(
    client,
    {
      pathTemplate: "/api.php/v1/products/{id}/bugs",
      params: { id: PROBE_PRODUCT_ID },
      objectId: PROBE_PRODUCT_ID,
      query: { status: "unclosed" },
      schemaFields: ["bugs", "total", "pager"],
    },
    pageSchema("bugs", bugDtoFor(timezone)),
  );
  if (items.some(({ product }) => product !== PROBE_PRODUCT_ID))
    throw probeDenied();
  return items.filter(({ deleted, status }) => !deleted && status !== "closed");
}

export async function readProbeScopedTasks(client: ZentaoReadClient) {
  const { timezone } = getReadClient(client);
  const { execution } = ISSUE_12_PROBE_SCOPE;
  const items = await readCompleteProbePage(
    client,
    {
      pathTemplate: "/api.php/v1/executions/{id}/tasks",
      params: { id: execution },
      query: { status: "all" },
      objectId: execution,
      schemaFields: ["tasks", "total", "pager"],
    },
    pageSchema("tasks", taskDtoFor(timezone)),
  );
  if (items.some((task) => task.execution !== execution)) throw probeDenied();
  return items;
}
