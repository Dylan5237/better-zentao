import { z } from "zod";
import { BztError } from "../../core/errors.ts";
import { storyCloseCapability } from "../../core/story-close.ts";
import { currentUserDto, userDto } from "../../core/dto/org.ts";
import { productDto, productModuleMenuSchema } from "../../core/dto/product.ts";
import { productPlanDto } from "../../core/dto/plan.ts";
import { executionDto } from "../../core/dto/execution.ts";
import type { TaskWorkState } from "../../core/dto/execution.ts";
import { taskDtoFor, taskDetailDtoFor } from "../../core/dto/task.ts";
import {
  taskActivateFields,
  taskEffortFields,
  taskStartFields,
  type TaskEffort,
} from "../../core/dto/task-write.ts";
import { bugDtoFor } from "../../core/dto/bug.ts";
import {
  storyDtoFor,
  storyDetailDtoFor,
  storyDetailV2DtoFor,
  requirementDetailDtoFor,
} from "../../core/dto/story.ts";
import type { Task } from "../../core/dto/task.ts";
import type { Story, StoryDetail } from "../../core/dto/story.ts";
import type { OperationStep } from "../../contracts/operation.ts";
import {
  storyReviewStatus,
  storySubmitReviewStatus,
} from "../../domain/story-lifecycle.ts";
import {
  assertNativeStoryWorkflowTarget,
  assertStoryReviewForm,
  storyReviewResults,
  type SupportedStoryReview,
} from "../../core/dto/story-review.ts";
import type { OperationGateway } from "../ports/operation-gateway.ts";
import {
  assertTaskEditFacts,
  assertTaskSubtaskExecution,
  assertTaskWorkStarted,
  needsRunningTaskScope,
} from "../../domain/task-lifecycle.ts";
import type {
  BusinessProvider,
  PagedList,
} from "../ports/business-provider.ts";
import {
  assertStoryReviewReadbackBasis,
  assertStoryUnlinkUnchanged,
  assertTaskCloseReadbackBasis,
  assertTaskEffortWriteBasis,
  assertTaskWriteBasis,
  matchesStoryReviewConclusion,
  matchesStoryReviewSubmission,
  matchingNewAction,
  storyCandidateMatches,
  storyRevision,
  storyUnlinkEvidence,
  taskCandidateMatches,
  taskLifecycleSnapshot,
} from "../lifecycle-evidence.ts";
import { parseZentaoDateTime } from "../../core/calendar.ts";
import { instanceHashOf } from "../../core/store/location.ts";
import { normalizeZentaoBaseUrl } from "../../core/base-url.ts";

/**
 * CR-009 §4.1（M1-BASE-01）：零禅道依赖的内存业务底座。
 * 不导入任何 src/api/* 与 ZentaoReadClient；DTO 均经 src/core/dto
 * 的 zod 白名单投影构造，与 HTTP 实现产出同构品牌对象。
 */

const timezone = "Asia/Shanghai";
const storyDto = storyDtoFor(timezone);
const storyDetailDto = storyDetailDtoFor(timezone);
const storyDetailV2Dto = storyDetailV2DtoFor(timezone);
const requirementDetailDto = requirementDetailDtoFor(timezone);
const taskDto = taskDtoFor(timezone);
const taskDetailDto = taskDetailDtoFor(timezone);
const bugDto = bugDtoFor(timezone);

const accountText = z.string().trim().min(1);
const positiveId = z.coerce.number().int().positive();

/** 能力覆盖：生命周期候选默认未验证，可显式覆写模拟；永久禁用能力不可覆写。 */
export type MemoryCapabilityOverride = Readonly<{
  id: string;
  state: "verified" | "unverified" | "disabled" | "cli-only";
}>;

/** 读故障注入：source -> 错误码（映射为 BztError 以驱动 partial/gaps）。 */
export type MemoryReadFaultInput = Readonly<{ code: string }>;

export interface MemoryStorySeed {
  readonly id: number;
  readonly product: number;
  readonly module?: number | null;
  readonly title: string;
  readonly status?: string;
  readonly category?: "feature" | "design" | "other" | null;
  readonly assignedTo?: string | null;
  readonly openedBy?: string | null;
  readonly spec?: string | null;
  readonly verify?: string | null;
  readonly plan?: readonly number[];
  readonly executions?: readonly number[];
  readonly deleted?: boolean;
  readonly openedDate?: string | null;
  readonly lastEditedDate?: string | null;
  readonly closedDate?: string | null;
  readonly closedReason?: string | null;
  readonly keywords?: string | null;
  readonly pri?: number | null;
  readonly version?: number | null;
  readonly feedbackBy?: string | null;
  readonly estimate?: number | null;
  readonly changedBy?: string | null;
  readonly reviewers?: readonly string[];
  readonly reviewerCandidates?: readonly string[];
  readonly reviewByDefault?: boolean;
  readonly reviewDateRequired?: boolean;
  readonly linkStories?: readonly number[];
  readonly linkRequirements?: readonly number[];
}

export interface MemoryTaskSeed {
  readonly id: number;
  readonly execution: number;
  readonly name: string;
  readonly status: Task["status"];
  readonly assignedTo?: string | null;
  readonly story?: number | null;
  readonly parent?: number | null;
  readonly isParent?: boolean;
  readonly deleted?: boolean;
  readonly deadline?: string | null;
  readonly estStarted?: string | null;
  readonly openedBy?: string | null;
  readonly openedDate?: string | null;
  readonly product?: number | null;
  readonly realStarted?: string | null;
  readonly finishedBy?: string | null;
  readonly finishedDate?: string | null;
  readonly closedBy?: string | null;
  readonly closedDate?: string | null;
  readonly closedReason?: string | null;
  readonly module?: number | null;
  readonly type?: string;
  readonly mode?: Task["mode"];
  readonly desc?: string | null;
  readonly pri?: number | null;
  readonly estimate?: number | null;
  readonly consumed?: number | null;
  readonly left?: number | null;
}

export interface MemoryBugSeed {
  readonly id: number;
  readonly product: number;
  readonly title: string;
  readonly status?: string;
  readonly severity?: number;
  readonly story?: number | null;
  readonly deleted?: boolean;
}

export interface MemoryExecutionSeed {
  readonly id: number;
  readonly project: number;
  readonly name: string;
  readonly begin: string;
  readonly end: string;
  readonly status?: string;
  readonly type?: string;
  readonly teamMembers?: readonly string[];
}

export interface MemoryProductSeed {
  readonly id: number;
  readonly name: string;
  readonly deleted?: boolean;
  readonly modules?: readonly { id: number; name: string }[];
  readonly projects?: readonly number[];
}

export interface MemoryPlanSeed {
  readonly id: number;
  readonly product: number;
  readonly parent?: number | null;
  readonly title: string;
  readonly begin?: string | null;
  readonly end?: string | null;
  readonly status?: string;
  readonly deleted?: boolean;
}

export interface MemoryStoryActionSeed {
  readonly storyId: number;
  readonly id: number;
  readonly actor: string;
  readonly action: string;
  readonly date?: string | null;
  readonly comment?: string | null;
}

export interface MemoryUserSeed {
  readonly id: number;
  readonly account: string;
  readonly realname: string;
  readonly role?: string | null;
  readonly dept?: number | null;
  readonly pinyin?: string | null;
  readonly deleted?: boolean;
}

