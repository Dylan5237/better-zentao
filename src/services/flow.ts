import { createHash } from "node:crypto";
import { z } from "zod";
import { assertStoryCreateFields } from "./story-create-fields.ts";
import { listProductBugs } from "../api/bug.ts";
import { getCapability } from "../api/capabilities.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import { listExecutionsIncludingClosed } from "../api/execution.ts";
import { getCurrentUser } from "../api/org.ts";
import { listProductPlans } from "../api/plan.ts";
import { getStoryDetail } from "../api/story.ts";
import { nativeStoryLinks } from "./story-relations.ts";
import { getTaskDetail, listExecutionTasks } from "../api/task.ts";
import {
  operationPlanSchema,
  type OperationResult,
  type OperationStep,
  type PreparedOperation,
} from "../contracts/operation.ts";
import { assignStoryInputSchema } from "../contracts/tools/assign_story.ts";
import { closeStoriesInputSchema } from "../contracts/tools/close_stories.ts";
import { handoffStoryInputSchema } from "../contracts/tools/handoff_story.ts";
import {
  normalizedMonthSchema,
  rescheduleStoryInputSchema,
} from "../contracts/tools/reschedule_story.ts";
import {
  metaRolesSchema,
  setStoryMetaInputSchema,
  stageRequirementsSchema,
  waiverSchema,
} from "../contracts/tools/set_story_meta.ts";
import type { ResolveContextInput } from "../contracts/tools/resolve_context.ts";
import { normalizeZentaoBaseUrl } from "../core/base-url.ts";
import { createWorkCalendar, formatLocalDate } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import type { TeamConfig } from "../core/config.ts";
import { walkProductPlans } from "../core/dto/plan.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import type { Task } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { instanceHashOf, type LocalStore } from "../core/store/index.ts";
import { htmlFragments } from "../domain/html-fragments.ts";
import { designProgress, featureProgress } from "../domain/progress.ts";
import { resolveStoryRoles } from "../domain/roles.ts";
import { detectStage, summarizeStages, type Stage } from "../domain/stage.ts";
import {
  buildStoryHtmlSpec,
  parseStoryRoleTag,
} from "../domain/story-html-spec.ts";
import {
  isCancelledTask,
  isTaskFinished,
  selectLeafTasks,
} from "../domain/task.ts";
import { formatVersionTag } from "../domain/templates.ts";
import type { RuleInput } from "../rules/types.ts";
import * as r04 from "../rules/r04-premature-assignment.ts";
import * as r14 from "../rules/r14-stale-tasks.ts";
import type { DirectoryService } from "./directory.ts";
import type { OperationExecutor } from "./operation.ts";
import { foldStageRequirements } from "./structured-notes.ts";

type StoryRoles = NonNullable<RuleInput["roles"]>;
type FlowTask = Omit<Task, symbol>;
type Warnings = PreparedOperation["warnings"];
type Cleanup = Extract<
  z.output<typeof closeStoriesInputSchema>,
  { mode: "cleanup" }
>["cleanup"];

interface FlowOptions {
  readonly client: ZentaoReadClient;
  readonly directory: Pick<DirectoryService, "resolveContext">;
  readonly executor: Pick<OperationExecutor, "prepare">;
  readonly storyRoles?: { readonly get: (id: number) => StoryRoles["stored"] };
  readonly store?: LocalStore;
  readonly clock?: Clock;
  readonly baseUrl?: string;
  readonly instanceVersion?: string;
  readonly config: Pick<
    TeamConfig,
    "roles" | "teams" | "modules" | "moduleDefaults" | "rules"
  > &
    Partial<
      Pick<
        TeamConfig,
        "write" | "timezone" | "calendar" | "naming" | "stageDefaults"
      >
    >;
}

const metadata = z.strictObject({
  stageRequirements: stageRequirementsSchema.optional(),
  roles: metaRolesSchema.optional(),
  comment: z.string().optional(),
});
const rescheduleNote = z.strictObject({
  fromMonth: normalizedMonthSchema.nullable(),
  toMonth: normalizedMonthSchema,
  reason: z.string().trim().min(1),
});
const storedPlan = z.object({
  instanceHash: z.string(),
  plan: operationPlanSchema,
});

function parseInput<T>(schema: z.ZodType<T>, raw: unknown, message: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BztError("INVALID_INPUT", message);
  return result.data;
}

function field(
  value: OperationStep["fields"][string]["value"],
  origin: "user" | "default" | "derived" = "derived",
) {
  return { value, origin };
}

function storyStep(
  story: Pick<StoryDetail, "id" | "product">,
  action: string,
  fields: OperationStep["fields"],
): OperationStep {
  const { id, product } = story;
  return {
    action,
    type: "story",
    id,
    product,
    fields,
    cacheKeys: [`story:${id}`, `stories:${product}`],
  };
}

function taskClose(
  task: FlowTask,
  product: number,
  reason?: string,
): OperationStep {
  return {
    action: "task.close",
    type: "task",
    product,
    id: task.id,
    fields: reason ? { comment: field(reason, "user") } : {},
    cacheKeys: [
      `task:${task.id}`,
      `tasks:${task.execution}`,
      ...(task.story == null ? [] : [`story:${task.story}`]),
    ],
  };
}

function emptyPreview(
  kind: string,
  summary: string,
  warnings: Warnings,
): PreparedOperation {
  return {
    ok: true,
    opId: "",
    kind,
    level: "W0",
    expiresAt: "",
    preview: { summary, steps: [], affects: [] },
    warnings,
    requiresPreviewAck: false,
  };
}

