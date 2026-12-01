import { z } from "zod";
import { getCapability } from "../api/capabilities.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import { createZentaoBusinessProvider } from "./providers/zentao-business-provider.ts";
import type { BusinessProvider } from "./ports/business-provider.ts";
import {
  operationPlanSchema,
  type OperationPlan,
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
  plainStoryCommentSchema,
  setStoryMetaInputSchema,
  type SetStoryMetaInput,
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
import type { User } from "../core/dto/org.ts";
import type { ProductPlan } from "../core/dto/plan.ts";
import type { Task } from "../core/dto/task.ts";
import type { Bug } from "../core/dto/bug.ts";
import { BztError } from "../core/errors.ts";
import { storyCloseCapability } from "../core/story-close.ts";
import { instanceHashOf } from "../core/store/index.ts";
import { htmlFragments } from "../domain/html-fragments.ts";
import { resolveStoryRoles } from "../domain/roles.ts";
import { detectStage } from "../domain/stage.ts";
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
import { taskCloseReadbackBasis } from "./lifecycle-evidence.ts";
import {
  lifecycleCandidateFilters,
  lifecycleCandidates,
} from "./lifecycle-session.ts";
import type { OperationExecutor } from "./operation.ts";
import {
  authorizePortalMetaFields,
  portalDenied,
  portalRoles,
} from "./portal-policy.ts";
import {
  assertPortalActor,
  designMembers,
  managesStoryModule,
  portalStoryRoles,
  readStoryRoleEvidence,
  roleChangeInScope,
  teamContains,
  writeStoryRoleEvidence,
  type PortalActorScope,
} from "./portal-story-scope.ts";
import {
  foldStageRequirements,
  resolveStoryStageApprovers,
  stageRequirementApprovers,
} from "./structured-notes.ts";

type StoryRoles = NonNullable<RuleInput["roles"]>;
type ScopedStory = Pick<
  StoryDetail,
  "id" | "product" | "module" | "openedBy" | "status" | "category"
>;
type Assignee = { readonly account: string; readonly roles: readonly string[] };
type FlowTask = Omit<Task, symbol> & { inheritedStory?: true };
type Warnings = PreparedOperation["warnings"];
type Cleanup = Extract<
  z.output<typeof closeStoriesInputSchema>,
  { mode: "cleanup" }
>["cleanup"];

/** FlowService 实际使用的存储子集（prepare/recordConfirmed 路径）。 */
export interface FlowStore {
  readonly location: {
    readonly instanceHash: string;
    readonly account: string;
  };
  readonly operations: {
    get(opId: string): {
      actor: string;
      kind: string;
      planJson: string;
      executedAt: number | null;
    };
  };
  readonly operationSteps: {
    list(opId: string): Array<{
      seq: number;
      action: string;
      zentaoId: number | null;
      state: string;
    }>;
  };
  readonly storyRoles: {
    get(storyId: number): {
      storyId: number;
      maintainer: string | null;
      receiver: string | null;
      updatedAt: number;
    };
    upsert(role: {
      storyId: number;
      maintainer: string | null;
      receiver: string | null;
      updatedAt: number;
    }): void;
  };
  readonly reschedules?: {
    listByStory(storyId: number): ReadonlyArray<{
      at: number;
      by: string;
      toMonth: string;
      fromMonth: string | null;
      reason: string;
    }>;
    append(input: {
      storyId: number;
      fromMonth: string | null;
      toMonth: string;
      reason: string;
      by: string;
      at: number;
    }): void;
  };
  readonly stageRequirements?: {
    get(storyId: number, stage: string): { decidedAt: number } | undefined;
    listByStory(storyId: number): ReadonlyArray<{
      stage: string;
      required: boolean;
    }>;
    upsert(input: {
      storyId: number;
      stage: string;
      required: boolean;
      waiverReason: string | null;
      decidedBy: string;
      decidedAt: number;
    }): void;
  };
  readonly waivers?: {
    get(key: {
      ruleId: string;
      objectType: string;
      objectId: string;
    }): { at: number } | undefined;
    upsert(input: {
      ruleId: string;
      objectType: string;
      objectId: string;
      reason: string;
      approvedBy: string;
      at: number;
    }): void;
  };
  readonly cache?: {
    get?(key: string, now?: number): string | undefined;
    set?(key: string, value: string, ttlMs: number): void;
    setPermanent?(key: string, value: string): void;
  };
  readonly intake?: { get(id: string): { feedbackByAccount: string | null } };
  readonly sourceLinks?: {
    listTo?(
      toType: string,
      toId: string,
    ): ReadonlyArray<{
      fromType: string;
      fromId: string;
      relation: string;
    }>;
    listFrom?(
      fromType: string,
      fromId: string,
    ): ReadonlyArray<{
      toType: string;
      toId: string;
      relation: string;
    }>;
    find(key: {
      fromType: string;
      fromId: string;
      toType: string;
      toId: string;
      relation: string;
    }): { origin: string } | undefined;
    upsert(input: {
      fromType: string;
      fromId: string;
      toType: string;
      toId: string;
      relation: string;
      origin: string;
      verifiedAt: number | null;
    }): void;
  };
}

interface FlowOptions {
  /** CR-009 §4.1：优先注入业务底座；仅传 client 时自动包一层禅道适配器。 */
  readonly provider?: BusinessProvider;
  readonly client?: ZentaoReadClient;
  readonly directory: Pick<DirectoryService, "resolveContext"> &
    Partial<Pick<DirectoryService, "catalogPeople">>;
  readonly executor: Pick<OperationExecutor, "prepare">;
  readonly storyRoles?: { readonly get: (id: number) => StoryRoles["stored"] };
  /** CR-009 §4.2：流程服务存储；SQLite LocalStore 或端口内存实现。 */
  readonly store?: FlowStore;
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
        | "write"
        | "timezone"
        | "calendar"
        | "naming"
        | "stageDefaults"
        | "products"
      >
    >;
}

const storyAssignmentStates = new Set([
  "draft",
  "reviewing",
  "review",
  "active",
  "changing",
]);
const scopedFlowKinds = [
  "assign_story",
  "close_stories",
  "set_story_meta",
  "handoff_story",
] as const;
type ScopedFlowKind = (typeof scopedFlowKinds)[number];
export function isScopedFlowKind(kind: string): kind is ScopedFlowKind {
  return scopedFlowKinds.some((item) => item === kind);
}
const flowCandidateStory = z.strictObject({
  ...lifecycleCandidateFilters,
  operation: z.enum(["assign_story", "close_stories"]),
  kind: z.literal("story"),
  product: z.int().positive().optional(),
});
type FlowStoryCandidates = z.output<typeof flowCandidateStory>;

const assignmentCloseCandidates = z.discriminatedUnion("kind", [
  flowCandidateStory,
  z.strictObject({
    ...lifecycleCandidateFilters,
    operation: z.literal("assign_story"),
    kind: z.literal("person"),
    storyIds: assignStoryInputSchema.shape.storyIds,
  }),
  z.strictObject({
    ...lifecycleCandidateFilters,
    operation: z.literal("close_stories"),
    kind: z.literal("team"),
  }),
  z.strictObject({
    ...lifecycleCandidateFilters,
    operation: z.literal("close_stories"),
    kind: z.literal("execution"),
    team: z.string().trim().min(1).max(100).optional(),
  }),
]);

type HandoffMode = z.output<typeof handoffStoryInputSchema>["mode"];
const handoffCandidateContext = {
  ...lifecycleCandidateFilters,
  operation: z.literal("handoff_story"),
  mode: z.enum(["activate", "from_design"]),
};
const objectId = z.int().positive();
const handoffCandidateInput = z.discriminatedUnion("kind", [
  z.strictObject({
    ...handoffCandidateContext,
    kind: z.literal("story"),
    product: objectId.optional(),
  }),
  z.strictObject({
    ...handoffCandidateContext,
    kind: z.literal("product"),
    storyId: objectId,
  }),
  z.strictObject({
    ...handoffCandidateContext,
    kind: z.literal("module"),
    storyId: objectId,
    product: objectId.optional(),
  }),
  z.strictObject({
    ...handoffCandidateContext,
    kind: z.literal("person"),
    storyId: objectId,
    product: objectId.optional(),
    module: objectId.optional(),
  }),
]);
type HandoffCandidates = z.output<typeof handoffCandidateInput>;
type HandoffRecipientSource = "team" | "module-lead" | "sole-rm";
type HandoffPerson = {
  readonly account: string;
  readonly realname?: string;
  readonly ambiguous?: boolean;
};
type DecomposeTemplate = "design" | "feature" | "next_stage";
const decomposeCandidateContext = {
  ...lifecycleCandidateFilters,
  operation: z.literal("decompose_stories"),
  template: z.enum(["design", "feature", "next_stage"]),
};
const decomposeCandidateInput = z.discriminatedUnion("kind", [
  z.strictObject({
    ...decomposeCandidateContext,
    kind: z.literal("story"),
    product: objectId.optional(),
  }),
  z.strictObject({
    ...decomposeCandidateContext,
    kind: z.literal("execution"),
    storyIds: assignStoryInputSchema.shape.storyIds,
  }),
  z.strictObject({
    ...decomposeCandidateContext,
    kind: z.literal("person"),
    storyIds: assignStoryInputSchema.shape.storyIds,
    execution: objectId,
  }),
]);
type DecomposeCandidates = z.output<typeof decomposeCandidateInput>;
const flowCandidateInput = z.union([
  assignmentCloseCandidates,
  handoffCandidateInput,
  decomposeCandidateInput,
]);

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
const closeReasonLabel = {
  done: "已完成",
  cancel: "已取消",
  duplicate: "重复",
  postponed: "延期",
  willnotdo: "不做",
};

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
  doneOnly = false,
  storyId?: number,
): OperationStep {
  return {
    action: "task.close",
    type: "task",
    product,
    id: task.id,
    readbackBasis: taskCloseReadbackBasis(
      task.inheritedStory ? { ...task, story: null } : task,
    ),
    fields: {
      ...(reason && { comment: field(reason, "user") }),
      ...(doneOnly && { doneOnly: field(true) }),
      ...(storyId && {
        story: field(storyId),
        execution: field(task.execution),
      }),
    },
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

function nonVersionKeywords(keywords: string | null | undefined) {
  return (keywords ?? "")
    .split(/[\s,，、;；]+/u)
    .filter((word) => word && !/^版本[:：]/u.test(word));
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

export class FlowService {
  private readonly provider: BusinessProvider;
  private readonly authorizedStageOps = new Map<string, Set<string>>();

  constructor(private readonly options: FlowOptions) {
    if (options.provider) this.provider = options.provider;
    else if (options.client)
      this.provider = createZentaoBusinessProvider({
        client: options.client,
        baseUrl: "",
      });
    else throw new BztError("CONFIG_MISSING", "请为流程服务配置业务底座。");
  }

  async portalCandidates(raw: unknown, actor: PortalActorScope) {
    const input = parseInput(
      flowCandidateInput,
      raw,
      "请核对候选目录的操作、筛选和依赖字段。",
    );
    await this.checkPortalActor(actor);
    if (input.operation === "handoff_story")
      return this.handoffCandidates(input, actor);
    if (input.operation === "decompose_stories")
      return this.decomposeCandidates(input, actor);
    const { kind, query, limit } = input;
    if (!["DS", "DM", "RM"].includes(actor.role)) portalDenied();
    if (kind === "story") return this.storyCandidates(input, actor);
    if (kind === "person") {
      const stories = await Promise.all(
        [...new Set(input.storyIds)].map((id) => this.readPortalStory(id)),
      );
      for (const story of stories) this.assertAssignmentScope(story, actor);
      const accounts = developmentAccounts(this.options.config);
      return this.peopleCandidates(query, limit, ({ account, role }) =>
        stories.every((story) =>
          this.assignmentRecipientAllowed(
            story.status,
            { account, roles: role ? [role] : [] },
            accounts,
          ),
        ),
      );
    }

    if (actor.role !== "RM") portalDenied();
    if (kind === "team") {
      const items = Object.entries(this.options.config.teams)
        .filter(
          ([id, team]) =>
            team.lead === actor.account &&
            this.candidateMatch(query, id, team.name),
        )
        .map(([id, { name }]) => ({ id, name }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        items.length > limit,
        [],
      );
    }
    const team = input.team ? this.cleanupTeam(input.team, actor) : undefined;
    const result = await this.cleanupExecutions(actor, team, query);
    return lifecycleCandidates(
      kind,
      result.items.slice(0, limit),
      result.truncated || result.items.length > limit,
      result.gaps,
    );
  }

  private async peopleCandidates(
    query: string,
    limit: number,
    allowed: (user: User) => boolean,
  ) {
    const { directory } = this.options;
    if (!directory.catalogPeople)
      throw new BztError("CONFIG_MISSING", "当前服务缺少授权人员目录。");
    const result = await directory.catalogPeople(
      query,
      Number.MAX_SAFE_INTEGER,
      allowed,
    );
    const items = result.truncated || result.gaps.length ? [] : result.items;
    return lifecycleCandidates(
      "person",
      items.slice(0, limit),
      result.truncated || items.length > limit,
      result.gaps,
    );
  }

  private handoffMatches(story: ScopedStory, mode: HandoffMode) {
    return mode === "from_design"
      ? story.category === "design" && story.status === "active"
      : story.category === "feature" &&
          ["draft", "active"].includes(story.status);
  }

  private assertHandoffScope(
    story: ScopedStory,
    mode: HandoffMode,
    actor: PortalActorScope,
  ) {
    if (
      (actor.role !== "DM" && actor.role !== "DS") ||
      !this.inMaintenanceScope(story, actor)
    )
      portalDenied();
    if (!this.handoffMatches(story, mode))
      throw new BztError("RULE_VIOLATION", "需求类别或状态不符合移交条件。");
  }

  private handoffRecipientAllowed(
    product: number,
    module: number,
    account: string,
  ) {
    const { config } = this.options;
    if (!config.roles.RM?.includes(account)) return false;
    const configured = config.modules[`${product}:${module}`];
    const lead = configured?.devLead ?? config.moduleDefaults[product]?.devLead;
    if (configured?.team)
      return config.teams[configured.team]?.lead === account;
    return lead ? lead === account : config.roles.RM.length === 1;
  }

  /** 配置默认必须与授权谓词一致：绑定团队时只认团队负责人，忽略会冲突的 devLead。 */
  private handoffConfiguredRecipient(
    product: number,
    module: number,
  ): { account: string; source: HandoffRecipientSource } | undefined {
    const { config } = this.options;
    const configured = config.modules[`${product}:${module}`];
    const teamId = configured?.team;
    if (teamId) {
      const lead = config.teams[teamId]?.lead;
      return lead ? { account: lead, source: "team" } : undefined;
    }
    const lead = configured?.devLead ?? config.moduleDefaults[product]?.devLead;
    return lead ? { account: lead, source: "module-lead" } : undefined;
  }

  /** 真实且已授权的目标人员；目录缺失时退回配置账号，由 readPerson 复核真实性。 */
  private async handoffAuthorizedPeople(
    product: number,
    module: number,
  ): Promise<{
    people: readonly HandoffPerson[];
    gaps: readonly { source: string; reason: string }[];
    truncated: boolean;
  }> {
    const { directory, config } = this.options;
    if (directory.catalogPeople) {
      const result = await directory.catalogPeople(
        "",
        Number.MAX_SAFE_INTEGER,
        ({ account }) => this.handoffRecipientAllowed(product, module, account),
      );
      return {
        people: result.items,
        gaps: result.gaps,
        truncated: result.truncated,
      };
    }
    return {
      people: (config.roles.RM ?? [])
        .filter((account) =>
          this.handoffRecipientAllowed(product, module, account),
        )
        .map((account): HandoffPerson => ({ account })),
      gaps: [],
      truncated: false,
    };
  }

  private async completeHandoffPeople(product: number, module: number) {
    const { people, truncated, gaps } = await this.handoffAuthorizedPeople(
      product,
      module,
    );
    if (truncated || gaps.length)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "人员目录读取不完整，无法确定合法接收人。",
        { completeness: "partial", gaps },
      );
    return people;
  }

  private async handoffModules(product: number) {
    const configured = this.options.config.products?.[product];
    if (!configured || configured.enabled === false || configured.probeOnly)
      portalDenied();
    return (await this.provider.listProductModules(product)).filter(
      ({ id, productId }) => id > 0 && productId === product,
    );
  }

  private async reviewedDesignTasks(story: StoryDetail) {
    const tasks = selectLeafTasks(await this.storyTasks(story));
    const stage = (task: FlowTask, expected: "review" | "handoff") => {
      const result = detectStage(task, {
        prefixes: this.options.config.naming?.taskPrefix,
      });
      return result.stage === expected && result.confidence === "confirmed";
    };
    const reviews = tasks.filter(
      (task) => stage(task, "review") && !isCancelledTask(task),
    );
    if (
      !reviews.length ||
      reviews.some(({ status }) => status !== "done" && status !== "closed")
    )
      throw new BztError(
        "RULE_VIOLATION",
        "设计需求的【评审】任务尚未完成，无法移交。",
      );
    return tasks.filter((task) => stage(task, "handoff"));
  }

  private handoffDefaultRecipient(
    product: number,
    module: number,
    people: readonly HandoffPerson[],
  ):
    | {
        account: string;
        realname: string;
        source: HandoffRecipientSource;
      }
    | undefined {
    if (!people.length) return undefined;
    const configured = this.handoffConfiguredRecipient(product, module);
    const match = configured
      ? people.find(({ account }) => account === configured.account)
      : undefined;
    if (configured && match)
      return {
        account: match.account,
        realname: match.realname ?? match.account,
        source: configured.source,
      };
    if (people.length === 1) {
      const only = people[0];
      if (!only) return undefined;
      return {
        account: only.account,
        realname: only.realname ?? only.account,
        source: "sole-rm",
      };
    }
    return undefined;
  }

  private async handoffCandidates(
    input: HandoffCandidates,
    actor: PortalActorScope,
  ) {
    if (actor.role !== "DM" && actor.role !== "DS") portalDenied();
    const { mode, kind, query, limit } = input;
    if (kind === "story")
      return this.storyCandidates(input, actor, (story) =>
        this.handoffMatches(story, mode),
      );
    const story = await this.readPortalStory(input.storyId);
    this.assertHandoffScope(story, mode, actor);
    const { config } = this.options;
    if (kind === "product") {
      if (mode !== "from_design") portalDenied();
      const items = Object.entries(config.products ?? {})
        .filter(
          ([id, item]) =>
            item.enabled !== false &&
            !item.probeOnly &&
            this.candidateMatch(query, id, item.name),
        )
        .map(([id, { name }]) => ({ id: Number(id), name }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        items.length > limit,
        [],
      );
    }
    if (
      mode === "activate" &&
      (input.product !== undefined ||
        kind !== "person" ||
        input.module !== undefined)
    )
      portalDenied();
    const product = input.product ?? story.product;
    const modules = await this.handoffModules(product);
    if (kind === "module") {
      const items = modules
        .filter(({ id, name }) => this.candidateMatch(query, id, name))
        .map(({ id, name: path }) => ({ id, path }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        items.length > limit,
        [],
      );
    }
    const module =
      input.module ?? (product === story.product ? story.module : undefined);
    if (module == null || !modules.some(({ id }) => id === module))
      throw new BztError("MISSING_REQUIRED", "请先选择目标产品的模块。", {
        missing: ["module"],
      });
    if (!this.options.directory.catalogPeople)
      throw new BztError("CONFIG_MISSING", "当前服务缺少授权人员目录。");
    const authorized = await this.handoffAuthorizedPeople(product, module);
    const invalid = authorized.truncated || authorized.gaps.length > 0;
    const matched = invalid
      ? []
      : authorized.people.filter(({ account, realname }) =>
          this.candidateMatch(query, account, realname ?? account),
        );
    const items = matched.slice(0, limit).map((person) => ({
      account: person.account,
      realname: person.realname ?? person.account,
      ambiguous: Boolean(person.ambiguous),
    }));
    const resolved = invalid
      ? undefined
      : this.handoffDefaultRecipient(product, module, authorized.people);
    const result = lifecycleCandidates(
      kind,
      items,
      authorized.truncated || matched.length > limit,
      authorized.gaps,
    );
    return resolved ? { ...result, default: resolved } : result;
  }

  private decomposeMatches(story: ScopedStory, template: DecomposeTemplate) {
    return (
      story.status === "active" &&
      (template === "next_stage"
        ? story.category === "design" || story.category === "feature"
        : story.category === template)
    );
  }

  private async decomposeCandidates(
    input: DecomposeCandidates,
    actor: PortalActorScope,
  ) {
    const { kind, template, query, limit } = input;
    if (
      !["DM", "DS", "RM"].includes(actor.role) ||
      (actor.role !== "RM" && template !== "design")
    )
      portalDenied();
    if (kind === "story")
      return this.storyCandidates(input, actor, (story) =>
        this.decomposeMatches(story, template),
      );
    const stories = await Promise.all(
      [...new Set(input.storyIds)].map((id) => this.readPortalStory(id)),
    );
    if (stories.some((story) => !this.inMaintenanceScope(story, actor)))
      portalDenied();
    if (stories.some((story) => !this.decomposeMatches(story, template)))
      throw new BztError(
        "RULE_VIOLATION",
        "所选需求未激活或与拆解模板不匹配。",
      );
    const products = new Set(stories.map(({ product }) => product));
    const list = await this.provider.listExecutions();
    if (list.truncated)
      return lifecycleCandidates(kind, [], true, [
        { source: "executions", reason: "执行目录已截断。" },
      ]);
    const items = [];
    const projects = new Map<number, readonly number[]>();
    for (const { id, name, project, status, begin, end } of list.items) {
      if (
        !["wait", "doing"].includes(status) ||
        !begin ||
        !end ||
        begin > end ||
        (kind === "person"
          ? id !== input.execution
          : !this.candidateMatch(query, id, name))
      )
        continue;
      const native =
        projects.get(project) ??
        (await this.provider.getProjectProducts(project));
      projects.set(project, native);
      if ([...products].some((product) => !native.includes(product))) continue;
      const members = await this.provider.getExecutionTeam(id);
      if (!members.includes(actor.account)) continue;
      if (kind === "person")
        return this.peopleCandidates(query, limit, ({ account }) =>
          members.includes(account),
        );
      items.push({ id, name, untrusted: true });
    }
    if (kind === "person") portalDenied();
    return lifecycleCandidates(
      kind,
      items.slice(0, limit),
      items.length > limit,
      [],
    );
  }

  private candidateMatch(query: string, id: number | string, label: string) {
    const value = query.normalize("NFKC").toLowerCase();
    return (
      String(id).toLowerCase() === value.replace(/^#/u, "") ||
      label.normalize("NFKC").toLowerCase().includes(value)
    );
  }

  private async storyCandidates(
    input: Pick<FlowStoryCandidates, "kind" | "product" | "query" | "limit">,
    actor: PortalActorScope,
    eligible: (story: ScopedStory) => boolean = (story) =>
      storyAssignmentStates.has(story.status),
  ) {
    const { product, query, limit } = input;
    const scope = this.options.config.products ?? {};
    const products = Object.entries(scope).filter(
      ([id, entry]) =>
        (product === undefined || Number(id) === product) &&
        entry.enabled !== false &&
        !entry.probeOnly,
    );
    if (product !== undefined && !products.length) portalDenied();
    const gaps: { source: string; reason: string }[] = [];
    if (!products.length)
      gaps.push({
        source: "products",
        reason: "缺少可信产品配置，无法确认可操作的需求范围。",
      });
    const items = new Map<
      number,
      {
        id: number;
        title: string;
        product: number;
        module: number | null;
        status: string;
        untrusted: true;
      }
    >();
    let truncated = false;
    for (const [key] of products) {
      const productId = Number(key);
      try {
        const page = await this.provider.listProductStories(productId);
        truncated ||= page.truncated;
        if (page.truncated)
          gaps.push({
            source: `stories:${productId}`,
            reason: "需求目录已截断。",
          });
        for (const story of page.items) {
          if (
            story.type !== "story" ||
            story.product !== productId ||
            story.deleted ||
            !eligible(story) ||
            !this.inMaintenanceScope(story, actor) ||
            !this.candidateMatch(query, story.id, story.title)
          )
            continue;
          const { id, title, status } = story;
          items.set(id, {
            id,
            title,
            status,
            product: productId,
            module: story.module ?? null,
            untrusted: true,
          });
        }
      } catch (error) {
        if (!(error instanceof BztError) || error.code === "AUTH_FAILED")
          throw error;
        gaps.push({
          source: `stories:${productId}`,
          reason: "需求目录读取失败。",
        });
      }
    }
    const rows = [...items.values()];
    return lifecycleCandidates(
      input.kind,
      rows.slice(0, limit),
      truncated || rows.length > limit,
      gaps,
    );
  }

  /** 从本人角色表逐一验证，每次用单一职责检查整个请求。 */
  async prepareExternal(
    kind: ScopedFlowKind,
    raw: unknown,
  ): Promise<PreparedOperation> {
    const { account } = await this.currentUser();
    for (const page of portalRoles(this.options.config.roles, account)) {
      if (!page.actions.includes(kind)) continue;
      const actor = { account, role: page.id };
      try {
        if (kind === "assign_story")
          return await this.assignStory(raw, actor, true);
        if (kind === "close_stories")
          return await this.closeStories(raw, actor, true);
        if (kind === "handoff_story")
          return await this.handoffStory(raw, actor);
        return await this.setStoryMeta(raw, actor, true);
      } catch (error) {
        if (!(error instanceof BztError && error.code === "PERMISSION_DENIED"))
          throw error;
        // 接收人归属与操作者职责无关，换用兼任职责也不能解决。
        if (kind === "handoff_story" && error.details?.field === "receiver")
          throw error;
      }
    }
    return portalDenied();
  }

  async assignStory(
    raw: unknown,
    actor?: PortalActorScope,
    warningsOnlyOnViolation = false,
  ): Promise<PreparedOperation> {
    const parsed = assignStoryInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new BztError(
        "INVALID_INPUT",
        "请提供有效的需求编号和指派对象，并检查指派参数。",
      );
    const { executor, config } = this.options;
    const { storyIds, to, comment, notify } = parsed.data;
    if (actor) await this.checkPortalActor(actor);
    if (comment !== undefined) this.assertPlainComment(comment);
    const person = await this.readPerson(to);
    if (!person) throw new BztError("NOT_FOUND", "未找到指派对象。");

    const ids = [...new Set(storyIds)];
    const stories = await Promise.all(
      ids.map((id) => (actor ? this.readPortalStory(id) : this.readStory(id))),
    );
    const accounts = developmentAccounts(config);
    if (actor && warningsOnlyOnViolation) {
      for (const story of stories) this.assertAssignmentScope(story, actor);
      if (
        stories.some(
          (story) =>
            !this.assignmentRecipientAllowed(story.status, person, accounts),
        )
      )
        return emptyPreview(
          "assign_story",
          "当前需求尚未就绪，请通过移交操作交给研发。",
          [{ code: "R04", message: "草稿或评审中的需求不能直接指派给研发。" }],
        );
    }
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
      this.assertAssignment(story, person, actor);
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
      ...(actor && { flowRole: actor.role }),
      summary: `将 ${ids.length} 条需求指派给 ${person.account}。`,
      steps,
      affects: [
        `${person.account} ${person.realname}`.trim(),
        ...previousAffects,
      ],
      warnings,
    });
  }

  async handoffStory(
    raw: unknown,
    actor?: PortalActorScope,
  ): Promise<PreparedOperation> {
    const input = parseInput(
      handoffStoryInputSchema,
      raw,
      "请检查移交模式、需求编号和接收人。",
    );
    const { config, executor, instanceVersion } = this.options;
    const fromDesign = input.mode === "from_design";
    if (fromDesign && !actor)
      return this.prepareExternal("handoff_story", input);
    if (input.comment !== undefined) this.assertPlainComment(input.comment);
    if (actor) await this.checkPortalActor(actor);
    const story = actor
      ? await this.readPortalStory(input.storyId)
      : await this.readStory(input.storyId);
    if (actor) this.assertHandoffScope(story, input.mode, actor);
    else if (!this.handoffMatches(story, input.mode))
      throw new BztError("RULE_VIOLATION", "需求类别或状态不符合移交条件。");
    const sections = specSections(story.spec ?? "");
    const feature = fromDesign ? input.feature : undefined;
    const scope =
      feature?.scope === undefined ? sections.scope : [feature.scope];
    if (!scope.length)
      throw new BztError(
        "RULE_VIOLATION",
        "缺少本次实现范围，请先补齐需求正文。",
      );

    const warnings: Warnings = [];
    const steps: OperationStep[] = [];
    const summary = `移交需求 #${story.id} 给研发主管。`;
    const storyUrl = this.link("story-view", story.id);
    if (fromDesign) {
      const handoff = await this.reviewedDesignTasks(story);
      warnings.push({
        code: "MANUAL_DESIGN_CLOSE",
        message: `【移交后请人工收尾】请核对并完成【传递】任务${handoff.length ? ` ${handoff.map(({ id }) => this.link("task-view", id)).join("、")}` : "（未找到任务，请打开原需求核对）"}，再关闭原设计需求 ${storyUrl}。`,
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
    if (
      fromDesign &&
      !(await this.handoffModules(product)).some(({ id }) => id === module)
    )
      portalDenied();
    const authorized = await this.completeHandoffPeople(product, module ?? 0);
    const explicit = input.receiver
      ? await this.readPerson(input.receiver)
      : undefined;
    if (input.receiver && !explicit)
      throw new BztError("NOT_FOUND", "未找到移交接收人。");
    let person = explicit;
    if (!person) {
      const resolved = this.handoffDefaultRecipient(
        product,
        module ?? 0,
        authorized,
      );
      if (!resolved) {
        if (!authorized.length)
          throw new BztError(
            "CONFIG_MISSING",
            "目标模块没有合法的研发接收人：请检查模块绑定的团队负责人是否为研发主管，或模块研发负责人配置；团队/模块映射矛盾时请先修正业务配置。",
          );
        throw new BztError(
          "MISSING_REQUIRED",
          "目标模块存在多个合法研发接收人，请明确选择接收人。",
        );
      }
      person = await this.readPerson(resolved.account);
      if (!person) throw new BztError("NOT_FOUND", "未找到移交接收人。");
    }
    if (!authorized.some(({ account }) => account === person.account))
      throw new BztError(
        "PERMISSION_DENIED",
        "接收人不在目标模块授权的研发范围内，请检查团队或模块配置。",
        { field: "receiver" },
      );
    if (fromDesign && module && actor) {
      const maintainer = actor.account;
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
      steps.push({
        action: "story.create",
        type: "story",
        product,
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
          verify: field(
            specText(story.verify ?? "")
              .trim()
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;") ||
              `按原设计需求 #${story.id} 的评审范围核对。`,
          ),
        },
        cacheKeys: [`stories:${product}`],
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
          ? `请在禅道手动激活新建的研发需求，可从原设计需求 ${storyUrl} 查看关联。手工激活经过普通编辑可能清空刚建立的双向关联，请在激活后核对并重新关联。`
          : `请在禅道手动激活需求 ${storyUrl}。`,
      });
    if (fromDesign) {
      // 22.6 v1 激活走普通编辑，会清空未回传的 linkStories；先激活再互链，
      // 避免刚建立的派生关系被激活覆盖。能力不允许时由上面的提示要求人工复核。
      steps.push({
        action: "story.linkStory",
        type: "story",
        product,
        fromStep: 1,
        fields: { stories: field([story.id]) },
        cacheKeys: [`story:${story.id}`, `stories:${story.product}`],
      });
    }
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
          input.receiver !== undefined ? "user" : "derived",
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
      ...(actor && { flowRole: actor.role }),
      ...(fromDesign && {
        flowHandoffSource: {
          id: story.id,
          product: story.product,
          module: story.module ?? null,
        },
      }),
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
    const { executor } = this.options;
    const normalized = this.month(toMonth);
    const stories = await Promise.all(
      [...new Set(storyIds)].map((id) => this.readStory(id)),
    );
    const plansByProduct = new Map(
      await Promise.all(
        [...new Set(stories.map(({ product }) => product))].map(
          async (id): Promise<[number, readonly ProductPlan[]]> => [
            id,
            await this.completeList(`plans:${id}`, () =>
              this.provider.listProductPlans(id),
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

  async closeStories(
    raw: unknown,
    actor?: PortalActorScope,
    warningsOnlyOnViolation = false,
  ): Promise<PreparedOperation> {
    const input = parseInput(
      closeStoriesInputSchema,
      raw,
      "请检查关闭模式、需求编号和清理范围。",
    );
    const { executor } = this.options;
    if (actor) {
      await this.checkPortalActor(actor);
      if (
        input.mode === "cleanup"
          ? actor.role !== "RM"
          : !["DS", "DM", "RM"].includes(actor.role)
      )
        portalDenied();
    }
    if (input.mode === "cleanup") {
      const { steps, warnings, scope } = await this.cleanupSteps(
        input.cleanup,
        actor,
      );
      const summary = `按 R14 核对历史任务，拟关闭 ${steps.length} 个叶子任务。`;
      return steps.length
        ? executor.prepare({
            kind: "close_stories",
            ...(actor && {
              flowRole: actor.role,
              flowCleanup: { ...input.cleanup, scope },
            }),
            summary,
            steps,
            warnings,
          })
        : emptyPreview("close_stories", summary, warnings);
    }
    const reason = input.closedReason ?? "done";
    if (actor) this.assertCloseReason(reason, input.comment);
    else if (input.comment !== undefined)
      this.assertPlainComment(input.comment);
    const stories = await Promise.all(
      [...new Set(input.storyIds)].map((id) =>
        actor ? this.readPortalStory(id) : this.readStory(id),
      ),
    );
    const steps: OperationStep[] = [];
    const warnings: Warnings = [];
    if (
      actor &&
      stories.some((story) => !this.inMaintenanceScope(story, actor))
    )
      portalDenied();
    for (const story of stories) {
      let leaves;
      try {
        leaves = actor
          ? await this.portalCloseTasks(story, actor, reason)
          : selectLeafTasks(await this.storyTasks(story));
      } catch (error) {
        if (
          warningsOnlyOnViolation &&
          error instanceof BztError &&
          error.code === "RULE_VIOLATION"
        )
          return emptyPreview("close_stories", "当前条件不满足按完成关闭。", [
            { code: error.code, message: error.message },
          ]);
        throw error;
      }
      if (story.status !== "closed")
        steps.push(
          storyStep(story, "story.close", {
            closedReason: field(
              reason,
              input.closedReason === undefined ? "default" : "user",
            ),
            ...(input.comment && { comment: field(input.comment, "user") }),
          }),
        );
      for (const task of leaves) {
        if (task.status === "done")
          steps.push(
            taskClose(task, story.product, undefined, true, actor && story.id),
          );
        else if (!isTaskFinished(task.status))
          warnings.push({
            code: "UNFINISHED_TASK",
            message: `需求 #${story.id} 的未完成任务将保留，请决定是否继续处理：${this.link("task-view", task.id)}。`,
          });
      }
    }
    const summary = `收尾 ${stories.length} 条需求及其已完成的叶子任务。`;
    if (!steps.length) return emptyPreview("close_stories", summary, warnings);
    try {
      return await executor.prepare({
        kind: "close_stories",
        ...(actor && { flowRole: actor.role }),
        summary,
        steps,
        warnings,
      });
    } catch (error) {
      if (
        !(error instanceof BztError) ||
        error.code !== "CAPABILITY_UNVERIFIED" ||
        ![storyCloseCapability(reason), "story.close"].includes(
          String(error.details?.capability),
        )
      )
        throw error;
      return emptyPreview(
        "close_stories",
        `当前禅道实例尚未验证「${closeReasonLabel[reason]}」关闭，请在禅道处理。`,
        stories
          .filter(({ status }) => status !== "closed")
          .map(({ id }) => ({
            code: error.code,
            message: `请在禅道核对并关闭需求 #${id}：${this.link("story-view", id)}。`,
          })),
      );
    }
  }

  async setStoryMeta(
    raw: unknown,
    actor?: PortalActorScope,
    manualScopeGuidance = false,
  ): Promise<PreparedOperation> {
    const input = parseInput(
      setStoryMetaInputSchema,
      raw,
      "请提供有效的需求编号和待修改的元数据；普通评论不能包含结构化备注或 HTML。",
    );
    const {
      storyId,
      version,
      scope,
      stageRequirements,
      roles,
      waiver,
      comment,
    } = input;
    if (actor) {
      await this.checkPortalActor(actor);
      if (scope && manualScopeGuidance) {
        // 正文编辑未验证，仅在当前职责可访问的对象上保留禅道手工入口。
        const supported = { ...input, scope: undefined };
        authorizePortalMetaFields(actor.role, supported);
        await this.assertPortalMeta(
          await this.readPortalStory(storyId),
          actor,
          supported,
        );
      } else authorizePortalMetaFields(actor.role, input);
    }
    const { config, executor } = this.options;
    const rule = waiver?.rule.toUpperCase();
    const releaseGate = rule === "R13" || rule === "RELEASE_GATE";
    if (
      releaseGate &&
      !config.roles.PM?.includes((await this.currentUser()).account)
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "只有产品管理角色可以登记发布门禁例外。",
      );
    if (scope)
      throw new BztError(
        "CAPABILITY_UNVERIFIED",
        `正文变更能力尚未验证，请在禅道编辑需求 ${this.link("story-edit", storyId)}。`,
        { manual: { kind: "story_spec", id: storyId } },
      );
    const story = actor
      ? await this.readPortalStory(storyId)
      : await this.readStory(storyId);
    if (actor) await this.assertPortalMeta(story, actor, input);
    let stageApprovers: readonly string[] | undefined;
    if (stageRequirements && Object.keys(stageRequirements).length > 0) {
      let storedRoles:
        | {
            storyId: number;
            maintainer: string | null;
            receiver: string | null;
            updatedAt: number;
          }
        | undefined;
      try {
        storedRoles = this.options.store?.storyRoles.get(storyId);
      } catch (error) {
        if (!(error instanceof BztError && error.code === "NOT_FOUND"))
          throw error;
      }
      stageApprovers = actor
        ? stageRequirementApprovers(
            config.roles,
            this.trustedRoles(story).maintainer,
          )
        : resolveStoryStageApprovers(config, story, storedRoles);
      if (
        (actor !== undefined || stageApprovers.length > 0) &&
        !stageApprovers.includes(
          actor?.account ?? (await this.currentUser()).account,
        )
      ) {
        throw new BztError(
          "PERMISSION_DENIED",
          "只有产品管理、设计管理、研发管理或当前需求维护人可以调整阶段要求。",
        );
      }
    }
    const warnings: Warnings = [];
    const steps: OperationStep[] = [];
    if (version)
      steps.push(
        storyStep(story, "story.edit", {
          keywords: field(
            [
              ...nonVersionKeywords(story.keywords),
              formatVersionTag(version),
            ].join(","),
            "user",
          ),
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
    if (comment)
      steps.push(
        storyStep(story, "story.comment", { comment: field(comment, "user") }),
      );
    if (roles)
      warnings.push({
        code: "ROLE_TAG_UNCHANGED",
        message:
          "禅道需求正文微标签保持原样，确认后通过结构化评论留痕，并更新本地角色缓存。",
      });
    const prepared = await executor.prepare({
      kind: "set_story_meta",
      ...(actor && { flowRole: actor.role }),
      summary: `更新需求 #${storyId} 的元数据。`,
      steps,
      warnings,
    });
    if (stageApprovers && prepared.opId) {
      this.authorizedStageOps.set(prepared.opId, new Set(stageApprovers));
      this.options.store?.cache?.set?.(
        `stage-meta-approvers-v1:${prepared.opId}`,
        JSON.stringify({ storyId, approvers: [...stageApprovers] }),
        30 * 24 * 60 * 60_000,
      );
    }
    return prepared;
  }

  private readPersistedStageApprovers(
    opId: string,
    storyId: number,
  ): readonly string[] | undefined {
    try {
      const cachedGrant = this.options.store?.cache?.get?.(
        `stage-meta-approvers-v1:${opId}`,
        0,
      );
      if (!cachedGrant) return undefined;
      const parsedGrant = z
        .strictObject({
          storyId: z.number().int().positive(),
          approvers: z.array(z.string()),
        })
        .safeParse(JSON.parse(cachedGrant));
      return parsedGrant.success && parsedGrant.data.storyId === storyId
        ? parsedGrant.data.approvers
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 异步确认回写入口（供 Workbench 使用）：
   * 优先复用持久化审批人（零额外上游回读）；仅当无持久化记录时补读目标需求。
   */
  async recordConfirmedWithStory(
    opId: string,
    result: OperationResult,
  ): Promise<void> {
    const resolvedStories = new Map<number, StoryDetail>();
    const store = this.options.store;
    if (store) {
      try {
        const record = store.operations.get(opId);
        if (record.kind === "set_story_meta") {
          const { plan } = storedPlan.parse(JSON.parse(record.planJson));
          const done = store.operationSteps
            .list(opId)
            .filter(
              ({ seq, state, action, zentaoId }) =>
                state === "done" &&
                action === "story.comment" &&
                zentaoId !== null &&
                readNote(
                  "meta",
                  plan.steps[seq - 1]?.fields.comment?.value,
                  metadata,
                )?.stageRequirements !== undefined,
            );
          for (const row of done) {
            if (
              row.zentaoId !== null &&
              !resolvedStories.has(row.zentaoId) &&
              this.readPersistedStageApprovers(opId, row.zentaoId) === undefined
            ) {
              try {
                resolvedStories.set(
                  row.zentaoId,
                  await this.readStory(row.zentaoId),
                );
              } catch {
                // 回读失败时回退到 recordConfirmed 既有角色与模块校验。
              }
            }
          }
        }
      } catch {
        // 交由 recordConfirmed 统一处理异常。
      }
    }
    this.recordConfirmed(opId, result, resolvedStories);
  }

  recordConfirmed(
    opId: string,
    result: OperationResult,
    resolvedStories?: ReadonlyMap<number, StoryDetail>,
  ): void {
    /* CR-009 §4.2: recordConfirmed 只在具备完整补充存储时生效。 */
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
      const reschedules = store.reschedules;
      if (
        reschedules &&
        record.kind === "reschedule_story" &&
        step.action === "story.edit"
      ) {
        const comment = steps[row.seq];
        if (comment?.action !== "story.comment" || comment.id !== storyId)
          continue;
        const change = readNote(
          "reschedule",
          comment.fields.comment?.value,
          rescheduleNote,
        );
        if (!change) continue;
        const prior = reschedules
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
          reschedules.append({
            storyId,
            ...change,
            by: record.actor,
            at,
          });
      }
      const stageRequirements = store.stageRequirements;
      if (
        stageRequirements &&
        record.kind === "set_story_meta" &&
        step.action === "story.comment"
      ) {
        const comment = step.fields.comment?.value;
        const meta = readNote("meta", comment, metadata);
        const roleApprovers = [
          ...(this.options.config.roles.PM ?? []),
          ...(this.options.config.roles.DM ?? []),
          ...(this.options.config.roles.RM ?? []),
        ];
        const moduleMaintainers = [
          ...Object.values(this.options.config.modules).map(
            (m) => m.designLead,
          ),
          ...Object.values(this.options.config.moduleDefaults).map(
            (m) => m.designLead,
          ),
        ].filter((lead): lead is string => Boolean(lead));
        const preparedApprovers = this.authorizedStageOps.get(opId);
        const persistedApprovers = this.readPersistedStageApprovers(
          opId,
          storyId,
        );
        let storedRoleRecord:
          | {
              storyId: number;
              maintainer: string | null;
              receiver: string | null;
              updatedAt: number;
            }
          | undefined;
        try {
          storedRoleRecord = store.storyRoles.get(storyId);
        } catch (error) {
          if (!(error instanceof BztError && error.code === "NOT_FOUND"))
            throw error;
        }
        const liveStory = resolvedStories?.get(storyId);
        const liveApprovers = liveStory
          ? resolveStoryStageApprovers(
              this.options.config,
              liveStory,
              storedRoleRecord,
            )
          : undefined;
        const actorAuthorized =
          liveApprovers !== undefined
            ? liveApprovers.length === 0 || liveApprovers.includes(record.actor)
            : persistedApprovers !== undefined
              ? persistedApprovers.length === 0 ||
                persistedApprovers.includes(record.actor)
              : preparedApprovers !== undefined
                ? preparedApprovers.size === 0 ||
                  preparedApprovers.has(record.actor)
                : roleApprovers.length === 0 ||
                  roleApprovers.includes(record.actor) ||
                  moduleMaintainers.includes(record.actor) ||
                  storedRoleRecord?.maintainer === record.actor;
        this.authorizedStageOps.delete(opId);
        for (const [stage, requirement] of Object.entries(
          meta?.stageRequirements ?? {},
        )) {
          if (
            !actorAuthorized ||
            !requirement ||
            (stageRequirements.get(storyId, stage)?.decidedAt ?? -Infinity) >=
              at
          )
            continue;
          stageRequirements.upsert({
            storyId,
            stage,
            required: requirement.required,
            waiverReason: requirement.reason ?? null,
            decidedBy: record.actor,
            decidedAt: at,
          });
        }
        if (meta?.roles)
          this.saveRoles(
            store,
            { id: storyId, product: step.product },
            meta.roles,
            at,
            ["PM", "DM", "RM"].includes(stored.plan.flowRole ?? ""),
          );
        const waiver = readNote("waiver", comment, waiverSchema);
        const waivers = store.waivers;
        if (waiver && waivers) {
          const key = {
            ruleId: waiver.rule,
            objectType: "story",
            objectId: String(storyId),
          };
          if ((waivers.get(key)?.at ?? -Infinity) < at)
            waivers.upsert({
              ...key,
              reason: waiver.reason,
              approvedBy: record.actor,
              at,
            });
        }
      }
      if (record.kind === "handoff_story" && step.action === "story.create") {
        const maintainer = step.fields.assignedTo?.value;
        const receiver = steps.find(
          ({ action, fromStep }) =>
            action === "story.assign" && fromStep === row.seq,
        )?.fields.assignedTo?.value;
        if (typeof maintainer === "string" && typeof receiver === "string")
          this.saveRoles(
            store,
            { id: storyId, product: step.product },
            { maintainer, receiver },
            at,
            stored.plan.flowHandoffSource !== undefined &&
              (stored.plan.flowRole === "DM" || stored.plan.flowRole === "DS"),
          );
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
        const sourceLinks = store.sourceLinks;
        if (!sourceLinks) continue;
        const derives = { ...key, relation: "derives" };
        if (!sourceLinks.find(derives))
          sourceLinks.upsert({
            ...derives,
            origin: "local",
            verifiedAt: null,
          });
        if (
          done.some(
            ({ seq, zentaoId }) => seq === index + 1 && zentaoId === storyId,
          )
        ) {
          const links = { ...key, relation: "links" };
          if (sourceLinks.find(links)?.origin !== "native")
            sourceLinks.upsert({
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
          { id: storyId, product: step.product },
          { receiver: step.fields.assignedTo.value },
          at,
          stored.plan.flowRole === "DM" || stored.plan.flowRole === "DS",
        );
      }
    }
  }

  private saveRoles(
    store: FlowStore,
    story: { id: number; product: number },
    roles: z.output<typeof metaRolesSchema>,
    at: number,
    trusted = true,
  ) {
    const storyId = story.id;
    if (trusted) writeStoryRoleEvidence(store.cache, story, roles, at);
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

  private async checkDesignHandoff(
    plan: OperationPlan,
    source: NonNullable<OperationPlan["flowHandoffSource"]>,
    actor: PortalActorScope,
    rows: ReturnType<FlowStore["operationSteps"]["list"]>,
  ) {
    const [create] = plan.steps;
    if (!create) return portalDenied();
    const actions = [
      "story.create",
      ...(plan.steps[1]?.action === "story.activate" ? ["story.activate"] : []),
      "story.linkStory",
      "story.assign",
      "story.comment",
    ];
    const product = create.product;
    const module = objectId.safeParse(create.fields.module?.value).data;
    const modules = z
      .tuple([objectId])
      .safeParse(create.fields.modules?.value).data;
    const link = z
      .tuple([objectId])
      .safeParse(plan.steps.at(-3)?.fields.stories?.value).data;
    const recipient = plan.steps.at(-2)?.fields.assignedTo?.value;
    const creation = rows.find(({ seq }) => seq === 1);
    if (
      module === undefined ||
      modules?.[0] !== module ||
      create.fields.product?.value !== product ||
      create.fields.category?.value !== "feature" ||
      create.fields.status?.value !== "draft" ||
      create.fields.assignedTo?.value !== actor.account ||
      link?.[0] !== source.id ||
      typeof recipient !== "string" ||
      plan.steps.length !== actions.length ||
      plan.steps.some(
        (step, index) =>
          step.action !== actions[index] ||
          step.product !== product ||
          step.type !== "story" ||
          step.id !== undefined ||
          step.fromStep !== (index === 0 ? undefined : 1),
      ) ||
      !creation ||
      creation.zentaoId === source.id ||
      rows.length !== actions.length ||
      rows.some(
        ({ seq, action, zentaoId }) =>
          action !== actions[seq - 1] ||
          (seq > 1 && zentaoId !== null && zentaoId !== creation.zentaoId),
      )
    )
      return portalDenied();

    const story = await this.readPortalStory(source.id);
    if (
      story.product !== source.product ||
      (story.module ?? null) !== source.module
    )
      throw new BztError(
        "PLAN_STALE",
        "原设计需求归属已变化，请重新生成预览。",
      );
    this.assertHandoffScope(story, "from_design", actor);
    await this.reviewedDesignTasks(story);
    const availableModules = await this.handoffModules(product);
    if (!availableModules.some(({ id }) => id === module)) portalDenied();
    const people = await this.completeHandoffPeople(product, module);
    if (
      !people.some(({ account }) => account === recipient) ||
      (!this.options.directory.catalogPeople &&
        (await this.readPerson(recipient))?.account !== recipient)
    )
      portalDenied();
    if (creation.state === "done") {
      if (creation.zentaoId === null) return portalDenied();
      const created = await this.readPortalStory(creation.zentaoId);
      if (
        created.product !== product ||
        created.module !== module ||
        created.category !== "feature" ||
        created.openedBy !== actor.account
      )
        portalDenied();
    }
  }

  /** 只接收已落盘的准备计划；不重新准备或信任确认请求中的对象或字段。 */
  async checkPortalWrite(opId: string, actor?: PortalActorScope, seq?: number) {
    const { store, config } = this.options;
    if (!store) return portalDenied();
    const record = store.operations.get(opId);
    if (!isScopedFlowKind(record.kind)) return;
    const { plan, instanceHash } = storedPlan.parse(
      JSON.parse(record.planJson),
    );
    if (
      record.actor !== store.location.account ||
      instanceHash !== store.location.instanceHash ||
      plan.kind !== record.kind
    )
      portalDenied();
    const fromDesign =
      record.kind === "handoff_story" &&
      plan.steps.some(({ action }) => action === "story.create");
    if (!plan.flowRole)
      throw new BztError("PLAN_STALE", "请按当前职责重新生成操作预览。");
    if (!actor) {
      const { account } = await this.currentUser();
      const page = portalRoles(config.roles, account).find(
        ({ id }) => id === plan.flowRole,
      );
      if (!page) return portalDenied();
      actor = { account, role: page.id };
    } else {
      assertPortalActor(config, actor, store.location.account);
      if (plan.flowRole !== actor.role) portalDenied();
    }
    const rows = store.operationSteps.list(opId);
    if (fromDesign) {
      if (!plan.flowHandoffSource)
        throw new BztError("PLAN_STALE", "请按当前职责重新生成设计移交预览。");
      await this.checkDesignHandoff(plan, plan.flowHandoffSource, actor, rows);
      return;
    }
    const checked = new Map<number, StoryDetail>();
    const storyAt = async (id: number, product: number) => {
      const story = checked.get(id) ?? (await this.readPortalStory(id));
      if (story.product !== product) portalDenied();
      checked.set(id, story);
      return story;
    };
    if (plan.flowCleanup && actor.role !== "RM") portalDenied();
    const cleanup = plan.flowCleanup
      ? await this.cleanupSteps(plan.flowCleanup, actor)
      : undefined;
    let assignee:
      NonNullable<Awaited<ReturnType<FlowService["readPerson"]>>> | undefined;
    for (const row of rows) {
      if (
        (seq !== undefined && row.seq !== seq) ||
        row.state === "done" ||
        row.state === "skipped"
      )
        continue;
      const step = plan.steps[row.seq - 1];
      if (!step?.id || step.action !== row.action) portalDenied();
      if (record.kind === "assign_story" && step.action === "story.assign") {
        const account = step.fields.assignedTo?.value;
        if (typeof account !== "string") return portalDenied();
        assignee ??= await this.readPerson(account);
        if (!assignee || assignee.account !== account) portalDenied();
        this.assertAssignment(
          await storyAt(step.id, step.product),
          assignee,
          actor,
        );
      } else if (record.kind === "handoff_story") {
        const story = await storyAt(step.id, step.product);
        this.assertHandoffScope(story, "activate", actor);
        const assignment = plan.steps.find(
          (entry) => entry.action === "story.assign",
        );
        const recipient = assignment?.fields.assignedTo?.value;
        if (
          assignment?.id !== story.id ||
          typeof recipient !== "string" ||
          !this.handoffRecipientAllowed(
            story.product,
            story.module ?? 0,
            recipient,
          ) ||
          (await this.readPerson(recipient))?.account !== recipient
        )
          portalDenied();
      } else if (record.kind === "close_stories") {
        if (step.action === "story.close") {
          const story = await storyAt(step.id, step.product);
          const reason = String(step.fields.closedReason?.value);
          if (row.state === "unknown" && story.status === "closed") {
            if (!this.inMaintenanceScope(story, actor)) portalDenied();
          } else await this.portalCloseTasks(story, actor, reason);
        } else if (step.action === "task.close") {
          const task = await this.provider.getTaskDetail(step.id);
          if (
            task.id !== step.id ||
            (task.product != null && task.product !== step.product)
          )
            portalDenied();
          let parent = task;
          const visited = new Set([task.id]);
          while (
            parent.story == null &&
            parent.parent != null &&
            !visited.has(parent.parent)
          ) {
            const id = parent.parent;
            visited.add(id);
            parent = await this.provider.getTaskDetail(id);
            if (
              parent.id !== id ||
              parent.deleted ||
              parent.execution !== task.execution
            )
              portalDenied();
          }
          if (task.deleted || parent.deleted || parent.story == null)
            return portalDenied();
          const story = await storyAt(parent.story, step.product);
          if (!this.inMaintenanceScope(story, actor)) portalDenied();
          if (
            step.fields.story?.value !== story.id ||
            step.fields.execution?.value !== task.execution
          )
            portalDenied();
          if (cleanup) {
            const current = cleanup.steps.find((item) => item.id === task.id);
            const matchingClass =
              current &&
              current.fields.doneOnly?.value === step.fields.doneOnly?.value;
            // unknown 只可核对已关闭结果，或完成同一 B 类步骤已经发起的取消后关闭。
            const settling =
              row.state === "unknown" &&
              (task.status === "closed" ||
                (task.status === "cancel" &&
                  story.status === "closed" &&
                  !step.fields.doneOnly)) &&
              cleanup.candidates.has(task.id);
            if (!matchingClass && !settling)
              throw new BztError(
                "PLAN_STALE",
                "任务已不符合原清理范围或 R14 分类，请重新生成预览。",
              );
            continue;
          }
          // 常规需求收尾只关预览中的已完成叶子。
          const linkedClose = plan.steps.find(
            (entry) => entry.action === "story.close" && entry.id === story.id,
          );
          if (step.fields.doneOnly?.value !== true) portalDenied();
          if (
            !(
              await this.portalCloseTasks(
                story,
                actor,
                String(linkedClose?.fields.closedReason?.value ?? "cancel"),
              )
            ).some(
              ({ id, status }) =>
                id === task.id && (status === "done" || status === "closed"),
            )
          )
            throw new BztError(
              "RULE_VIOLATION",
              "需求任务状态已变化，请重新生成关闭预览。",
            );
        } else portalDenied();
      } else if (record.kind === "set_story_meta") {
        const story = await storyAt(step.id, step.product);
        const note = step.fields.comment?.value;
        const meta = readNote("meta", note, metadata);
        const waiver = readNote("waiver", note, waiverSchema);
        const input: SetStoryMetaInput = {
          storyId: story.id,
          ...(step.action === "story.edit" ? { version: "1" } : {}),
          ...(waiver ? { waiver } : {}),
          ...(meta?.roles ? { roles: meta.roles } : {}),
          ...(meta?.stageRequirements
            ? { stageRequirements: meta.stageRequirements }
            : {}),
        };
        authorizePortalMetaFields(actor.role, input);
        await this.assertPortalMeta(story, actor, input);
        if (
          meta?.stageRequirements &&
          !stageRequirementApprovers(
            config.roles,
            this.trustedRoles(story).maintainer,
          ).includes(actor.account)
        )
          portalDenied();
        if (
          step.action === "story.edit" &&
          JSON.stringify(nonVersionKeywords(story.keywords)) !==
            JSON.stringify(
              nonVersionKeywords(String(step.fields.keywords?.value)),
            )
        )
          throw new BztError(
            "PLAN_STALE",
            "需求的关键词已变化，请重新生成预览。",
          );
      } else portalDenied();
    }
  }

  private async checkPortalActor(actor: PortalActorScope) {
    assertPortalActor(
      this.options.config,
      actor,
      (await this.currentUser()).account,
    );
  }

  private async readPortalStory(id: number) {
    let story;
    try {
      story = await this.readStory(id);
    } catch (error) {
      if (error instanceof BztError && error.code !== "AUTH_FAILED")
        throw new BztError(
          "PERMISSION_DENIED",
          "无法确认该需求的可操作范围。",
          error.details,
        );
      throw error;
    }
    const products = this.options.config.products;
    const product = products?.[story.product];
    if (
      (products && Object.keys(products).length && !product) ||
      product?.enabled === false ||
      product?.probeOnly
    )
      portalDenied();
    return story;
  }

  private trustedRoles(story: ScopedStory) {
    return portalStoryRoles(
      this.options.config,
      story,
      readStoryRoleEvidence(this.options.store?.cache, story),
    );
  }

  private inMaintenanceScope(story: ScopedStory, actor: PortalActorScope) {
    const { config } = this.options;
    const maintainer = this.trustedRoles(story).maintainer;
    if (actor.role === "DS") return maintainer === actor.account;
    if (actor.role === "RM") {
      if (managesStoryModule(config, actor, story)) return true;
      // 显式模块/团队归属优先，不能靠当前指派或接收人覆盖其他团队归属。
      const module = config.modules[`${story.product}:${story.module ?? 0}`];
      return (
        !module?.team &&
        !module?.devLead &&
        !config.moduleDefaults[story.product]?.devLead &&
        readStoryRoleEvidence(this.options.store?.cache, story)?.receiver ===
          actor.account
      );
    }
    return (
      actor.role === "DM" &&
      (managesStoryModule(config, actor, story) ||
        (maintainer != null &&
          designMembers(config, actor).includes(maintainer)))
    );
  }

  private assertAssignmentScope(story: ScopedStory, actor?: PortalActorScope) {
    if (
      actor &&
      (!["DS", "DM", "RM"].includes(actor.role) ||
        !this.inMaintenanceScope(story, actor))
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "无法确认当前职责对该需求的维护范围。",
      );
    if (story.status === "closed")
      throw new BztError("RULE_VIOLATION", "已关闭的需求不能重新指派。");
    if (actor && !storyAssignmentStates.has(story.status))
      throw new BztError("RULE_VIOLATION", "需求状态无法确认，暂时不能指派。");
  }

  private assignmentRecipientAllowed(
    status: string,
    { account, roles }: Assignee,
    development: ReadonlySet<string>,
  ) {
    if (!["draft", "reviewing", "review"].includes(status)) return true;
    const { config } = this.options;
    const designer =
      config.roles.DM?.includes(account) ||
      config.roles.DS?.includes(account) ||
      Object.entries(config.teams).some(
        ([id, team]) =>
          (id === "design" || team.executionKinds?.includes("design")) &&
          teamContains(team, account),
      ) ||
      roles.some((role) => role === "design" || role === "designer");
    return (
      !!designer ||
      (!development.has(account) &&
        !config.roles.RD?.includes(account) &&
        !roles.includes("dev"))
    );
  }

  private assertAssignment(
    story: ScopedStory,
    person: Assignee,
    actor?: PortalActorScope,
  ) {
    this.assertAssignmentScope(story, actor);
    if (
      actor &&
      !this.assignmentRecipientAllowed(
        story.status,
        person,
        developmentAccounts(this.options.config),
      )
    )
      throw new BztError(
        "RULE_VIOLATION",
        "草稿或评审中的需求不能直接指派给研发，请使用 handoff_story。",
      );
  }

  private assertPlainComment(comment: string) {
    if (!plainStoryCommentSchema.safeParse(comment).success)
      throw new BztError(
        "INVALID_INPUT",
        "普通评论不能包含结构化备注或 HTML。",
      );
  }

  private assertCloseReason(reason: string, comment?: string) {
    if (reason !== "done" && !comment)
      throw new BztError("MISSING_REQUIRED", "取消类关闭必须说明业务原因。");
    if (comment !== undefined) this.assertPlainComment(comment);
  }

  private async portalCloseTasks(
    story: StoryDetail,
    actor: PortalActorScope,
    reason: string,
  ) {
    if (!this.inMaintenanceScope(story, actor)) portalDenied();
    if (reason === "done" && story.status === "draft")
      throw new BztError("RULE_VIOLATION", "草稿需求不能按完成关闭。");
    let tasks;
    try {
      tasks = selectLeafTasks(await this.storyTasks(story));
    } catch (error) {
      if (
        reason === "done" &&
        error instanceof BztError &&
        error.details?.completeness === "partial"
      )
        throw new BztError(
          "RULE_VIOLATION",
          "任务读取不完整，不能按完成关闭。",
          error.details,
        );
      throw error;
    }
    if (reason === "done" && tasks.some((task) => !isTaskFinished(task.status)))
      throw new BztError(
        "RULE_VIOLATION",
        "仍有未完成的叶子任务，不能按完成关闭。",
      );
    return tasks;
  }

  private async assertPortalMeta(
    story: StoryDetail,
    actor: PortalActorScope,
    input: SetStoryMetaInput,
  ) {
    const { config, store } = this.options;
    const { account, role } = actor;
    if (role === "DS" || role === "DM" || role === "RM") {
      if (!this.inMaintenanceScope(story, actor)) portalDenied();
    } else if (role === "FB") {
      if (story.openedBy !== account && story.feedbackBy !== account) {
        const links =
          store?.sourceLinks?.listTo?.("story", String(story.id)) ?? [];
        const raised = links.some((link) => {
          if (link.fromType !== "intake" || link.relation !== "source")
            return false;
          try {
            return (
              store?.intake?.get(link.fromId).feedbackByAccount === account
            );
          } catch (error) {
            if (error instanceof BztError && error.code === "NOT_FOUND")
              return false;
            throw error;
          }
        });
        if (!raised) portalDenied();
      }
    } else if (role === "RD" || role === "QA") {
      if (
        story.openedBy !== account &&
        story.assignedTo !== account &&
        this.trustedRoles(story).receiver !== account &&
        !story.tasks?.some((task) => task.assignedTo === account)
      )
        portalDenied();
    }
    if (input.roles) {
      for (const field of ["maintainer", "receiver"] as const) {
        const account = input.roles[field];
        if (!account) continue;
        if (!roleChangeInScope(config, actor, story, field, account))
          portalDenied();
        const person = await this.readPerson(account);
        if (person?.account !== account) portalDenied();
      }
    }
  }

  private cleanupTeam(input: string, actor?: PortalActorScope) {
    const teams = this.options.config.teams;
    const exact = teams[input];
    const matches = exact
      ? [exact]
      : Object.values(teams).filter(({ name }) => name === input);
    if (matches.length !== 1)
      throw new BztError(
        matches.length ? "AMBIGUOUS_ENTITY" : "NOT_FOUND",
        "无法唯一定位清理范围内的团队。",
      );
    const selected = matches[0]!;
    if (actor && selected.lead !== actor.account) portalDenied();
    return selected;
  }

  private async cleanupExecutions(
    actor: PortalActorScope,
    team: TeamConfig["teams"][string] | undefined,
    query: string,
  ) {
    const { config } = this.options;
    const products = Object.entries(config.products ?? {}).filter(
      ([, product]) =>
        product.enabled !== false &&
        !product.probeOnly &&
        product.projects.length > 0,
    );
    const gaps: { source: string; reason: string }[] = [];
    const items: { id: number; name: string; untrusted: true }[] = [];
    if (!products.length)
      return {
        items,
        truncated: false,
        gaps: [
          {
            source: "products",
            reason: "缺少可信产品与项目配置，无法确认清理执行范围。",
          },
        ],
      };
    let executions;
    try {
      executions = await this.provider.listExecutions();
    } catch (error) {
      if (!(error instanceof BztError) || error.code === "AUTH_FAILED")
        throw error;
      return {
        items,
        truncated: false,
        gaps: [{ source: "executions", reason: "执行目录读取失败。" }],
      };
    }
    if (executions.truncated)
      return {
        items,
        truncated: true,
        gaps: [{ source: "executions", reason: "执行目录已截断。" }],
      };

    const projects = new Map<number, readonly number[]>();
    for (const execution of executions.items) {
      if (!this.candidateMatch(query, execution.id, execution.name)) continue;
      const configured = products.filter(([, product]) =>
        product.projects.includes(execution.project),
      );
      if (!configured.length) continue;
      try {
        const native =
          projects.get(execution.project) ??
          (await this.provider.getProjectProducts(execution.project));
        projects.set(execution.project, native);
        if (!configured.some(([id]) => native.includes(Number(id)))) continue;
        const members = await this.provider.getExecutionTeam(execution.id);
        if (
          members.includes(actor.account) &&
          (!team ||
            !team.members.length ||
            team.members.some((member) => members.includes(member)))
        )
          items.push({
            id: execution.id,
            name: execution.name,
            untrusted: true,
          });
      } catch (error) {
        if (!(error instanceof BztError) || error.code === "AUTH_FAILED")
          throw error;
        gaps.push({
          source: `execution:${execution.id}`,
          reason: "执行项目或团队归属读取失败。",
        });
      }
    }
    return { items, truncated: false, gaps };
  }

  private async cleanupSteps(
    { scope, classes = ["A"], reason }: Cleanup,
    actor?: PortalActorScope,
  ) {
    if (classes.includes("B") && !reason)
      throw new BztError("MISSING_REQUIRED", "关闭 B 类任务必须填写清理原因。");
    const { config, store } = this.options;
    const selectedTeam = scope.team
      ? this.cleanupTeam(scope.team, actor)
      : undefined;
    if (actor && reason !== undefined) this.assertPlainComment(reason);
    const teamAccounts = selectedTeam
      ? new Set([selectedTeam.lead, ...selectedTeam.members])
      : undefined;
    const before = scope.beforeMonth
      ? `${this.month(scope.beforeMonth)}-01`
      : undefined;
    const execution = scope.execution
      ? (await this.resolveContext({ execution: scope.execution })).execution
      : undefined;
    if (scope.execution && !execution)
      throw new BztError("NOT_FOUND", "未找到清理范围内的执行。");
    let executionIds: number[];
    if (actor) {
      const selection = await this.cleanupExecutions(
        actor,
        selectedTeam,
        execution ? String(execution.id) : "",
      );
      if (selection.truncated || selection.gaps.length)
        throw new BztError(
          "ZENTAO_UNAVAILABLE",
          "清理范围读取不完整，无法准备操作。",
          {
            completeness: "partial",
            gaps: selection.gaps,
          },
        );
      if (execution && !selection.items.some(({ id }) => id === execution.id))
        portalDenied();
      executionIds = selection.items.map(({ id }) => id);
    } else {
      executionIds = execution
        ? [execution.id]
        : (
            await this.completeList("executions", () =>
              this.provider.listExecutions(),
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
    const bugsByProduct = new Map<
      number,
      Promise<{ readonly items: readonly Bug[]; truncated: boolean }>
    >();
    for (const [id, scopedTasks] of groups) {
      const story =
        id === null
          ? undefined
          : actor
            ? await this.readPortalStory(id)
            : await this.readStory(id);
      if (actor && (!story || !this.inMaintenanceScope(story, actor))) continue;
      const tasksComplete =
        story?.status === "active" &&
        story.category === "feature" &&
        scopedTasks.some(({ status }) => status === "done");
      let bugs: Bug[] | undefined;
      if (story && tasksComplete) {
        let pending = bugsByProduct.get(story.product);
        if (!pending) {
          pending = this.provider.listProductBugs(story.product);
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
      let storedRoles:
        | {
            storyId: number;
            maintainer: string | null;
            receiver: string | null;
            updatedAt: number;
          }
        | undefined;
      if (story) {
        try {
          storedRoles = store?.storyRoles.get(story.id);
        } catch (error) {
          if (!(error instanceof BztError && error.code === "NOT_FOUND"))
            throw error;
        }
      }
      const requirements = story
        ? store?.stageRequirements?.listByStory(story.id)
        : undefined;
      const defaultStageMap: Readonly<Record<string, { required: boolean }>> =
        story?.category === "design"
          ? (config.stageDefaults?.design ?? {
              design: { required: true },
              review: { required: true },
              handoff: { required: true },
            })
          : (config.stageDefaults?.feature ?? {
              dev: { required: true },
              interface: { required: false },
              test: { required: true },
              acceptance: { required: true },
              delivery: { required: true },
            });
      const required = story
        ? foldStageRequirements(
            defaultStageMap,
            requirements ?? [],
            story.actions,
            actor
              ? stageRequirementApprovers(
                  config.roles,
                  this.trustedRoles(story).maintainer,
                )
              : resolveStoryStageApprovers(config, story, storedRoles),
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
              category === "A",
              actor && story.id,
            ),
          );
      }
    }
    const teamId =
      selectedTeam &&
      Object.keys(config.teams).find(
        (key) => config.teams[key] === selectedTeam,
      );
    return {
      steps,
      warnings,
      candidates,
      scope: {
        ...(teamId && { team: teamId }),
        ...(execution && { execution: String(execution.id) }),
        ...(before && { beforeMonth: before.slice(0, 7) }),
      },
    };
  }

  private async storyTasks(story: StoryDetail): Promise<FlowTask[]> {
    const linkedIds = (story.tasks ?? []).map(({ id }) => id);
    const tasks = await this.loadTasks(
      story.executions.map(({ id }) => id),
      linkedIds,
    );
    const rows = tasks.filter(
      (task) => !task.deleted && task.story === story.id,
    );
    const found = new Set(rows.map(({ id }) => id));
    if (linkedIds.some((id) => !found.has(id)))
      throw this.readGap(`story:${story.id}:tasks`, "需求关联任务读取不完整");
    return rows;
  }

  private async loadTasks(
    executionIds: number[],
    taskIds: number[] = [],
  ): Promise<FlowTask[]> {
    const pages = await Promise.all(
      [...new Set(executionIds)].map(async (id) => {
        const source = `execution:${id}:tasks`;
        const items = await this.completeList(source, () =>
          this.provider.listExecutionTasks(id),
        );
        if (items.some(({ execution }) => execution !== id))
          throw this.readGap(source, "返回的任务与执行归属不一致");
        return items;
      }),
    );
    const tasks = new Map<number, FlowTask>(
      pages.flat().map((task) => [task.id, task]),
    );
    const read = async (id: number) => {
      try {
        const task = await this.provider.getTaskDetail(id);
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
        throw this.readGap(`task:${id}`, error.code);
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
        if (missing.size) throw this.readGap("tasks", "父子任务关系不完整");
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
          throw this.readGap(`task:${task.id}`, "父子任务关系存在循环");
        visited.add(id);
        const parent = tasks.get(id);
        if (!parent || parent.deleted) break;
        if (parent.story !== null)
          return { ...task, story: parent.story, inheritedStory: true };
        id = parent.parent;
      }
      return task;
    });
  }

  private async completeList<T>(
    source: string,
    read: () => Promise<{ readonly items: readonly T[]; truncated: boolean }>,
  ): Promise<T[]> {
    let result;
    try {
      result = await read();
    } catch (error) {
      if (!(error instanceof BztError)) throw error;
      throw this.readGap(source, error.code);
    }
    if (result.truncated) throw this.readGap(source, "分页结果已截断");
    return [...result.items];
  }

  private readGap(source: string, reason: string) {
    return new BztError(
      "ZENTAO_UNAVAILABLE",
      "禅道数据读取不完整，无法准备操作。",
      { completeness: "partial", gaps: [{ source, reason }] },
    );
  }

  private async currentUser() {
    const { store } = this.options;
    const user = await this.provider.getCurrentUser();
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

  private async readStory(id: number): Promise<StoryDetail> {
    try {
      const story = await this.provider.getStoryDetail(id);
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