/** 写故障注入：模拟透传成功、明确拒绝、超时/unknown、回读不一致与并发外部编辑。 */
export type MemoryWriteFault =
  | { readonly kind: "ok" }
  | {
      readonly kind: "reject";
      readonly code: "ZENTAO_BUSINESS_ERROR" | "PERMISSION_DENIED";
    }
  | { readonly kind: "unknown" }
  | { readonly kind: "readbackMismatch" }
  | { readonly kind: "externalEdit" };

export interface MemoryProviderSeed {
  readonly baseUrl?: string;
  readonly instanceHash?: string;
  readonly currentUser?: MemoryUserSeed | undefined;
  readonly users?: readonly MemoryUserSeed[];
  readonly products?: readonly MemoryProductSeed[];
  readonly plans?: readonly MemoryPlanSeed[];
  readonly executions?: readonly MemoryExecutionSeed[];
  readonly stories?: readonly MemoryStorySeed[];
  readonly requirements?: readonly MemoryStorySeed[];
  readonly storyActions?: readonly MemoryStoryActionSeed[];
  readonly tasks?: readonly MemoryTaskSeed[];
  readonly bugs?: readonly MemoryBugSeed[];
  readonly capabilities?: readonly MemoryCapabilityOverride[];
  /** 读路径故障：source 名称 -> 故障定义。 */
  readonly readFaults?: Readonly<Record<string, MemoryReadFaultInput>>;
  /** 写路径故障：action 名称 -> 故障序列（按调用次数依次消耗）。 */
  readonly writeFaults?: Readonly<Record<string, readonly MemoryWriteFault[]>>;
}

interface MemoryStory {
  readonly id: number;
  readonly product: number;
  module: number | null;
  title: string;
  pri: number | null;
  version: number | null;
  feedbackBy: string | null;
  status: string;
  category: "feature" | "design" | "other" | null;
  assignedTo: string | null;
  readonly openedBy: string | null;
  spec: string | null;
  verify: string | null;
  plan: number[];
  executions: number[];
  readonly deleted: boolean;
  readonly openedDate: string | null;
  lastEditedDate: string | null;
  closedDate: string | null;
  closedReason: string | null;
  keywords: string | null;
  linkStories: number[];
  linkRequirements: number[];
  estimate: number | null;
  changedBy: string | null;
  reviewers: string[];
  reviewerCandidates: string[];
  reviewByDefault: boolean;
  reviewDateRequired: boolean;
}

type MemoryTask = { -readonly [K in keyof MemoryTaskSeed]: MemoryTaskSeed[K] };
type MemoryAction = Omit<MemoryStoryActionSeed, "storyId"> & {
  extra?: string;
  history?: readonly { field: string; old: string; new: string }[];
};
const testCandidates = new Set([
  "story.edit.fields",
  "story.close.done",
  "story.close.duplicate",
  "story.close.postponed",
  "story.close.willnotdo",
  "story.change",
  "story.review",
  "story.submitReview",
  "story.unlinkStory",
  "requirement.unlinkStory",
  "story.reopen",
  "requirement.linkStory",
  "task.create.subtask",
  "task.edit",
  "task.assign",
  "task.start",
  "task.pause",
  "task.restart",
  "task.cancel",
  "task.activate",
  "task.comment",
  "task.recordEffort",
]);
const stamp = "2026-11-24 12:00:00";

const defaultBaseUrl = "https://memory.fixture.test/";

function page<T>(items: readonly T[]): PagedList<T> {
  return { items: [...items], truncated: false };
}

function zentaoMs(value: string | null): number {
  if (value === null) return 0;
  return parseZentaoDateTime(value, timezone) ?? 0;
}

function memoryFault(source: string, fault: MemoryReadFaultInput): never {
  throw new BztError("ZENTAO_UNAVAILABLE", "内存底座读取故障。", {
    completeness: "partial",
    gaps: [{ source, reason: `注入故障（${fault.code}）。` }],
  });
}

/**
 * CR-009 PC-02：内存业务底座。写入直接变更内部状态并计数，
 * 供测试断言“拒绝路径上游写入数为 0”。
 */
export type MemoryBusinessProvider = BusinessProvider & {
  upstreamWriteCount(): number;
  inspectStory(storyId: number): MemoryStory | undefined;
  mutateStory(
    storyId: number,
    patch: { readonly assignedTo?: string | null; readonly status?: string },
  ): void;
};