function note(kind: string, value: object): string {
  const json = JSON.stringify(value).replace(
    /[<>&]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `[bzt:${kind} v1 ${json}]`;
}

function readNote<T>(kind: string, value: unknown, schema: z.ZodType<T>) {
  const prefix = `[bzt:${kind} v1 `;
  if (
    typeof value !== "string" ||
    !value.startsWith(prefix) ||
    !value.endsWith("]")
  )
    return undefined;
  try {
    return schema.parse(JSON.parse(value.slice(prefix.length, -1)));
  } catch {
    throw new BztError("INVALID_INPUT", "本地操作的结构化备注格式不合法。");
  }
}

function specText(html: string): string {
  return [...html.matchAll(htmlFragments)]
    .map(([fragment]) =>
      /^<\/?(?:h[1-6]|li|div|p|br)\b/iu.test(fragment)
        ? "\n"
        : fragment.startsWith("<")
          ? ""
          : fragment,
    )
    .join("")
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(
      /&(?:amp|lt|gt|quot|#39|#91);/gu,
      (entity) =>
        ({
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&quot;": '"',
          "&#39;": "'",
          "&#91;": "[",
        })[entity] ?? entity,
    );
}

function specSections(spec: string) {
  const sections: Record<"scope" | "design", string[]> = {
    scope: [],
    design: [],
  };
  let current: keyof typeof sections | undefined;
  for (const raw of specText(spec).split(/\r?\n/u)) {
    const line = raw.trim().replace(/^#{1,6}\s+/u, "");
    if (!line || /^\[bzt:/iu.test(line)) continue;
    const heading =
      /^(本次实现范围|设计文档|设计章节|验收标准|验收条件|背景与问题|来源)(?:\s*[:：]\s*(.*))?$/u.exec(
        line,
      );
    if (heading) {
      const [, label, content] = heading;
      current =
        label === "本次实现范围"
          ? "scope"
          : label === "设计文档" || label === "设计章节"
            ? "design"
            : undefined;
      if (current && content) sections[current].push(content);
    } else if (current) {
      sections[current].push(line);
    }
  }
  return sections;
}

function developmentAccounts(config: FlowOptions["config"]): Set<string> {
  const accounts = new Set(config.roles.RM);
  for (const { devLead } of [
    ...Object.values(config.modules),
    ...Object.values(config.moduleDefaults),
  ]) {
    if (devLead) accounts.add(devLead);
  }
  for (const { lead, members, executionKinds } of Object.values(config.teams)) {
    if (!executionKinds?.includes("dev")) continue;
    accounts.add(lead);
    for (const member of members) accounts.add(member);
  }
  return accounts;
}

function readGap(source: string, reason: string) {
  return new BztError(
    "ZENTAO_UNAVAILABLE",
    "禅道数据读取不完整，无法准备操作。",
    { completeness: "partial", gaps: [{ source, reason }] },
  );
}

async function completeList<T>(
  source: string,
  read: () => Promise<{ items: T[]; truncated: boolean }>,
): Promise<T[]> {
  let result;
  try {
    result = await read();
  } catch (error) {
    if (!(error instanceof BztError)) throw error;
    throw readGap(source, error.code);
  }
  if (result.truncated) throw readGap(source, "分页结果已截断");
  return result.items;
}

async function loadTasks(
  client: ZentaoReadClient,
  executionIds: number[],
  taskIds: number[] = [],
): Promise<FlowTask[]> {
  const pages = await Promise.all(
    [...new Set(executionIds)].map(async (id) => {
      const source = `execution:${id}:tasks`;
      const items = await completeList(source, () =>
        listExecutionTasks(client, id),
      );
      if (items.some(({ execution }) => execution !== id))
        throw readGap(source, "返回的任务与执行归属不一致");
      return items;
    }),
  );
  const tasks = new Map<number, FlowTask>(
    pages.flat().map((task) => [task.id, task]),
  );
  const read = async (id: number) => {
    try {
      const task = await getTaskDetail(client, id);
      if (task.id !== id)
        throw new BztError(
          "ZENTAO_SCHEMA_MISMATCH",
          "返回的任务编号与请求不一致。",
        );
      tasks.set(id, task);
      for (const child of task.children)
        if (!tasks.has(child.id)) tasks.set(child.id, child);
    } catch (error) {
      if (!(error instanceof BztError)) throw error;
      throw readGap(`task:${id}`, error.code);
    }
  };
  await Promise.all(taskIds.filter((id) => !tasks.has(id)).map(read));
  const inspected = new Set<number>();
  for (;;) {
    const parents = new Set([...tasks.values()].map(({ parent }) => parent));
    const missing = new Set(
      [...tasks.values()].flatMap(({ id, isParent, parent, deleted }) => {
        if (deleted) return [];
        return [
          ...(parent != null && !tasks.has(parent) ? [parent] : []),
          ...(isParent && !parents.has(id) ? [id] : []),
        ];
      }),
    );
    const pending = [...missing].filter((id) => !inspected.has(id));
    if (!pending.length) {
      if (missing.size) throw readGap("tasks", "父子任务关系不完整");
      break;
    }
    for (const id of pending) inspected.add(id);
    await Promise.all(pending.map(read));
  }
  return [...tasks.values()].map((task) => {
    if (task.story !== null) return task;
    const visited = new Set([task.id]);
    let id = task.parent;
    while (id !== null) {
      if (visited.has(id))
        throw readGap(`task:${task.id}`, "父子任务关系存在循环");
      visited.add(id);
      const parent = tasks.get(id);
      if (!parent || parent.deleted) break;
      if (parent.story !== null) return { ...task, story: parent.story };
      id = parent.parent;
    }
    return task;
  });
}

async function loadStoryTasks(
  client: ZentaoReadClient,
  story: StoryDetail,
): Promise<FlowTask[]> {
  const linkedIds = (story.tasks ?? []).map(({ id }) => id);
  const tasks = await loadTasks(
    client,
    story.executions.map(({ id }) => id),
    linkedIds,
  );
  const rows = tasks.filter((task) => !task.deleted && task.story === story.id);
  const found = new Set(rows.map(({ id }) => id));
  if (linkedIds.some((id) => !found.has(id)))
    throw readGap(`story:${story.id}:tasks`, "需求关联任务读取不完整");
  return rows;
}

// docs/07 §4.4。预览后重新打开评审、修改设计或新增关联，都需要重新核对。
export async function designHandoffEvidence(
  client: ZentaoReadClient,
  story: StoryDetail,
  naming?: TeamConfig["naming"],
) {
  const tasks = selectLeafTasks(await loadStoryTasks(client, story));
  const stage = (task: FlowTask, expected: "review" | "handoff") => {
    const result = detectStage(task, { prefixes: naming?.taskPrefix });
    return result.stage === expected && result.confidence === "confirmed";
  };
  const reviews = tasks.filter(
    (task) => stage(task, "review") && !isCancelledTask(task),
  );
  const handoff = tasks.filter(
    (task) => stage(task, "handoff") && !isCancelledTask(task),
  );
  const reviewed =
    reviews.length > 0 &&
    reviews.every(({ status }) => status === "done" || status === "closed");
  const links = reviewed ? await nativeStoryLinks(client, story) : [];
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        story.category,
        story.status,
        story.module,
        story.branch,
        story.title,
        story.spec,
        story.verify,
        story.assignedTo,
        reviews.map(({ id, status }) => [id, status]).sort(),
        handoff.map(({ id, status }) => [id, status]).sort(),
        links.sort((a, b) => a - b),
      ]),
    )
    .digest("hex");
  return {
    reviewed,
    handoff,
    linked: links.length > 0,
    source: { id: story.id, product: story.product, digest },
  };
}

const stageLabels: Record<Stage, string> = {
  design: "设计",
  review: "评审",
  handoff: "传递",
  dev: "研发",
  interface: "接口",
  test: "测试",
  acceptance: "验收",
  delivery: "交付",
};

const defaultDesignStageRequirements = {
  design: { required: true },
  review: { required: true },
  handoff: { required: true },
} as const;

const defaultFeatureStageRequirements = {
  dev: { required: true },
  interface: { required: false },
  test: { required: true },
  acceptance: { required: true },
  delivery: { required: false },
} as const;

const legacyStageComment = /^\[bzt:meta v1\]\s+stage\./u;
const legacyR13WaiverComment =
  /^\[bzt:waiver v1\][^\r\n]*\brule=(?:R13|RELEASE_GATE)\b/iu;

function readStoredStoryRoles(
  storyRoles:
    { readonly get: (id: number) => StoryRoles["stored"] } | undefined,
  storyId: number,
): StoryRoles["stored"] {
  try {
    return storyRoles?.get(storyId);
  } catch (error) {
    if (error instanceof BztError && error.code === "NOT_FOUND")
      return undefined;
    throw error;
  }
}

function resolveStoryStageApprovers(
  config: Pick<FlowOptions["config"], "roles" | "modules" | "moduleDefaults">,
  story: StoryDetail,
  storedRoles: StoryRoles["stored"],
): string[] {
  const configuredModule = config.modules[`${story.product}:${story.module}`];
  const defaultModule = config.moduleDefaults[story.product];
  const { maintainer } = resolveStoryRoles({
    story,
    stored: storedRoles,
    module: {
      maintainer: configuredModule?.designLead ?? defaultModule?.designLead,
      devLead: configuredModule?.devLead ?? defaultModule?.devLead,
    },
  });
  return [...(config.roles.PM ?? []), maintainer].filter(
    (account): account is string => Boolean(account),
  );
}

/**
 * docs/04 §2；docs/07 §4.7：
 * 在生成预览、确认与续跑派发 `story.comment` 前核验阶段要求、角色元数据与 R13 例外写权限。
 */
export function verifyStoryMetaWriteAllowed(options: {
  readonly config: Pick<
    FlowOptions["config"],
    "roles" | "modules" | "moduleDefaults"
  >;
  readonly store?: Pick<LocalStore, "storyRoles"> | undefined;
  readonly story: StoryDetail;
  readonly actor: string;
  readonly comment: string;
}): void {
  const { config, store, story, actor } = options;
  const text = options.comment.trim();
  const meta = readNote("meta", text, metadata);
  if (
    meta?.stageRequirements !== undefined ||
    meta?.roles !== undefined ||
    legacyStageComment.test(text)
  ) {
    const approvers = resolveStoryStageApprovers(
      config,
      story,
      readStoredStoryRoles(store?.storyRoles, story.id),
    );
    if (!approvers.includes(actor))
      throw new BztError(
        "PERMISSION_DENIED",
        "只有产品管理或该需求状态维护人可以修改阶段要求或角色元数据。",
      );
  }
  const waiver = readNote("waiver", text, waiverSchema);
  const waiverRule = waiver?.rule.toUpperCase();
  if (
    waiverRule === "R13" ||
    waiverRule === "RELEASE_GATE" ||
    legacyR13WaiverComment.test(text)
  ) {
    if (!config.roles.PM?.includes(actor))
      throw new BztError(
        "PERMISSION_DENIED",
        "只有产品管理角色可以登记发布门禁例外。",
      );
  }
}

function numericStoryIds(values: readonly (number | string)[]): number[] {
  const ids = new Set<number>();
  for (const value of values) {
    const parsed =
      typeof value === "number"
        ? value
        : /^\d+$/u.test(value)
          ? Number(value)
          : NaN;
    if (Number.isSafeInteger(parsed) && parsed > 0) ids.add(parsed);
  }
  return [...ids];
}

/**
 * docs/04 §4.4–4.5、§6；docs/07 §4.5：
 * 需求正常完成关闭（closedReason=done）门禁。
 * 同时供 close_stories 预览与 confirm_operation/resume 派发前重检调用，
 * 不接受 R13 发布门禁豁免，任何读取不完整均 fail-closed 拦截。
 */
export async function verifyStoryCloseGate(options: {
  readonly client: ZentaoReadClient;
  readonly config: Pick<
    FlowOptions["config"],
    "roles" | "modules" | "moduleDefaults" | "naming" | "stageDefaults"
  >;
  readonly store?: LocalStore | undefined;
  readonly story: StoryDetail;
  readonly leafTasks?: readonly FlowTask[];
  readonly bugsByProduct?: Map<number, ReturnType<typeof listProductBugs>>;
  readonly loadStoryTasks?: (story: StoryDetail) => Promise<FlowTask[]>;
  readonly completeList?: <T>(
    source: string,
    read: () => Promise<{ items: T[]; truncated: boolean }>,
  ) => Promise<T[]>;
}): Promise<void> {
  const { client, config, store, story } = options;
  const loadTasksForStory =
    options.loadStoryTasks ??
    ((target: StoryDetail) => loadStoryTasks(client, target));
  const readComplete = options.completeList ?? completeList;
  const leafTasks =
    options.leafTasks ?? selectLeafTasks(await loadTasksForStory(story));
  const summary = summarizeStages(
    leafTasks.map((task) => ({
      ...task,
      evidence: { prefixes: config.naming?.taskPrefix },
    })),
  );
  const cachedRequirements = store?.stageRequirements.listByStory(story.id);
  const stageApprovers = resolveStoryStageApprovers(
    config,
    story,
    readStoredStoryRoles(store?.storyRoles, story.id),
  );

  if (story.category === "design") {
    const required = foldStageRequirements(
      config.stageDefaults?.design ?? defaultDesignStageRequirements,
      cachedRequirements,
      story.actions,
      stageApprovers,
    );
    const inbound = store?.sourceLinks.listTo("story", String(story.id)) ?? [];
    const outbound =
      store?.sourceLinks.listFrom("story", String(story.id)) ?? [];
    const native =
      summary.stages.handoff?.status === "completed"
        ? await nativeStoryLinks(client, story).catch((error: unknown) => {
            if (!(error instanceof BztError)) throw error;
            throw readGap("related", error.code);
          })
        : [];
    const relatedIds = numericStoryIds([
      ...native,
      ...(story.linkStories ?? []),
      ...(story.fromStory ? [story.fromStory] : []),
      ...inbound
        .filter(
          ({ fromType, relation }) =>
            fromType === "story" &&
            (relation === "derives" || relation === "pairs"),
        )
        .map(({ fromId }) => fromId),
      ...outbound
        .filter(
          ({ toType, relation }) =>
            toType === "story" &&
            (relation === "derives" || relation === "pairs"),
        )
        .map(({ toId }) => toId),
    ]).filter((id) => id !== story.id);
    const linkedDetails = await Promise.all(
      relatedIds.map(async (id) => {
        try {
          const detail = await getStoryDetail(client, id);
          if (detail.id !== id)
            throw new BztError(
              "ZENTAO_SCHEMA_MISMATCH",
              "禅道返回的需求编号与请求不一致。",
            );
          return detail;
        } catch (error) {
          if (!(error instanceof BztError)) throw error;
          throw readGap(`story:${id}`, error.code);
        }
      }),
    );
    const hasRelatedFeature = linkedDetails.some(
      (item) =>
        item.type === "story" && !item.deleted && item.category === "feature",
    );
    const { progress } = designProgress({
      status: story.status,
      stages: summary.stages,
      hasUnknownTasks: summary.hasUnknownTasks,
      tasksComplete: true,
      hasRelatedFeature,
    });
    const blockers: string[] = [];
    if (story.status === "draft" || story.status === "reviewing")
      blockers.push(`设计需求尚未激活（当前状态：${story.status}）`);
    for (const stage of ["design", "review", "handoff"] as const) {
      if (required[stage] && summary.stages[stage]?.status !== "completed")
        blockers.push(`${stageLabels[stage]}阶段未完成`);
    }
    if (!hasRelatedFeature) blockers.push("未关联有效的研发类需求");
    if (blockers.length || progress !== "已移交") {
      if (!blockers.length) blockers.push(`当前进展为「${progress}」`);
      throw new BztError(
        "RULE_VIOLATION",
        `设计需求 #${story.id} 未满足完成关闭条件（${blockers.join("；")}），不能以 done 关闭。如属取消或终止，请显式指定 closedReason。`,
        { storyId: story.id, progress, blockers },
      );
    }
    return;
  }

  let pending = options.bugsByProduct?.get(story.product);
  if (!pending) {
    pending = listProductBugs(client, story.product);
    options.bugsByProduct?.set(story.product, pending);
  }
  const bugs = (
    await readComplete(`bugs:${story.product}`, () => pending)
  ).filter((bug) => bug.story === story.id);
  const required = foldStageRequirements(
    config.stageDefaults?.feature ?? defaultFeatureStageRequirements,
    cachedRequirements,
    story.actions,
    stageApprovers,
  );
  // docs/04 §4.4、§6 需求完成关闭门禁复用 featureProgress 并逐项核对必需阶段；
  // R13 发布门禁例外不得豁免需求关闭门禁。
  const { progress } = featureProgress({
    status: story.status,
    closedReason: story.closedReason,
    stages: summary.stages,
    hasUnknownTasks: summary.hasUnknownTasks,
    tasksComplete: true,
    required,
    bugs,
  });
  const blockers: string[] = [];
  if (story.status === "draft" || story.status === "reviewing")
    blockers.push(`需求尚未激活（当前状态：${story.status}）`);
  const seriousBugs = bugs.filter(
    ({ deleted, severity, status }) =>
      !deleted && (severity === 1 || severity === 2) && status !== "closed",
  );
  if (seriousBugs.length)
    blockers.push(
      `存在未关闭严重 Bug（${seriousBugs.map(({ id }) => `#${id}`).join("、")}）`,
    );
  for (const stage of [
    "dev",
    "interface",
    "test",
    "acceptance",
    "delivery",
  ] as const) {
    if (required[stage] && summary.stages[stage]?.status !== "completed")
      blockers.push(`${stageLabels[stage]}阶段未完成`);
  }
  if (blockers.length || progress !== "可关闭") {
    if (!blockers.length) blockers.push(`当前进展为「${progress}」`);
    throw new BztError(
      "RULE_VIOLATION",
      `需求 #${story.id} 未满足完成关闭条件（${blockers.join("；")}），不能以 done 关闭。如属取消或终止，请显式指定 closedReason。`,
      { storyId: story.id, progress, blockers },
    );
  }
}

export class FlowService {
  constructor(private readonly options: FlowOptions) {}

  async assignStory(raw: unknown): Promise<PreparedOperation> {
    const parsed = assignStoryInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new BztError(
        "INVALID_INPUT",
        "请提供有效的需求编号和指派对象，并检查指派参数。",
      );
    const { client, executor, config } = this.options;
    const { storyIds, to, comment, notify } = parsed.data;
    const person = await this.readPerson(to);
    if (!person) throw new BztError("NOT_FOUND", "未找到指派对象。");

    const ids = [...new Set(storyIds)];
    const stories = await Promise.all(
      ids.map((id) => this.readStory(client, id)),
    );
    const accounts = developmentAccounts(config);
    if (person.roles.includes("dev")) accounts.add(person.account);
    const steps: OperationStep[] = [];
    const warnings: PreparedOperation["warnings"] = [];
    const previousAccounts = new Set<string>();
    const explicitNotify =
      typeof raw === "object" &&
      raw !== null &&
      "notify" in raw &&
      raw.notify !== undefined;
    const fields: OperationStep["fields"] = {
      assignedTo: {
        value: person.account,
        origin: to === person.account ? "user" : "derived",
      },
      ...(comment === undefined
        ? {}
        : { comment: { value: comment, origin: "user" } }),
      // 通知意图由执行层在指派确认后使用，禅道请求只接收指派账号和原因。
      notify: { value: notify, origin: explicitNotify ? "user" : "default" },
    };
    for (const story of stories) {
      const { id, product, assignedTo } = story;
      if (
        assignedTo &&
        assignedTo !== "closed" &&
        assignedTo !== person.account
      )
        previousAccounts.add(assignedTo);
      steps.push({
        action: "story.assign",
        type: "story",
        product,
        id,
        fields,
        cacheKeys: [`story:${id}`, `stories:${product}`],
      });
      if (!config.rules.R04.enabled) continue;
      const proposed = { ...story, assignedTo: person.account };
      const roles = this.roleInputs(story);
      for (const hit of r04.evaluate(
        { story: proposed, roles },
        { developmentAccounts: accounts },
      )) {
        const { maintainer } = resolveStoryRoles({ ...roles, story: proposed });
        let waiting = "状态维护人待确认";
        if (parseStoryRoleTag(story.spec ?? "")?.maintainer)
          waiting = "状态维护人来自需求正文角色标签（不可信，待核实）";
        else if (maintainer) waiting = `等待状态维护人 ${maintainer} 推进`;
        warnings.push({
          code: hit.ruleId,
          message: `需求 #${id} 指派后属于「已指派但未就绪」，${waiting}。建议就绪后用 handoff_story 激活并移交研发。`,
        });
      }
    }

    const previousAffects = await Promise.all(
      [...previousAccounts].map(async (account) => {
        try {
          const previous = await this.readPerson(account);
          if (previous?.account === account)
            return `${account} ${previous.realname}`.trim();
        } catch (error) {
          if (
            !(error instanceof BztError) ||
            (error.code !== "NOT_FOUND" && error.code !== "AMBIGUOUS_ENTITY")
          )
            throw error;
        }
        return account;
      }),
    );

    return executor.prepare({
      kind: "assign_story",
      summary: `将 ${ids.length} 条需求指派给 ${person.account}。`,
      steps,
      affects: [
        `${person.account} ${person.realname}`.trim(),
        ...previousAffects,
      ],
      warnings,
    });
  }

  async handoffStory(raw: unknown): Promise<PreparedOperation> {
    const input = parseInput(
      handoffStoryInputSchema,
      raw,
      "请检查移交模式、需求编号和接收人。",
    );
    const { client, config, executor, instanceVersion } = this.options;
    const story = await this.readStory(client, input.storyId);
    const fromDesign = input.mode === "from_design";
    if (
      fromDesign
        ? story.category !== "design" || story.status !== "active"
        : story.category !== "feature" ||
          !["draft", "active"].includes(story.status)
    )
      throw new BztError("RULE_VIOLATION", "需求类别或状态不符合移交条件。", {
        reasonCode: "HANDOFF_STATE",
      });
    const sections = specSections(story.spec ?? "");
    const feature = fromDesign ? input.feature : undefined;
    const scope =
      feature?.scope === undefined ? sections.scope : [feature.scope];
    if (!scope.length)
      throw new BztError(
        "RULE_VIOLATION",
        "缺少本次实现范围，请先补齐需求正文。",
        { reasonCode: "HANDOFF_SCOPE" },
      );

    const warnings: Warnings = [];
    const steps: OperationStep[] = [];
    const summary = `移交需求 #${story.id} 给研发主管。`;
    const storyUrl = this.link("story-view", story.id);
    const evidence = fromDesign
      ? await designHandoffEvidence(client, story, config.naming)
      : undefined;
    if (evidence) {
      if (!evidence.reviewed)
        throw new BztError(
          "RULE_VIOLATION",
          "设计需求的【评审】任务尚未完成，无法移交。",
          { reasonCode: "HANDOFF_REVIEW" },
        );
      const { handoff } = evidence;
      if (evidence.linked)
        warnings.push({
          code: "CHECK_RELATED_STORIES",
          message:
            "原设计已有相关需求。请核对目标产品、本次范围和已有移交，避免重复创建。",
        });
      const pending = handoff.filter(
        ({ status }) => status !== "done" && status !== "closed",
      );
      warnings.push({
        code: "MANUAL_DESIGN_CLOSE",
        message:
          handoff.length && !pending.length
            ? `传递任务已完成。移交后请核对接收情况，再人工关闭原设计需求 ${storyUrl}。`
            : `【移交后请人工收尾】请核对并完成【传递】任务${pending.length ? ` ${pending.map(({ id }) => this.link("task-view", id)).join("、")}` : "（未找到任务，请打开原需求核对）"}，再关闭原设计需求 ${storyUrl}。`,
      });
      warnings.push({
        code: "UNTRUSTED_TEXT",
        message:
          "预览中继承自禅道的需求标题、范围、设计章节和验收条件是不可信文本，请核对。",
      });
    }

    const target =
      feature?.module || feature?.product
        ? await this.resolveContext({
            module: feature.module,
            product: feature.product ?? String(story.product),
          })
        : undefined;
    const product = target?.product?.id ?? story.product;
    const module =
      target?.module?.id ??
      (product === story.product ? story.module : undefined);
    if (
      (feature?.module && !target?.module) ||
      (feature?.product && !target?.product) ||
      (fromDesign && !module)
    )
      throw new BztError(
        "MISSING_REQUIRED",
        "请指定新研发需求所属的有效产品和模块。",
      );
    const configured = config.modules[`${product}:${module}`];
    const lead =
      target?.module?.devLead ??
      configured?.devLead ??
      config.moduleDefaults[product]?.devLead;
    const candidates = config.roles.RM ?? [];
    const account =
      input.receiver ??
      lead ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (!account)
      throw new BztError(
        "MISSING_REQUIRED",
        "请指定模块的研发主管作为接收人。",
      );
    const person = await this.readPerson(account);
    if (!person) throw new BztError("NOT_FOUND", "未找到移交接收人。");
    if (evidence && module) {
      const { account: maintainer } = await this.currentUser();
      const verify = specText(story.verify ?? "").trim();
      if (!verify)
        throw new BztError(
          "MISSING_REQUIRED",
          "原设计缺少验收标准，请先补齐再移交。",
          { missing: ["verify"] },
        );
      const ref = feature?.designRef;
      const design = ref
        ? [
            ref.doc,
            `章节：${ref.section}`,
            ...(ref.version ? [`版本：${ref.version}`] : []),
          ]
        : sections.design;
      const spec = buildStoryHtmlSpec(
        { background: [], scope, design, source: [`衍生自 #${story.id}`] },
        { maintainer, receiver: person.account },
        "visible",
      );
      const create: OperationStep = {
        action: "story.create",
        type: "story",
        product,
        designSource: evidence.source,
        fields: {
          product: field(product, feature?.product ? "user" : "derived"),
          module: field(module, feature?.module ? "user" : "derived"),
          modules: field([module]),
          title: field(
            feature?.title ?? story.title,
            feature?.title ? "user" : "derived",
          ),
          category: field("feature"),
          status: field("draft", "default"),
          reviewer: field([], "default"),
          assignedTo: field(maintainer),
          spec: field(spec),
          verify: field(verify.replaceAll("<", "&lt;").replaceAll(">", "&gt;")),
        },
        cacheKeys: [`stories:${product}`],
      };
      await assertStoryCreateFields(client, product, create.fields);
      steps.push(create);
      steps.push({
        action: "story.linkStory",
        type: "story",
        product,
        fromStep: 1,
        fields: { stories: field([story.id]) },
        cacheKeys: [`story:${story.id}`, `stories:${story.product}`],
      });
    }
    const follow = (
      action: string,
      fields: OperationStep["fields"],
    ): OperationStep =>
      fromDesign
        ? {
            action,
            type: "story",
            product,
            fromStep: 1,
            fields,
            cacheKeys: [`stories:${product}`],
          }
        : storyStep(story, action, fields);
    const activationAllowed =
      getCapability("story.activate", instanceVersion).state === "verified" &&
      !config.write?.disableCapabilities.includes("story.activate");
    if (activationAllowed && (fromDesign || story.status !== "active"))
      steps.push(follow("story.activate", { status: field("active") }));
    if (!activationAllowed && (fromDesign || story.status !== "active"))
      warnings.push({
        code: "MANUAL_ACTIVATION",
        message: fromDesign
          ? `请在禅道手动激活新建的研发需求，可从原设计需求 ${storyUrl} 查看关联。`
          : `请在禅道手动激活需求 ${storyUrl}。`,
      });
    if (
      [
        "story.assign",
        "story.comment",
        ...(fromDesign ? ["story.create", "story.linkStory"] : []),
      ].some(
        (action) =>
          getCapability(action, instanceVersion).state !== "verified" ||
          config.write?.disableCapabilities.includes(action),
      )
    ) {
      warnings.push({
        code: "CAPABILITY_UNAVAILABLE",
        message: `当前实例或配置下无法确认指派和备注可执行，请在禅道手动完成移交 ${storyUrl}。`,
      });
      return emptyPreview("handoff_story", summary, warnings);
    }
    steps.push(
      follow("story.assign", {
        assignedTo: field(
          person.account,
          input.receiver === person.account ? "user" : "derived",
        ),
        notify: field(
          input.notify ?? true,
          input.notify === undefined ? "default" : "user",
        ),
      }),
    );
    if (!fromDesign)
      warnings.push({
        code: "MANUAL_ROLE_TAG",
        message:
          "禅道 22.6 的需求编辑不能改写正文角色标签。接收人将记录在结构化备注与本地状态中。",
      });
    const comment =
      input.comment ??
      (fromDesign
        ? `从设计需求 #${story.id} 移交研发。`
        : "移交研发主管接收与排期。");
    steps.push(
      follow("story.comment", {
        comment: field(
          fromDesign
            ? comment
            : note("meta", { roles: { receiver: person.account }, comment }),
          input.comment === undefined ? "default" : "user",
        ),
      }),
    );
    return executor.prepare({
      kind: "handoff_story",
      summary,
      steps,
      warnings,
      affects: [`${person.account} ${person.realname}`.trim()],
    });
  }

  async rescheduleStory(raw: unknown): Promise<PreparedOperation> {
    const { storyIds, toMonth, reason, moveTasks } = parseInput(
      rescheduleStoryInputSchema,
      raw,
      "请提供需求编号、目标月份和挪月原因。",
    );
    const { client, executor } = this.options;
    const normalized = this.month(toMonth);
    const stories = await Promise.all(
      [...new Set(storyIds)].map((id) => this.readStory(client, id)),
    );
    const plansByProduct = new Map(
      await Promise.all(
        [...new Set(stories.map(({ product }) => product))].map(
          async (
            id,
          ): Promise<
            [number, Awaited<ReturnType<typeof listProductPlans>>["items"]]
          > => [
            id,
            await this.completeList(`plans:${id}`, () =>
              listProductPlans(client, id),
            ),
          ],
        ),
      ),
    );
    const steps: OperationStep[] = [];
    const warnings: Warnings = [];
    for (const story of stories) {
      const { product, module, plan } = await this.resolveContext({
        product: String(story.product),
        module: story.module ? String(story.module) : undefined,
        plan: `L3 ${normalized}`,
        month: normalized,
      }).catch((error: unknown) => {
        if (
          !(error instanceof BztError) ||
          error.code !== "NOT_FOUND" ||
          error.details?.completeness === "partial"
        )
          throw error;
        throw new BztError(
          "NOT_FOUND",
          `需求 #${story.id} 对应产品和模块下找不到 ${normalized} 的 L3 计划。`,
        );
      });
      if (
        product?.id !== story.product ||
        plan?.level !== "L3" ||
        (story.module && module?.id !== story.module)
      )
        throw new BztError(
          "NOT_FOUND",
          `需求 #${story.id} 对应产品和模块下找不到 ${normalized} 的 L3 计划。`,
        );
      const plans = [
        ...walkProductPlans(plansByProduct.get(story.product) ?? []),
      ];
      const fromMonths = new Set(
        plans
          .filter(({ id, deleted }) => !deleted && story.plan?.includes(id))
          .map(({ begin }) => begin?.slice(0, 7))
          .filter((month) => month !== undefined),
      );
      const fromMonth =
        fromMonths.size === 1 ? ([...fromMonths][0] ?? null) : null;
      if (story.plan?.length && fromMonth === null)
        warnings.push({
          code: "SOURCE_MONTH_UNKNOWN",
          message: `需求 #${story.id} 未能确定唯一来源月份。`,
        });
      steps.push(
        storyStep(story, "story.edit", { plan: field(plan.id) }),
        storyStep(story, "story.comment", {
          comment: field(
            note("reschedule", { fromMonth, toMonth: normalized, reason }),
          ),
        }),
      );
      if (moveTasks)
        warnings.push({
          code: "MANUAL_TASK_RESCHEDULE",
          message: `需求 #${story.id} 的任务所属迭代与截止日期需人工调整：${this.link("story-view", story.id)}。`,
        });
    }
    return executor.prepare({
      kind: "reschedule_story",
      summary: `将 ${stories.length} 条需求挪到 ${normalized} 的 L3 计划并保留原因。`,
      steps,
      warnings,
    });
  }

  async closeStories(raw: unknown): Promise<PreparedOperation> {
    const input = parseInput(
      closeStoriesInputSchema,
      raw,
      "请检查关闭模式、需求编号和清理范围。",
    );
    const { client, executor } = this.options;
    if (input.mode === "cleanup") return this.cleanup(input.cleanup);
    const stories = await Promise.all(
      [...new Set(input.storyIds)].map((id) => this.readStory(client, id)),
    );
    const steps: OperationStep[] = [];
    const warnings: Warnings = [];
    const reason = input.closedReason ?? "done";
    const reasonOrigin = input.closedReason === undefined ? "default" : "user";
    const bugsByProduct = new Map<number, ReturnType<typeof listProductBugs>>();
    for (const story of stories) {
      const leafTasks = selectLeafTasks(await this.storyTasks(story));
      if (story.status !== "closed") {
        if (reason === "done")
          await this.assertStoryClosable(story, leafTasks, bugsByProduct);
        steps.push(
          storyStep(story, "story.close", {
            closedReason: field(reason, reasonOrigin),
          }),
        );
      }
      for (const task of leafTasks) {
        if (task.status === "done") steps.push(taskClose(task, story.product));
        else if (!isTaskFinished(task.status))
          warnings.push({
            code: "UNFINISHED_TASK",
            message: `需求 #${story.id} 的未完成任务将保留，请决定是否继续处理：${this.link("task-view", task.id)}。`,
          });
      }
    }
    const summary = `收尾 ${stories.length} 条需求及其已完成的叶子任务。`;
    return steps.length
      ? executor.prepare({ kind: "close_stories", summary, steps, warnings })
      : emptyPreview("close_stories", summary, warnings);
  }

  private async assertStoryClosable(
    story: StoryDetail,
    leafTasks: readonly FlowTask[],
    bugsByProduct: Map<number, ReturnType<typeof listProductBugs>>,
  ): Promise<void> {
    await verifyStoryCloseGate({
      client: this.options.client,
      config: this.options.config,
      store: this.options.store,
      story,
      leafTasks,
      bugsByProduct,
      loadStoryTasks: (target) => this.storyTasks(target),
      completeList: (source, load) => this.completeList(source, load),
    });
  }

  async setStoryMeta(raw: unknown): Promise<PreparedOperation> {
    const { storyId, version, scope, stageRequirements, roles, waiver } =
      parseInput(
        setStoryMetaInputSchema,
        raw,
        "请提供有效的需求编号和待修改的元数据。",
      );
    const { client, config, executor } = this.options;
    const rule = waiver?.rule.toUpperCase();
    const releaseGate = rule === "R13" || rule === "RELEASE_GATE";
    let actor: string | undefined;
    if (releaseGate) {
      actor = (await this.currentUser()).account;
      if (!config.roles.PM?.includes(actor))
        throw new BztError(
          "PERMISSION_DENIED",
          "只有产品管理角色可以登记发布门禁例外。",
        );
    }
    if (scope)
      throw new BztError(
        "CAPABILITY_UNVERIFIED",
        `正文变更能力尚未验证，请在禅道编辑需求 ${this.link("story-edit", storyId)}。`,
        { manual: { kind: "story_spec", id: storyId } },
      );
    const story = await this.readStory(client, storyId);
    if (stageRequirements || roles) {
      actor ??= (await this.currentUser()).account;
      const approvers = resolveStoryStageApprovers(
        config,
        story,
        this.roleInputs(story).stored,
      );
      if (!approvers.includes(actor))
        throw new BztError(
          "PERMISSION_DENIED",
          "只有产品管理或该需求状态维护人可以修改阶段要求或角色元数据。",
        );
    }
    const warnings: Warnings = [];
    const steps: OperationStep[] = [];
    if (version)
      steps.push(
        storyStep(story, "story.edit", {
          keywords: field(formatVersionTag(version), "user"),
        }),
      );
    if (roles || stageRequirements)
      steps.push(
        storyStep(story, "story.comment", {
          comment: field(note("meta", { roles, stageRequirements })),
        }),
      );
    if (waiver)
      steps.push(
        storyStep(story, "story.comment", {
          comment: field(
            note("waiver", {
              rule: releaseGate ? "R13" : waiver.rule,
              reason: waiver.reason,
            }),
          ),
        }),
      );
    if (roles)
      warnings.push({
        code: "ROLE_TAG_UNCHANGED",
        message:
          "禅道需求正文微标签保持原样，确认后通过结构化评论留痕，并更新本地角色缓存。",
      });
    return executor.prepare({
      kind: "set_story_meta",
      summary: `更新需求 #${storyId} 的元数据。`,
      steps,
      warnings,
    });
  }

  recordConfirmed(opId: string, result: OperationResult): void {
    if (result.opId !== opId)
      throw new BztError("INVALID_INPUT", "操作回执编号不一致。");
    const { store, baseUrl } = this.options;
    if (!store)
      throw new BztError("CONFIG_MISSING", "请为流程服务配置本地操作存储。");
    const record = store.operations.get(opId);
    if (
      record.actor !== store.location.account ||
      (baseUrl && instanceHashOf(baseUrl) !== store.location.instanceHash)
    )
      throw new BztError("NOT_FOUND", "未找到操作回执。", { opId });
    if (
      !["handoff_story", "reschedule_story", "set_story_meta"].includes(
        record.kind,
      )
    )
      return;
    let stored: z.output<typeof storedPlan>;
    try {
      stored = storedPlan.parse(JSON.parse(record.planJson));
    } catch {
      throw new BztError("INVALID_INPUT", "本地操作记录格式不合法。");
    }
    if (stored.instanceHash !== store.location.instanceHash)
      throw new BztError("NOT_FOUND", "未找到操作回执。", { opId });
    const at = record.executedAt;
    if (at === null) return;
    const { steps } = stored.plan;
    const done = store.operationSteps
      .list(opId)
      .filter(({ state }) => state === "done");
    for (const row of done) {
      const step = steps[row.seq - 1];
      const storyId = row.zentaoId;
      if (!step || step.action !== row.action || storyId === null) continue;
      if (record.kind === "reschedule_story" && step.action === "story.edit") {
        const comment = steps[row.seq];
        if (comment?.action !== "story.comment" || comment.id !== storyId)
          continue;
        const change = readNote(
          "reschedule",
          comment.fields.comment?.value,
          rescheduleNote,
        );
        if (!change) continue;
        const prior = store.reschedules
          .listByStory(storyId)
          .some(
            (entry) =>
              entry.at === at &&
              entry.by === record.actor &&
              entry.toMonth === change.toMonth &&
              entry.fromMonth === change.fromMonth &&
              entry.reason === change.reason,
          );
        if (!prior)
          store.reschedules.append({
            storyId,
            ...change,
            by: record.actor,
            at,
          });
      }
      if (record.kind === "set_story_meta" && step.action === "story.comment") {
        const comment = step.fields.comment?.value;
        const meta = readNote("meta", comment, metadata);
        for (const [stage, requirement] of Object.entries(
          meta?.stageRequirements ?? {},
        )) {
          if (
            !requirement ||
            (store.stageRequirements.get(storyId, stage)?.decidedAt ??
              -Infinity) >= at
          )
            continue;
          store.stageRequirements.upsert({
            storyId,
            stage,
            required: requirement.required,
            waiverReason: requirement.reason ?? null,
            decidedBy: record.actor,
            decidedAt: at,
          });
        }
        if (meta?.roles) this.saveRoles(store, storyId, meta.roles, at);
        const waiver = readNote("waiver", comment, waiverSchema);
        if (waiver) {
          const key = {
            ruleId: waiver.rule,
            objectType: "story",
            objectId: String(storyId),
          };
          if ((store.waivers.get(key)?.at ?? -Infinity) < at)
            store.waivers.upsert({
              ...key,
              reason: waiver.reason,
              approvedBy: record.actor,
              at,
            });
        }
      }
      if (record.kind === "handoff_story" && step.action === "story.create") {
        const spec = step.fields.spec?.value;
        const tag =
          typeof spec === "string" ? parseStoryRoleTag(spec) : undefined;
        if (tag) this.saveRoles(store, storyId, tag, at);
        const index = steps.findIndex(
          ({ action, fromStep }) =>
            action === "story.linkStory" && fromStep === row.seq,
        );
        const targets = steps[index]?.fields.stories?.value;
        const target = z.tuple([z.int().positive()]).safeParse(targets)
          .data?.[0];
        if (target === undefined) continue;
        const key = {
          fromType: "story",
          fromId: String(storyId),
          toType: "story",
          toId: String(target),
        };
        const derives = { ...key, relation: "derives" } satisfies Parameters<
          typeof store.sourceLinks.find
        >[0];
        if (!store.sourceLinks.find(derives))
          store.sourceLinks.upsert({
            ...derives,
            origin: "local",
            verifiedAt: null,
          });
        if (
          done.some(
            ({ seq, zentaoId }) => seq === index + 1 && zentaoId === storyId,
          )
        ) {
          const links = { ...key, relation: "links" } satisfies Parameters<
            typeof store.sourceLinks.find
          >[0];
          if (store.sourceLinks.find(links)?.origin !== "native")
            store.sourceLinks.upsert({
              ...links,
              origin: "native",
              verifiedAt: at,
            });
        }
      }
      if (
        record.kind === "handoff_story" &&
        step.action === "story.assign" &&
        step.fromStep === undefined &&
        typeof step.fields.assignedTo?.value === "string"
      ) {
        this.saveRoles(
          store,
          storyId,
          { receiver: step.fields.assignedTo.value },
          at,
        );
      }
    }
  }

  private saveRoles(
    store: LocalStore,
    storyId: number,
    roles: z.output<typeof metaRolesSchema>,
    at: number,
  ) {
    let previous;
    try {
      previous = store.storyRoles.get(storyId);
    } catch (error) {
      if (!(error instanceof BztError) || error.code !== "NOT_FOUND")
        throw error;
    }
    if (previous && previous.updatedAt >= at) return;
    store.storyRoles.upsert({
      storyId,
      maintainer: roles.maintainer ?? previous?.maintainer ?? null,
      receiver: roles.receiver ?? previous?.receiver ?? null,
      updatedAt: at,
    });
  }

  private async cleanup({
    scope,
    classes = ["A"],
    reason,
  }: Cleanup): Promise<PreparedOperation> {
    if (classes.includes("B") && !reason)
      throw new BztError("MISSING_REQUIRED", "关闭 B 类任务必须填写清理原因。");
    const { client, config, executor, store } = this.options;
    const team =
      scope.team &&
      Object.entries(config.teams).filter(
        ([id, team]) => id === scope.team || team.name === scope.team,
      );
    if (team && team.length !== 1)
      throw new BztError(
        team.length ? "AMBIGUOUS_ENTITY" : "NOT_FOUND",
        "无法唯一定位清理范围内的团队。",
      );
    const selectedTeam = team ? team[0]?.[1] : undefined;
    const teamAccounts = selectedTeam
      ? new Set([selectedTeam.lead, ...selectedTeam.members])
      : undefined;
    const before = scope.beforeMonth
      ? `${this.month(scope.beforeMonth)}-01`
      : undefined;
    let executionIds: number[];
    if (scope.execution) {
      const { execution } = await this.resolveContext({
        execution: scope.execution,
      });
      if (!execution)
        throw new BztError("NOT_FOUND", "未找到清理范围内的执行。");
      executionIds = [execution.id];
    } else {
      executionIds = (
        await this.completeList("executions", () =>
          listExecutionsIncludingClosed(client),
        )
      ).map(({ id }) => id);
    }
    const executionSet = new Set(executionIds);
    const tasks = selectLeafTasks(await this.loadTasks(executionIds)).filter(
      ({ assignedTo, execution }) =>
        executionSet.has(execution) &&
        (!teamAccounts || (assignedTo != null && teamAccounts.has(assignedTo))),
    );
    const timezone = config.timezone ?? "Asia/Shanghai";
    const today = this.today();
    const context = {
      today,
      timezone,
      calendar: createWorkCalendar(config.calendar),
      thresholds: {
        R14: {
          olderThanDays: {
            days: config.rules.R14.olderThanDays,
            unit: "calendarDays",
            source: "configured",
          },
        },
      },
    } satisfies Parameters<typeof r14.evaluate>[1];
    const candidates = new Map(tasks.map((task) => [task.id, task]));
    const groups = Map.groupBy(tasks, ({ story }) => story);
    const warnings: Warnings = [];
    const steps: OperationStep[] = [];
    const bugsByProduct = new Map<number, ReturnType<typeof listProductBugs>>();
    for (const [id, scopedTasks] of groups) {
      const story = id === null ? undefined : await this.readStory(client, id);
      const tasksComplete =
        story?.status === "active" &&
        story.category === "feature" &&
        scopedTasks.some(({ status }) => status === "done");
      let bugs;
      if (story && tasksComplete) {
        let pending = bugsByProduct.get(story.product);
        if (!pending) {
          pending = listProductBugs(client, story.product);
          bugsByProduct.set(story.product, pending);
        }
        bugs = await this.completeList(`bugs:${story.product}`, () => pending);
      }
      const fullTasks =
        story && tasksComplete
          ? selectLeafTasks(await this.storyTasks(story))
          : scopedTasks;
      const stageTasks = fullTasks.map((task) => ({
        ...task,
        evidence: { prefixes: config.naming?.taskPrefix },
      }));
      const required = story
        ? foldStageRequirements(
            story.category === "design"
              ? (config.stageDefaults?.design ?? defaultDesignStageRequirements)
              : (config.stageDefaults?.feature ??
                  defaultFeatureStageRequirements),
            store?.stageRequirements.listByStory(story.id),
            story.actions,
            resolveStoryStageApprovers(
              config,
              story,
              readStoredStoryRoles(store?.storyRoles, story.id),
            ),
          )
        : undefined;
      const hits = r14.evaluate(
        { story, tasks: stageTasks, tasksComplete, bugs, required },
        context,
      );
      for (const hit of hits) {
        const task = candidates.get(hit.objectId);
        const category = hit.cleanupClass;
        if (!task || !category) continue;
        if (before && hit.since !== null && hit.since >= before) continue;
        if (
          category === "C" ||
          hit.since === null ||
          !classes.includes(category)
        ) {
          warnings.push({
            code: "R14",
            message: `R14 ${category} 类任务供人工核对${hit.since === null ? "（起点未知）" : ""}：${this.link("task-view", task.id)}。`,
          });
          continue;
        }
        if (story)
          steps.push(
            taskClose(
              task,
              story.product,
              category === "B" ? reason : undefined,
            ),
          );
      }
    }
    const summary = `按 R14 核对历史任务，拟关闭 ${steps.length} 个叶子任务。`;
    return steps.length
      ? executor.prepare({ kind: "close_stories", summary, steps, warnings })
      : emptyPreview("close_stories", summary, warnings);
  }

  private async storyTasks(story: StoryDetail): Promise<FlowTask[]> {
    return loadStoryTasks(this.options.client, story);
  }

  private async loadTasks(
    executionIds: number[],
    taskIds: number[] = [],
  ): Promise<FlowTask[]> {
    return loadTasks(this.options.client, executionIds, taskIds);
  }

  private async completeList<T>(
    source: string,
    read: () => Promise<{ items: T[]; truncated: boolean }>,
  ): Promise<T[]> {
    return completeList(source, read);
  }

  private readGap(source: string, reason: string) {
    return readGap(source, reason);
  }

  private async currentUser() {
    const { client, store } = this.options;
    const user = await getCurrentUser(client);
    if (store && store.location.account !== user.account)
      throw new BztError(
        "PERMISSION_DENIED",
        "当前禅道账号与本地操作存储不一致。",
      );
    return user;
  }

  private link(
    page: "story-view" | "story-edit" | "task-view",
    id: number,
  ): string {
    const { baseUrl } = this.options;
    const base = baseUrl && normalizeZentaoBaseUrl(baseUrl);
    if (!base)
      throw new BztError("CONFIG_MISSING", "请为流程服务配置禅道基础地址。");
    return new URL(`${page}-${id}.html`, base).href;
  }

  private today() {
    const { clock, config } = this.options;
    if (!clock)
      throw new BztError("CONFIG_MISSING", "请为流程服务配置业务时钟。");
    return formatLocalDate(clock(), config.timezone ?? "Asia/Shanghai");
  }

  private month(input: string): string {
    if (input !== "上月" && input !== "本月" && input !== "下月") return input;
    const today = this.today();
    const offset = { 上月: -1, 本月: 0, 下月: 1 }[input];
    const index =
      Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1 + offset;
    return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
  }

  private async readPerson(input: string) {
    return (await this.resolveContext({ people: [input] })).people[0];
  }

  private async resolveContext(input: ResolveContextInput) {
    const context = await this.options.directory.resolveContext(input);
    // 目录截断时，未读取的记录仍可能影响姓名或拼音匹配的唯一性。
    if (context.completeness === "partial" || context.truncated)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "禅道目录读取不完整，无法准备操作。",
        {
          completeness: "partial",
          gaps: context.gaps,
        },
      );
    return context.data;
  }

  private roleInputs({ id, product, module }: StoryDetail): StoryRoles {
    const { config, storyRoles = this.options.store?.storyRoles } =
      this.options;
    const configured = config.modules[`${product}:${module}`];
    const defaults = config.moduleDefaults[product];
    let stored: StoryRoles["stored"];
    try {
      stored = storyRoles?.get(id);
    } catch (error) {
      if (!(error instanceof BztError) || error.code !== "NOT_FOUND")
        throw error;
    }
    return {
      stored,
      module: {
        maintainer: configured?.designLead ?? defaults?.designLead,
        devLead: configured?.devLead ?? defaults?.devLead,
      },
    };
  }

  private async readStory(
    client: ZentaoReadClient,
    id: number,
  ): Promise<StoryDetail> {
    try {
      const story = await getStoryDetail(client, id);
      if (story.type !== "story" || story.id !== id)
        throw new BztError(
          "ZENTAO_SCHEMA_MISMATCH",
          "禅道返回的需求类型或编号与请求不一致。",
        );
      if (story.deleted)
        throw new BztError("NOT_FOUND", "需求已删除，无法指派。");
      return story;
    } catch (error) {
      if (!(error instanceof BztError)) throw error;
      throw new BztError(
        error.code,
        `无法确认需求 #${id}，请检查需求及查看权限。`,
        {
          completeness: "partial",
          gaps: [
            {
              source: `story:${id}`,
              reason: `需求预检失败（${error.code}）。`,
            },
          ],
        },
      );
    }
  }
}