export function createMemoryBusinessProvider(
  seed: MemoryProviderSeed = {},
): MemoryBusinessProvider {
  const baseUrl = seed.baseUrl ?? defaultBaseUrl;
  // 与 LocalStore 同口径：从归一化 baseUrl 派生实例哈希（执行器会交叉校验）。
  const instanceHash =
    seed.instanceHash ??
    instanceHashOf(normalizeZentaoBaseUrl(baseUrl)?.href ?? baseUrl);
  const users = [...(seed.users ?? [])];
  const products = new Map<
    number,
    {
      id: number;
      name: string;
      deleted: boolean;
      modules: { id: number; name: string }[];
      projects: readonly number[];
    }
  >();
  const plans = new Map<
    number,
    {
      id: number;
      product: number;
      parent: number | null;
      title: string;
      begin: string | null;
      end: string | null;
      status: string;
      deleted: boolean;
    }
  >();
  const executions = new Map<
    number,
    {
      id: number;
      project: number;
      name: string;
      begin: string;
      end: string;
      status: string;
      type: string;
      teamMembers: readonly string[];
    }
  >();
  const stories = new Map<number, MemoryStory>();
  const requirements = new Map<number, MemoryStory>();
  const storyActions = new Map<number, MemoryAction[]>();
  const taskActions = new Map<number, MemoryAction[]>();
  const taskEfforts = new Map<number, TaskEffort[]>();
  const tasks = new Map<number, MemoryTask>();
  const bugs = new Map<
    number,
    {
      id: number;
      product: number;
      title: string;
      status: string;
      severity: number;
      story: number | null;
      deleted: boolean;
    }
  >();
  const capabilityOverrides = new Map<
    string,
    MemoryCapabilityOverride["state"]
  >((seed.capabilities ?? []).map(({ id, state }) => [id, state]));
  const readFaults: Record<string, MemoryReadFaultInput> = {
    ...(seed.readFaults ?? {}),
  };
  const writeFaults = new Map<string, readonly MemoryWriteFault[]>(
    Object.entries(seed.writeFaults ?? {}).map(([action, faults]) => [
      action,
      [...faults],
    ]),
  );
  const writeFaultCursor = new Map<string, number>();
  const upstreamWrites = { count: 0 };
  let nextStoryId = 1;
  let nextActionId = 1;
  let nextTaskId = 1;

  for (const product of seed.products ?? [])
    products.set(product.id, {
      id: product.id,
      name: product.name,
      deleted: product.deleted ?? false,
      modules: [...(product.modules ?? [])],
      projects: [...(product.projects ?? [])],
    });
  for (const plan of seed.plans ?? [])
    plans.set(plan.id, {
      id: plan.id,
      product: plan.product,
      parent: plan.parent ?? null,
      title: plan.title,
      begin: plan.begin ?? null,
      end: plan.end ?? null,
      status: plan.status ?? "wait",
      deleted: plan.deleted ?? false,
    });
  for (const execution of seed.executions ?? [])
    executions.set(execution.id, {
      id: execution.id,
      project: execution.project,
      name: execution.name,
      begin: execution.begin,
      end: execution.end,
      status: execution.status ?? "doing",
      type: execution.type ?? "sprint",
      teamMembers: [...(execution.teamMembers ?? [])],
    });
  function seededStory(story: MemoryStorySeed): MemoryStory {
    return {
      ...story,
      module: story.module ?? null,
      status: story.status ?? "draft",
      category: story.category ?? "feature",
      assignedTo: story.assignedTo ?? null,
      openedBy: story.openedBy ?? currentAccount(),
      spec: story.spec ?? null,
      verify: story.verify ?? null,
      plan: [...(story.plan ?? [])],
      executions: [...(story.executions ?? [])],
      estimate: story.estimate ?? null,
      changedBy: story.changedBy ?? null,
      reviewers: [...(story.reviewers ?? [])],
      reviewerCandidates: [...(story.reviewerCandidates ?? [])],
      reviewByDefault: story.reviewByDefault ?? true,
      reviewDateRequired: story.reviewDateRequired ?? false,
      deleted: story.deleted ?? false,
      openedDate: story.openedDate ?? "2026-11-01 08:00:00",
      lastEditedDate: story.lastEditedDate ?? null,
      closedDate: story.closedDate ?? null,
      closedReason: story.closedReason ?? null,
      keywords: story.keywords ?? null,
      linkStories: [...(story.linkStories ?? [])],
      linkRequirements: [...(story.linkRequirements ?? [])],
      version: story.version ?? null,
      pri: story.pri ?? null,
      feedbackBy: story.feedbackBy ?? null,
    };
  }
  for (const story of seed.stories ?? []) {
    stories.set(story.id, seededStory(story));
    nextStoryId = Math.max(nextStoryId, story.id + 1);
  }
  for (const story of seed.requirements ?? []) {
    requirements.set(story.id, seededStory(story));
    nextStoryId = Math.max(nextStoryId, story.id + 1);
  }
  for (const action of seed.storyActions ?? []) {
    const rows = storyActions.get(action.storyId) ?? [];
    const { storyId, ...fields } = action;
    rows.push({
      ...fields,
      date: action.date ?? null,
      comment: action.comment ?? null,
    });
    storyActions.set(storyId, rows);
    nextActionId = Math.max(nextActionId, action.id + 1);
  }
  for (const task of seed.tasks ?? []) {
    tasks.set(task.id, {
      ...task,
      openedBy: task.openedBy ?? currentAccount(),
    });
    nextTaskId = Math.max(nextTaskId, task.id + 1);
  }
  for (const bug of seed.bugs ?? [])
    bugs.set(bug.id, {
      id: bug.id,
      product: bug.product,
      title: bug.title,
      status: bug.status ?? "active",
      severity: bug.severity ?? 3,
      story: bug.story ?? null,
      deleted: bug.deleted ?? false,
    });

  function currentAccount(): string {
    return seed.currentUser?.account ?? users[0]?.account ?? "memory-user";
  }

  function requireStory(storyId: number): MemoryStory {
    const story = stories.get(storyId);
    if (!story || story.deleted)
      throw new BztError("NOT_FOUND", "内存底座未找到该需求。", { storyId });
    return story;
  }

  function checkRead(source: string): void {
    const fault = readFaults[source];
    if (fault) memoryFault(source, fault);
  }

  function consumeWriteFault(action: string): MemoryWriteFault | undefined {
    const cursor = writeFaultCursor.get(action) ?? 0;
    const faults = writeFaults.get(action);
    const fault = faults?.[cursor];
    if (fault) writeFaultCursor.set(action, cursor + 1);
    return fault;
  }

  function storyDtoOf(story: MemoryStory): Story {
    return storyDto.parse(storyPlain(story));
  }

  function storyDetailDtoOf(story: MemoryStory): StoryDetail {
    return storyDetailDto.parse({
      ...storyPlain(story),
      spec: story.spec ?? undefined,
      verify: story.verify ?? undefined,
      executions: storyExecutions(story),
      tasks: [],
      bugs: [],
      actions: storyActions.get(story.id) ?? [],
      requirements: [],
    });
  }

  function storyV2(story: MemoryStory) {
    return storyDetailV2Dto.parse({
      story: {
        ...storyPlain(story),
        executions: storyExecutions(story),
        tasks: [],
        reviewer: story.reviewers,
        linkStories: story.linkStories.join(","),
        linkRequirements: story.linkRequirements.join(","),
        spec: story.spec ?? undefined,
        verify: story.verify ?? undefined,
      },
      actions: storyActions.get(story.id) ?? [],
      bugs: [],
      relations: [
        ...story.linkStories.map((id) => ({ id, type: "story" })),
        ...story.linkRequirements.map((id) => ({ id, type: "requirement" })),
      ],
    });
  }

  function requirementDetail(story: MemoryStory) {
    return requirementDetailDto.parse({
      story: {
        ...storyPlain(story),
        type: "requirement",
        linkStories: story.linkStories.join(","),
        linkRequirements: story.linkRequirements.join(","),
        spec: story.spec,
        verify: story.verify,
      },
      actions: [],
      bugs: [],
      relations: story.linkStories.map((id) => ({ id, type: "story" })),
    });
  }

  function storyExecutions(story: MemoryStory) {
    return story.executions.map((id) => ({
      id,
      name: executions.get(id)?.name ?? `execution-${id}`,
    }));
  }

  function storyPlain(story: MemoryStory) {
    return {
      id: story.id,
      type: "story" as const,
      product: story.product,
      title: story.title,
      status: story.status,
      module: story.module,
      plan: story.plan.length ? story.plan.join(",") : undefined,
      category: story.category ?? undefined,
      assignedTo: story.assignedTo ?? undefined,
      openedBy: story.openedBy ?? undefined,
      openedDate: story.openedDate ?? undefined,
      closedDate: story.closedDate ?? undefined,
      closedReason: story.closedReason ?? undefined,
      lastEditedDate: story.lastEditedDate ?? undefined,
      keywords: story.keywords,
      pri: story.pri,
      version: story.version,
      estimate: story.estimate ?? undefined,
      changedBy: story.changedBy ?? undefined,
      feedbackBy: story.feedbackBy,
      deleted: story.deleted,
      linkStories: story.linkStories.length
        ? story.linkStories.join(",")
        : undefined,
    };
  }

  function taskPlain(task: MemoryTask) {
    return {
      ...task,
      story: task.story ?? null,
      parent: task.parent ?? null,
      isParent: task.isParent ?? false,
      type: task.type ?? "devel",
      mode: task.mode === undefined ? "single" : task.mode,
      deadline: task.deadline ?? "",
      estStarted: task.estStarted ?? "",
      estimate: task.estimate === undefined ? 0 : task.estimate,
      consumed: task.consumed === undefined ? 0 : task.consumed,
      left: task.left === undefined ? 0 : task.left,
    };
  }

  function requireTask(id: number) {
    const task = tasks.get(id);
    if (!task || task.deleted)
      throw new BztError("NOT_FOUND", "内存底座未找到该任务。", { taskId: id });
    return task;
  }

  function readEfforts(id: number): TaskEffort[] {
    requireTask(id);
    checkRead(`task:${id}:effort`);
    return (taskEfforts.get(id) ?? []).map((entry) => ({ ...entry }));
  }

  function taskWorkState(id: number): TaskWorkState {
    checkRead(`execution:${id}`);
    const execution = executions.get(id);
    if (!execution) throw new BztError("NOT_FOUND", "内存底座未找到该执行。");
    return {
      execution: execution.id,
      project: execution.project,
      executionStatus: execution.status,
      executionType: execution.type,
      projectStatus: "doing",
      programStatuses: [],
    };
  }

  function detailOfTask(task: MemoryTask) {
    return taskDetailDto.parse({
      ...taskPlain(task),
      team: [],
      actions: taskActions.get(task.id) ?? [],
      children: [...tasks.values()]
        .filter((row) => !row.deleted && row.parent === task.id)
        .map(taskPlain),
    });
  }

  function requireRequirement(id: number): MemoryStory {
    const row = requirements.get(id);
    if (!row || row.deleted)
      throw new BztError("NOT_FOUND", "内存底座未找到该用户需求。");
    return row;
  }

  function snapshot(story: MemoryStory, type: "story" | "requirement") {
    return {
      id: story.id,
      type,
      product: story.product,
      status: story.status,
      maintainer: null,
      assignedTo: story.assignedTo,
      plan: [...story.plan],
      executions: [...story.executions],
      lastEditedDate: story.lastEditedDate
        ? parseZentaoDateTime(story.lastEditedDate, timezone)
        : null,
      spec: story.spec,
      title: story.title,
      keywords: story.keywords ?? undefined,
      revision: storyRevision(storyDetailDtoOf(story)),
    };
  }

  function readTask(id: number, product: number) {
    const task = requireTask(id);
    const project = executions.get(task.execution)?.project;
    const owns =
      task.story != null
        ? requireStory(task.story).product === product
        : products.get(product)?.projects.includes(project ?? 0);
    if ((task.product != null && task.product !== product) || !owns)
      throw new BztError("NOT_FOUND", "未确认目标任务属于该产品。");
    return detailOfTask(task);
  }

  function readUnlinkPair(step: OperationStep, id: number | undefined) {
    const peer = z.int().positive().safeParse(step.fields.linkedStoryId?.value);
    const isRequirement = step.action === "requirement.unlinkStory";
    if (
      id === undefined ||
      !peer.success ||
      id === peer.data ||
      step.type !== (isRequirement ? "requirement" : "story")
    )
      throw new BztError("INVALID_INPUT", "解除需求关联的对象不匹配。");
    checkRead(`${step.type}:${id}`);
    checkRead(`story:${peer.data}`);
    const source = isRequirement ? requireRequirement(id) : requireStory(id);
    const target = requireStory(peer.data);
    if (source.product !== step.product || target.product !== step.product)
      throw new BztError("NOT_FOUND", "关联目标不在本产品范围内。");
    return {
      source,
      target,
      sourceDetail: isRequirement ? requirementDetail(source) : storyV2(source),
      targetDetail: storyV2(target),
    };
  }

  const gateway: OperationGateway = {
    async readTarget({ id, product, type }) {
      if (type === "task")
        return taskLifecycleSnapshot(readTask(id, product), product);
      const story =
        type === "requirement" ? requireRequirement(id) : requireStory(id);
      if (
        story.product !== product ||
        (type !== "story" && type !== "requirement")
      )
        throw new BztError("NOT_FOUND", "未找到目标产品内的需求。");
      return snapshot(story, type);
    },
    async write(request) {
      const { step, id } = request;
      const { action, fields } = step;
      if (action === "task.create.subtask") {
        const parent = readTask(
          positiveId.parse(fields.parent?.value),
          step.product,
        );
        try {
          assertTaskSubtaskExecution(parent, taskWorkState(parent.execution));
        } catch {
          throw new BztError(
            "PERMISSION_DENIED",
            "无法确认当前执行和父任务仍可安全拆分。",
          );
        }
      }
      if (step.type === "task" && id !== undefined && action === "task.edit") {
        try {
          const estimate = fields.estimate?.value;
          assertTaskEditFacts(
            readTask(id, step.product),
            typeof estimate === "number" ? estimate : undefined,
          );
        } catch {
          throw new BztError(
            "PERMISSION_DENIED",
            "禅道普通编辑可能改动实际事实，已停止派发。",
          );
        }
      }
      if (
        step.type === "task" &&
        id !== undefined &&
        (fields.priorTaskRevision !== undefined || action === "task.close")
      ) {
        const task = readTask(id, step.product);
        assertTaskWriteBasis(task, step);
        if (action === "task.close") assertTaskCloseReadbackBasis(task, step);
        if (needsRunningTaskScope(action)) {
          try {
            assertTaskWorkStarted(task, taskWorkState(task.execution));
          } catch {
            throw new BztError(
              "PERMISSION_DENIED",
              "无法确认任务上级均已开始，已停止派发。",
            );
          }
        }
        if (action === "task.recordEffort")
          assertTaskEffortWriteBasis(
            await provider.getTaskEfforts(id).catch(() => {
              throw new BztError(
                "PERMISSION_DENIED",
                "无法核验当前工时明细，已停止登记。",
              );
            }),
            step,
          );
      }
      const target =
        step.type === "story" && id !== undefined
          ? requireStory(id)
          : undefined;
      if (target && target.product !== step.product)
        throw new BztError("NOT_FOUND", "未找到目标产品内的需求。");
      if (action === "story.assign" && target?.status === "closed")
        throw new BztError("RULE_VIOLATION", "已关闭的需求不能重新指派。", {
          phase: "pre_send",
        });
      if (action === "story.edit" && target) {
        const story = target;
        if (fields.title !== undefined && fields.title.value !== story.title)
          throw new BztError(
            "CAPABILITY_UNVERIFIED",
            "已验证的编辑配方只允许修改关键词或计划。",
          );
        if (fields.plan !== undefined) {
          const plan = plans.get(positiveId.parse(fields.plan.value));
          if (
            !plan ||
            plan.product !== step.product ||
            plan.deleted ||
            plan.status === "closed" ||
            (step.fromStep !== undefined &&
              (plan.parent === null || plan.parent === -1))
          )
            throw new BztError(
              "RULE_VIOLATION",
              "L3 计划不在目标产品内、已删除或已关闭，未执行挂接。",
            );
          if (step.fromStep !== undefined) {
            if (story.status !== "draft")
              throw new BztError(
                "PERMISSION_DENIED",
                "仅能给本次创建的草稿自动挂接 L3 计划。",
              );
            if (story.plan.includes(plan.id)) return { id: story.id };
            if (story.plan.some((value) => !request.priorPlan?.includes(value)))
              throw new BztError(
                "RULE_VIOLATION",
                "需求已挂接其他计划，未覆盖现有归属。",
                { phase: "pre_send" },
              );
          }
        }
      }
      if (action === "story.submitReview" || action === "story.review") {
        const evidence = { phase: "pre_send" };
        if (!request.lifecycle || !target || id === undefined)
          throw new BztError(
            "PERMISSION_DENIED",
            "审核须使用人工生命周期操作。",
            evidence,
          );
        assertStoryReviewReadbackBasis(storyV2(target).story, step, action);
        const intended = {
          id,
          product: step.product,
          module: positiveId.parse(fields.priorModule?.value),
          version: positiveId.parse(fields.priorVersion?.value),
        };
        if (action === "story.submitReview") {
          const form = await provider.getStorySubmissionForm(id);
          assertNativeStoryWorkflowTarget(form, intended);
          const reviewer = accountText.parse(fields.reviewer?.value);
          if (
            form.status !== "draft" ||
            form.assignedTo !== fields.priorAssignedTo?.value ||
            !form.reviewByDefault ||
            !form.availableReviewers.includes(reviewer) ||
            !users.some((user) => user.account === reviewer && !user.deleted)
          )
            throw new BztError(
              "PLAN_STALE",
              "草稿或审核人资格已变化。",
              evidence,
            );
        } else {
          const form = await provider.getStoryReviewForm(id);
          assertNativeStoryWorkflowTarget(form, intended);
          const current = assertStoryReviewForm(form, currentAccount());
          const result = fields.result?.value;
          if (
            (result !== "pass" && result !== "clarify") ||
            !form.results.includes(result) ||
            fields.priorChanged?.value !== Boolean(form.changedBy) ||
            fields.expectedStatus?.value !==
              storyReviewStatus(form.status, result, Boolean(form.changedBy)) ||
            current.assignedTo !== fields.assignedTo?.value ||
            current.pri !== fields.pri?.value ||
            current.estimate !== fields.estimate?.value
          )
            throw new BztError(
              "PLAN_STALE",
              "审核结论或原生表单字段已变化。",
              evidence,
            );
        }
      }
      const unlink =
        action === "story.unlinkStory" || action === "requirement.unlinkStory"
          ? readUnlinkPair(step, request.lifecycle ? id : undefined)
          : undefined;
      if (unlink)
        assertStoryUnlinkUnchanged(
          unlink.sourceDetail,
          unlink.targetDetail,
          step,
        );
      const apply = () => {
        if (!unlink) return applyWrite(request);
        const { source, target } = unlink;
        const reverse =
          step.type === "requirement" ? "linkRequirements" : "linkStories";
        source.linkStories = source.linkStories.filter(
          (id) => id !== target.id,
        );
        target[reverse] = target[reverse].filter((id) => id !== source.id);
        return { id: source.id };
      };
      const fault = consumeWriteFault(action);
      if (fault && fault.kind !== "ok") {
        if (fault.kind === "reject")
          throw new BztError(fault.code, "内存底座注入写入拒绝。", {
            phase: "pre_send",
          });
        if (fault.kind === "unknown") return {};
        if (fault.kind === "readbackMismatch") {
          const existing = request.id;
          if (existing !== undefined) return { id: existing };
          upstreamWrites.count += 1;
          return {
            id:
              request.step.type === "task"
                ? nextTaskId++
                : createStory(request),
          };
        }
        // externalEdit：写入成功但目标被并发外部修改（触发 PLAN_STALE 场景）。
        upstreamWrites.count += 1;
        const created = apply();
        mutateExternally(request);
        return created;
      }
      upstreamWrites.count += 1;
      return apply();
    },
    async readback(request) {
      const zentaoId = request.zentaoId;
      if (zentaoId === undefined) return { verified: false };
      const { step } = request;
      if (step.type === "task") {
        const task = readTask(zentaoId, step.product);
        const verified = taskCandidateMatches(
          task,
          request,
          currentAccount(),
          step.action === "task.recordEffort"
            ? readEfforts(zentaoId)
            : undefined,
        );
        if (!verified) return { verified };
        return {
          verified,
          snapshot: taskLifecycleSnapshot(task, step.product),
          ...(step.action === "task.create.subtask" && task.parent !== null
            ? {
                relatedSnapshot: taskLifecycleSnapshot(
                  readTask(task.parent, step.product),
                  step.product,
                ),
              }
            : {}),
        };
      }
      if (
        step.action === "story.unlinkStory" ||
        step.action === "requirement.unlinkStory"
      ) {
        if (!request.lifecycle) return { verified: false };
        const { source, target, sourceDetail, targetDetail } = readUnlinkPair(
          step,
          zentaoId,
        );
        const evidence = storyUnlinkEvidence(sourceDetail, targetDetail);
        return evidence !== undefined &&
          evidence.before === step.fields.expectedRelations?.value
          ? {
              verified: true,
              snapshot: snapshot(source, sourceDetail.story.type),
              relatedSnapshot: snapshot(target, "story"),
            }
          : { verified: false };
      }
      if (step.type === "requirement") {
        const requirement = requireRequirement(zentaoId);
        const linked = z
          .tuple([positiveId])
          .parse(step.fields.stories?.value)[0];
        const story = requireStory(linked);
        const verified =
          step.action === "requirement.linkStory" &&
          requirement.product === step.product &&
          story.product === step.product &&
          requirement.linkStories.includes(linked) &&
          story.linkRequirements.includes(zentaoId);
        return verified
          ? { verified, snapshot: snapshot(requirement, "requirement") }
          : { verified };
      }
      const story = stories.get(zentaoId);
      if (!story || story.product !== step.product) return { verified: false };
      let verified: boolean;
      switch (step.action) {
        case "story.assign":
          verified = story.assignedTo === step.fields.assignedTo?.value;
          break;
        case "story.activate":
          verified = story.status === "active";
          break;
        case "story.close":
          verified =
            story.status === "closed" &&
            story.closedReason === step.fields.closedReason?.value;
          break;
        case "story.edit":
          verified =
            (step.fields.keywords === undefined ||
              (story.keywords ?? "") === step.fields.keywords.value) &&
            (step.fields.plan === undefined ||
              story.plan.includes(positiveId.parse(step.fields.plan.value)));
          break;
        case "story.linkExecution":
          verified = story.executions.includes(
            positiveId.parse(step.fields.execution?.value),
          );
          break;
        case "story.comment": {
          const actions = storyDetailDtoOf(story).actions ?? [];
          verified =
            step.fields.priorActionId === undefined
              ? actions.some(
                  ({ id, comment, actor }) =>
                    actor === currentAccount() &&
                    id === request.actionId &&
                    comment === step.fields.comment?.value,
                )
              : matchingNewAction(
                  actions,
                  request,
                  currentAccount(),
                  "commented",
                );
          break;
        }
        case "story.change": {
          const detail = storyDetailDtoOf(story);
          verified =
            storyCandidateMatches(detail, step) &&
            matchingNewAction(
              detail.actions ?? [],
              request,
              currentAccount(),
              "changed",
            );
          break;
        }
        case "story.submitReview":
          checkRead(`story:${story.id}`);
          verified =
            request.lifecycle === true &&
            matchesStoryReviewSubmission(
              storyV2(story),
              request,
              currentAccount(),
            );
          break;
        case "story.review":
          verified =
            request.lifecycle === true &&
            matchesStoryReviewConclusion(
              storyV2(story),
              request,
              currentAccount(),
            );
          break;
        case "story.linkStory": {
          const linked = z
            .tuple([positiveId])
            .safeParse(step.fields.stories?.value).data?.[0];
          verified =
            linked !== undefined &&
            story.linkStories.includes(linked) &&
            requireStory(linked).linkStories.includes(story.id);
          break;
        }
        case "story.create":
        case "story.create.design":
        case "story.create.feedbackBy":
          verified = story.title === step.fields.title?.value;
          break;
        default:
          verified = storyCandidateMatches(storyDetailDtoOf(story), step);
      }
      return verified
        ? { verified, snapshot: snapshot(story, "story") }
        : { verified };
    },
    async reverseLookup(query) {
      if (query.type === "task") {
        return {
          complete: true,
          matches: [...tasks.values()].flatMap((task) => {
            const createdAt = zentaoMs(task.openedDate ?? null);
            return !task.deleted &&
              task.product === query.product &&
              task.execution === query.execution &&
              (query.parent === undefined || task.parent === query.parent) &&
              task.name === query.title &&
              task.openedBy === query.createdBy &&
              createdAt >= query.since &&
              createdAt <= query.until
              ? [
                  {
                    id: task.id,
                    product: query.product,
                    title: task.name,
                    createdBy: query.createdBy,
                    createdAt,
                  },
                ]
              : [];
          }),
        };
      }
      const rows = [...stories.values()].filter(
        (story) =>
          !story.deleted &&
          story.product === query.product &&
          story.title === query.title &&
          story.openedBy === query.createdBy &&
          story.openedDate !== null &&
          (parseZentaoDateTime(story.openedDate, timezone) ?? 0) >=
            query.since &&
          (parseZentaoDateTime(story.openedDate, timezone) ?? 0) <= query.until,
      );
      return {
        complete: true,
        matches: rows.map((story) => ({
          id: story.id,
          product: story.product,
          title: story.title,
          createdBy: story.openedBy ?? "",
          createdAt: zentaoMs(story.openedDate),
        })),
      };
    },
  };

  const provider: MemoryBusinessProvider = {
    providerId: "memory",
    baseUrl,
    instanceHash,
    async getCurrentUser() {
      checkRead("me");
      const me = seed.currentUser ?? users[0];
      if (!me) throw new BztError("AUTH_FAILED", "内存底座未配置当前用户。");
      return currentUserDto.parse({
        profile: {
          id: me.id,
          account: me.account,
          realname: me.realname,
          dept: me.dept ?? 0,
          role: me.role ?? null,
        },
      });
    },
    async listUsers() {
      checkRead("users");
      return page(
        users.map((user) =>
          userDto.parse({
            id: user.id,
            account: user.account,
            realname: user.realname,
            dept: user.dept ?? 0,
            role: user.role ?? null,
            pinyin: user.pinyin ?? undefined,
            deleted: user.deleted ?? false,
          }),
        ),
      );
    },
    async listProducts() {
      checkRead("products");
      return page(
        [...products.values()].map((product) =>
          productDto.parse({
            id: product.id,
            name: product.name,
            status: "normal",
            deleted: product.deleted,
          }),
        ),
      );
    },
    async listProductModules(productId) {
      checkRead(`modules:${productId}`);
      const product = products.get(productId);
      if (!product)
        throw new BztError("NOT_FOUND", "内存底座未找到该产品。", {
          productId,
        });
      const menu = productModuleMenuSchema.parse({
        id: productId,
        moduleOptionMenu: product.modules,
      });
      return menu.items;
    },
    async listProductPlans(productId) {
      checkRead(`plans:${productId}`);
      return page(
        [...plans.values()]
          .filter((plan) => plan.product === productId)
          .map((plan) =>
            productPlanDto.parse({
              id: plan.id,
              product: plan.product,
              parent: plan.parent,
              title: plan.title,
              status: plan.status,
              begin: plan.begin ?? "",
              end: plan.end ?? "",
              deleted: plan.deleted,
              children: [],
            }),
          ),
      );
    },
    async listExecutions() {
      checkRead("executions");
      return page(
        [...executions.values()].map((execution) =>
          executionDto.parse({
            id: execution.id,
            project: execution.project,
            name: execution.name,
            type: execution.type,
            status: execution.status,
            begin: execution.begin,
            end: execution.end,
          }),
        ),
      );
    },
    async listExecutionTasks(executionId) {
      checkRead(`tasks:${executionId}`);
      return page(
        [...tasks.values()]
          .filter((task) => task.execution === executionId)
          .map((task) => taskDto.parse(taskPlain(task))),
      );
    },
    async getTaskDetail(taskId) {
      checkRead(`task:${taskId}`);
      return detailOfTask(requireTask(taskId));
    },
    async getTaskEfforts(taskId) {
      return readEfforts(taskId);
    },
    async getTaskWorkState(executionId) {
      return taskWorkState(executionId);
    },
    async getExecutionTeam(id) {
      checkRead(`execution:${id}`);
      const execution = executions.get(id);
      if (!execution) throw new BztError("NOT_FOUND", "内存底座未找到该执行。");
      return [...execution.teamMembers];
    },
    async getProjectProducts(id) {
      checkRead(`project:${id}`);
      return [...products.values()]
        .filter((product) => !product.deleted && product.projects.includes(id))
        .map(({ id }) => id);
    },
    async listProductBugs(productId) {
      checkRead(`bugs:${productId}`);
      return page(
        [...bugs.values()]
          .filter((bug) => bug.product === productId && !bug.deleted)
          .map((bug) =>
            bugDto.parse({
              id: bug.id,
              product: bug.product,
              title: bug.title,
              status: bug.status,
              severity: bug.severity,
              story: bug.story ?? undefined,
              deleted: bug.deleted,
            }),
          ),
      );
    },
    async getStoryDetail(storyId) {
      checkRead(`story:${storyId}`);
      return storyDetailDtoOf(requireStory(storyId));
    },
    async listProductStories(productId) {
      checkRead(`stories:${productId}`);
      return page(
        [...stories.values()]
          .filter((story) => story.product === productId)
          .map(storyDtoOf),
      );
    },
    async getStoryDetailV2(storyId) {
      checkRead(`story:${storyId}`);
      return storyV2(requireStory(storyId));
    },
    async getStorySubmissionForm(id) {
      checkRead(`story:${id}`);
      const story = requireStory(id);
      const { actions } = storyV2(story);
      return {
        id,
        product: story.product,
        module: positiveId.parse(story.module),
        version: positiveId.parse(story.version),
        type: "story",
        status: story.status,
        hasTwins: false,
        deleted: story.deleted,
        assignedTo: story.assignedTo,
        currentReviewers: [...story.reviewers],
        availableReviewers: [...story.reviewerCandidates],
        reviewByDefault: story.reviewByDefault,
        actions,
      };
    },
    async getStoryReviewForm(id) {
      checkRead(`story:${id}`);
      const story = requireStory(id);
      const results: SupportedStoryReview[] = [...storyReviewResults];
      return {
        id,
        product: story.product,
        module: positiveId.parse(story.module),
        version: positiveId.parse(story.version),
        type: "story",
        status: story.status,
        hasTwins: false,
        deleted: story.deleted,
        hasParent: false,
        changedBy: story.changedBy,
        pri: story.pri ?? 0,
        estimate: story.estimate,
        assignedTo: story.assignedTo,
        results,
        dateRequired: story.reviewDateRequired,
        singlePendingReviewer:
          story.reviewers.length === 1 ? (story.reviewers[0] ?? null) : null,
        retained:
          story.assignedTo && story.pri && story.estimate !== null
            ? {
                assignedTo: story.assignedTo,
                estimate: story.estimate,
                pri: story.pri,
              }
            : null,
      };
    },
    async listProductRequirements(productId) {
      checkRead(`requirements:${productId}`);
      return page(
        [...requirements.values()]
          .filter((story) => story.product === productId)
          .map((story) =>
            storyDto.parse({ ...storyPlain(story), type: "requirement" }),
          ),
      );
    },
    async getRequirementDetail(requirementId) {
      checkRead(`requirement:${requirementId}`);
      return requirementDetail(requireRequirement(requirementId));
    },
    createOperationGateway(options) {
      return {
        ...gateway,
        async write(request) {
          provider.checkCapability(request.step.action, options);
          if (
            request.step.action === "task.recordEffort" &&
            options.channel !== "cli"
          )
            throw new BztError(
              "CAPABILITY_CLI_ONLY",
              "实际工时仅限人工 CLI 登记。",
            );
          if (request.step.action === "story.close")
            provider.checkCapability(
              storyCloseCapability(request.step.fields.closedReason?.value),
              options,
            );
          return gateway.write(request);
        },
      };
    },
    async resolveInstanceVersion() {
      return "22.6";
    },
    checkCapability(id, options) {
      const state =
        id === "story.create.plan"
          ? "unverified"
          : id === "task.finish" || id === "bug.create"
            ? "disabled"
            : id === "story.delete"
              ? "cli-only"
              : (capabilityOverrides.get(id) ??
                (testCandidates.has(id) ? "unverified" : "verified"));
      if (state === "unverified")
        throw new BztError(
          "CAPABILITY_UNVERIFIED",
          "内存底座将该能力标记为未验证。",
          { capability: id },
        );
      if (state === "disabled")
        throw new BztError(
          "CAPABILITY_DISABLED",
          "内存底座将该能力标记为已禁用。",
          { capability: id },
        );
      if (state === "cli-only" && options.channel !== "cli")
        throw new BztError(
          "CAPABILITY_CLI_ONLY",
          "内存底座将该能力标记为仅限 CLI。",
          { capability: id },
        );
    },
    formatObjectUrl(type, id) {
      return new URL(`${type}-view-${id}.html`, baseUrl).href;
    },
    /** 测试辅助：断言拒绝路径零上游写入。 */
    upstreamWriteCount(): number {
      return upstreamWrites.count;
    },
    /** 测试辅助：直接读取内部故事状态。 */
    inspectStory(storyId: number): MemoryStory | undefined {
      return stories.get(storyId);
    },
    /** 测试辅助：模拟外部并发修改以触发 PLAN_STALE。 */
    mutateStory(
      storyId: number,
      patch: { readonly assignedTo?: string | null; readonly status?: string },
    ): void {
      const story = stories.get(storyId);
      if (!story) return;
      if (patch.assignedTo !== undefined) story.assignedTo = patch.assignedTo;
      if (patch.status !== undefined) story.status = patch.status;
    },
  };
  return provider;

  function createStory(
    request: Parameters<OperationGateway["write"]>[0],
  ): number {
    const fields = request.step.fields;
    const title = accountText.parse(fields.title?.value ?? "");
    const storyId = nextStoryId++;
    stories.set(
      storyId,
      seededStory({
        id: storyId,
        product: request.step.product,
        title,
        assignedTo:
          typeof fields.assignedTo?.value === "string"
            ? fields.assignedTo.value
            : null,
        spec: typeof fields.spec?.value === "string" ? fields.spec.value : null,
        openedDate: stamp,
      }),
    );
    return storyId;
  }

  function mutateExternally(
    request: Parameters<OperationGateway["write"]>[0],
  ): void {
    const id = request.id;
    if (id === undefined) return;
    const story = stories.get(id);
    if (!story) return;
    stories.set(id, {
      ...story,
      status: story.status === "closed" ? story.status : "externally-edited",
      lastEditedDate: "2026-11-24 09:00:00",
    });
  }

  function applyWrite(request: Parameters<OperationGateway["write"]>[0]): {
    id?: number;
    actionId?: number;
  } {
    const { step, id } = request;
    const fields = Object.fromEntries(
      Object.entries(step.fields).map(([key, field]) => [key, field.value]),
    );
    if (step.type === "task") return writeTask(request);
    if (step.action === "requirement.linkStory" && id !== undefined) {
      const requirement = requireRequirement(id);
      const [storyId] = z.tuple([positiveId]).parse(fields.stories);
      const story = requireStory(storyId);
      if (
        requirement.product !== step.product ||
        story.product !== step.product
      )
        throw new BztError("NOT_FOUND", "关联目标不在本产品范围内。");
      requirement.linkStories = [
        ...new Set([...requirement.linkStories, storyId]),
      ];
      story.linkRequirements = [...new Set([...story.linkRequirements, id])];
      return { id };
    }
    if (createsObject(step.action) && id === undefined) {
      const storyId = nextStoryId++;
      stories.set(storyId, {
        id: storyId,
        product: step.product,
        module: typeof fields.module === "number" ? fields.module : null,
        title: accountText.parse(fields.title ?? ""),
        status: typeof fields.status === "string" ? fields.status : "draft",
        category:
          fields.category === "design"
            ? "design"
            : fields.category === "feature"
              ? "feature"
              : "other",
        assignedTo:
          typeof fields.assignedTo === "string" ? fields.assignedTo : null,
        openedBy: currentAccount(),
        spec: typeof fields.spec === "string" ? fields.spec : null,
        verify: null,
        plan: [],
        executions: [],
        deleted: false,
        openedDate: "2026-11-24 08:00:00",
        lastEditedDate: null,
        closedDate: null,
        closedReason: null,
        keywords: typeof fields.keywords === "string" ? fields.keywords : null,
        linkStories: [],
        linkRequirements: [],
        pri: typeof fields.pri === "number" ? fields.pri : null,
        version: 1,
        estimate: typeof fields.estimate === "number" ? fields.estimate : null,
        changedBy: null,
        reviewers: [],
        reviewerCandidates: [],
        reviewByDefault: true,
        reviewDateRequired: false,
        feedbackBy:
          typeof fields.feedbackBy === "string" ? fields.feedbackBy : null,
      });
      return { id: storyId };
    }
    if (id === undefined) return {};
    const story = requireStory(id);
    if (story.product !== step.product)
      throw new BztError("NOT_FOUND", "未找到目标产品内的需求。");
    const next: MemoryStory = { ...story };
    if (step.action === "story.assign") {
      next.assignedTo = accountText.parse(fields.assignedTo ?? "");
    } else if (step.action === "story.activate") {
      next.status = "active";
    } else if (step.action === "story.edit") {
      if (typeof fields.keywords === "string") next.keywords = fields.keywords;
      if (typeof fields.plan === "number") next.plan = [fields.plan];
    } else if (step.action === "story.edit.fields") {
      if (typeof fields.title === "string") next.title = fields.title;
      if (typeof fields.pri === "number") next.pri = fields.pri;
      if (typeof fields.module === "number") next.module = fields.module;
      if (fields.category === "design" || fields.category === "feature")
        next.category = fields.category;
    } else if (step.action === "story.change") {
      next.status = "changing";
      next.version = (next.version ?? 0) + 1;
      next.changedBy = currentAccount();
      if (typeof fields.title === "string") next.title = fields.title;
      if (typeof fields.spec === "string") next.spec = fields.spec;
      if (typeof fields.verify === "string") next.verify = fields.verify;
      stories.set(id, next);
      return {
        id,
        actionId: addAction(
          storyActions,
          id,
          "changed",
          fields.comment ?? null,
          {
            history: [{ field: "status", old: story.status, new: next.status }],
          },
        ),
      };
    } else if (step.action === "story.submitReview") {
      next.status = storySubmitReviewStatus(story.status);
      next.reviewers = [accountText.parse(fields.reviewer)];
      stories.set(id, next);
      return {
        id,
        actionId: addAction(storyActions, id, "submitReview", null, {
          history: [{ field: "status", old: story.status, new: next.status }],
        }),
      };
    } else if (step.action === "story.review") {
      next.status = accountText.parse(fields.expectedStatus);
      stories.set(id, next);
      return {
        id,
        actionId: addAction(storyActions, id, "reviewed", fields.comment, {
          extra: accountText.parse(fields.result),
        }),
      };
    } else if (step.action === "story.reopen") {
      next.status = "active";
      next.closedDate = null;
    } else if (step.action === "story.close") {
      next.status = "closed";
      next.closedReason = accountText.parse(fields.closedReason);
    } else if (step.action === "story.comment") {
      return {
        actionId: addAction(storyActions, id, "commented", fields.comment),
      };
    } else if (step.action === "story.linkStory") {
      const storiesArg = fields.stories;
      const first = Array.isArray(storiesArg) ? storiesArg[0] : undefined;
      const target = positiveId.parse(first);
      const peer = requireStory(target);
      next.linkStories = [...new Set([...story.linkStories, target])];
      peer.linkStories = [...new Set([...peer.linkStories, id])];
    } else if (step.action === "story.linkExecution") {
      const execution = positiveId.parse(fields.execution);
      if (!next.executions.includes(execution))
        next.executions = [...next.executions, execution];
    }
    stories.set(id, next);
    return { id };
  }

  function addAction(
    table: Map<number, MemoryAction[]>,
    id: number,
    action: string,
    text: unknown,
    evidence?: Pick<MemoryAction, "extra" | "history">,
  ) {
    const actionId = nextActionId++;
    const rows = table.get(id) ?? [];
    rows.push({
      id: actionId,
      actor: currentAccount(),
      action,
      date: stamp,
      comment:
        text === null && evidence?.history ? null : accountText.parse(text),
      ...evidence,
    });
    table.set(id, rows);
    return actionId;
  }

  function writeTask({ step, id }: Parameters<OperationGateway["write"]>[0]): {
    id?: number;
    actionId?: number;
  } {
    const fields = Object.fromEntries(
      Object.entries(step.fields).map(([key, field]) => [key, field.value]),
    );
    if (
      step.action === "task.create.subtask" ||
      step.action === "task.create"
    ) {
      const parent =
        fields.parent === undefined
          ? undefined
          : requireTask(positiveId.parse(fields.parent));
      const childId = nextTaskId++;
      tasks.set(childId, {
        id: childId,
        product: step.product,
        execution: positiveId.parse(fields.execution),
        story: positiveId.parse(fields.story),
        module: positiveId.parse(fields.module),
        name: accountText.parse(fields.name),
        assignedTo: accountText.parse(fields.assignedTo),
        type: accountText.parse(fields.type),
        estStarted: accountText.parse(fields.estStarted),
        deadline: accountText.parse(fields.deadline),
        desc: accountText.parse(fields.desc),
        openedBy: currentAccount(),
        openedDate: stamp,
        status: "wait",
        parent: parent?.id ?? null,
        estimate: typeof fields.estimate === "number" ? fields.estimate : 0,
        left: typeof fields.estimate === "number" ? fields.estimate : 0,
        pri: positiveId.parse(fields.pri),
      });
      if (parent) parent.isParent = true;
      return { id: childId };
    }
    if (id === undefined) return {};
    readTask(id, step.product);
    const task = requireTask(id);
    switch (step.action) {
      case "task.edit":
        for (const key of ["name", "estStarted", "deadline"] as const)
          if (typeof fields[key] === "string") task[key] = fields[key];
        for (const key of ["estimate", "pri", "module", "execution"] as const)
          if (typeof fields[key] === "number") task[key] = fields[key];
        if (task.estimate != null && task.estimate > 0)
          task.left = task.estimate;
        break;
      case "task.assign":
        task.assignedTo = accountText.parse(fields.assignedTo);
        break;
      case "task.close": {
        const { assignedTo, status } = task;
        if (status === "closed") break;
        if (status !== "done" && status !== "cancel") task.finishedBy = null;
        task.status = "closed";
        task.assignedTo = "closed";
        task.closedBy = currentAccount();
        task.closedDate = stamp;
        task.closedReason = status === "done" ? "done" : "cancel";
        const actionId = addAction(taskActions, id, "closed", "");
        const action = taskActions.get(id)?.find((row) => row.id === actionId);
        if (action && assignedTo)
          action.history = [
            { field: "status", old: status, new: "closed" },
            { field: "assignedTo", old: assignedTo, new: "closed" },
          ];
        break;
      }
      case "task.start":
      case "task.restart": {
        const { assignedTo, consumed, left, realStarted } =
          taskStartFields.parse({
            assignedTo: fields.assignedTo,
            consumed: fields.consumed,
            left: fields.left,
            realStarted: fields.realStarted,
          });
        Object.assign(task, {
          status: "doing",
          assignedTo,
          consumed,
          left,
          realStarted,
        });
        break;
      }
      case "task.pause":
        task.status = "pause";
        break;
      case "task.cancel":
        task.status = "cancel";
        task.assignedTo = task.openedBy ?? null;
        break;
      case "task.activate": {
        const fieldsToWrite = taskActivateFields.parse({
          assignedTo: fields.assignedTo,
          left: fields.left,
          status: fields.expectedStatus,
        });
        Object.assign(task, fieldsToWrite, { finishedDate: null });
        break;
      }
      case "task.comment":
        return {
          id,
          actionId: addAction(taskActions, id, "commented", fields.comment),
        };
      case "task.recordEffort": {
        const { date, consumed, left, work } = taskEffortFields.parse({
          date: fields.date,
          consumed: fields.consumed,
          left: fields.left,
          work: fields.work,
        });
        if (task.consumed == null)
          throw new BztError("PERMISSION_DENIED", "任务缺少可信的已耗工时。");
        const rows = taskEfforts.get(id) ?? [];
        rows.push({
          id: nextActionId++,
          account: currentAccount(),
          date,
          consumed,
          left,
          work,
        });
        taskEfforts.set(id, rows);
        task.consumed = Number((task.consumed + consumed).toFixed(2));
        task.left = left;
        break;
      }
      default:
        return {};
    }
    return { id };
  }
}

function createsObject(action: string): boolean {
  return (
    action === "story.create" ||
    action === "story.create.design" ||
    action === "story.create.feedbackBy"
  );
}
