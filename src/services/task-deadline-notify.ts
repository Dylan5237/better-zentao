import { z } from "zod";
import type { ZentaoReadClient } from "../api/client.ts";
import { listExecutions } from "../api/execution.ts";
import { listMyWork } from "../api/my.ts";
import {
  listExecutionTasks,
  getTaskDetail,
  type TaskReadBoundary,
} from "../api/task.ts";
import {
  createWorkCalendar,
  countWorkdaysBetween,
  formatLocalDate,
  isWorkday,
} from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv, TeamConfig } from "../core/config.ts";
import type { Action } from "../core/dto/action.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import type {
  TaskNotifyPolicy,
  TaskNotifyPolicyConfig,
} from "../core/dto/task-notification.ts";
import { BztError } from "../core/errors.ts";
import {
  notificationByteLimits,
  formatNotificationDateTime,
  truncateNotificationText,
  type TaskRiskGap,
} from "../core/notification-contract.ts";
import {
  escapeHtmlField,
  escapeMarkdownField,
  sanitizeNotificationInlineText,
} from "../core/notification-privacy.ts";
import type { TaskDeadlineNotifyConfig } from "../core/server-config.ts";
import {
  nativeDeadlineBlankReason,
  nativeDeadlinePrivateReason,
} from "../core/task-deadline.ts";
import {
  taskRiskBaselineKey,
  type TaskRiskControl,
} from "../core/store/task-notification-control.ts";
import {
  isTaskFinished,
  selectLeafTasks,
  taskTimeStatus,
} from "../domain/task.ts";
import {
  taskResponsibleAccounts,
  type TaskScopeMembership,
} from "../domain/manager-routing.ts";
import {
  resolveTaskPolicy,
  summarizeTaskPolicyForMembers,
} from "../domain/task-notify-policy.ts";
import type {
  NotificationDeliveryResult,
  NotificationHub,
  NotificationMessage,
  RevalidateDelivery,
} from "./notification-hub.ts";
import {
  createProjectProductMemo,
  resolveTaskDetailProduct,
} from "./task-product.ts";

export const taskRiskScenarios = [
  "task_due_soon",
  "task_due_today",
  "task_overdue",
] as const;
export const taskPolicyScenarios = [
  "task_daily_digest",
  "task_assigned",
] as const;
type Risk = (typeof taskRiskScenarios)[number];
const riskConfig = {
  maxPagesPerExecution: 20,
  maxConcurrency: 4,
  roundBudgetMs: 30_000,
};

export interface TaskDeadlineScope {
  readonly instanceId: string;
  readonly account: string;
  readonly client: ZentaoReadClient;
  readonly team: TeamConfig;
  readonly clock: Clock;
  readonly signal?: AbortSignal;
  readonly isAuthorized: () => boolean;
  readonly timezone: string;
  readonly settings?: Exclude<TaskDeadlineNotifyConfig, { mode: "off" }>;
  readonly env?: ConfigEnv;
  readonly riskControl?: TaskRiskControl;
  readonly notificationPolicy?: TaskNotifyPolicyConfig;
  readonly membership?: TaskScopeMembership;
  readonly inventory?: TaskScan;
  /** 个人预览用“指派给我”的任务清单代替逐执行扫描；接口不可用时自动回退。 */
  readonly inventorySource?: "assigned";
  /** 复用缓存的清单时逐条回读本人任务，任务转派、完成或删除后不再保留。 */
  readonly revalidateInventory?: boolean;
  readonly includeParentTasks?: boolean;
  readonly includesProduct?: (product: TaskDetail["product"]) => boolean;
  readonly deadlineLinkFor?: (task: TaskDetail) => string | undefined;
  readonly authorizeEmptyDigest?: (signal: AbortSignal) => Promise<boolean>;
  readonly filterRecipientTask?: (
    task: TaskDetail,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly authorizeRecipientTask?: (
    task: TaskDetail,
    signal: AbortSignal,
  ) => Promise<boolean>;
}

type Gap = TaskRiskGap & { reason: string };
export type TaskScan = {
  tasks: TaskDetail[];
  gaps: Gap[];
  completeness: "complete" | "partial";
  blockedExecutionIds?: readonly number[];
};
const lastRound = z.strictObject({ day: z.iso.date() });

export function nativeDeadlineActions(task: TaskDetail) {
  return task.actions.flatMap((action) =>
    action.deadlineHistory
      .filter(({ old, new: next }) => old !== next)
      .map((history) => ({ action, history })),
  );
}

export function nativeDeadlineReason(action: Action) {
  return action.comment?.trim()
    ? nativeDeadlinePrivateReason
    : nativeDeadlineBlankReason;
}

function readBoundary(
  scope: TaskDeadlineScope,
): TaskReadBoundary & { signal: AbortSignal; maxPages: number } {
  const budget = Math.min(
    scope.settings?.roundBudgetMs ?? riskConfig.roundBudgetMs,
    300_000,
  );
  const deadline = AbortSignal.timeout(budget);
  return {
    signal: scope.signal ? AbortSignal.any([scope.signal, deadline]) : deadline,
    roundDeadline: scope.clock() + budget,
    isAuthorized: scope.isAuthorized,
    maxPages:
      scope.settings?.maxPagesPerExecution ?? riskConfig.maxPagesPerExecution,
  };
}

export function isResponsibleForTask(
  task: TaskDetail,
  account: string,
  includeParentTasks = false,
): boolean {
  const parent = task.isParent || task.children.length > 0;
  if (
    task.deleted ||
    (parent && !includeParentTasks) ||
    task.status === "" ||
    isTaskFinished(task.status)
  )
    return false;
  return taskResponsibleAccounts(task, parent).includes(account);
}

const riskGapLabels: Record<TaskRiskGap["reasonCode"], string> = {
  execution_list_truncated: "执行列表已截断。",
  task_list_truncated: "任务列表已截断。",
  acl_denied: "无法确认读取权限或对象可见性。",
  schema_mismatch: "读取字段不完整。",
  read_unavailable: "读取失败或超过轮次时限。",
  ambiguous_scope: "多执行归属无法确认。",
  round_ended: "本次扫描轮次结束。",
  pre_delivery_acl_denied: "派发前无法确认任务读取权限。",
  task_policy_conflict: "个人汇总策略存在冲突。",
  execution_mismatch: "禅道返回的任务不属于请求的执行。",
  recipient_acl_denied: "接收人无权查看任务。",
  parent_task_unassigned: "父任务没有可核验的未完成负责人。",
};

function describeGap({ source, reasonCode }: TaskRiskGap): Gap {
  return { source, reasonCode, reason: riskGapLabels[reasonCode] };
}

function gapReasonCode(error: unknown): TaskRiskGap["reasonCode"] {
  if (error instanceof BztError) {
    if (error.details?.reasonCode === "execution_mismatch")
      return "execution_mismatch";
    if (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
      return "acl_denied";
    if (error.code === "ZENTAO_SCHEMA_MISMATCH") return "schema_mismatch";
  }
  return "read_unavailable";
}

function executionInactive(status: string): boolean {
  return (
    status === "done" ||
    status === "closed" ||
    status === "cancel" ||
    status === "suspended"
  );
}

/** 有界并发：一次只排少量详情读取，避免长队列占满读取池。 */
async function mapWithWorkers<T, R>(
  items: readonly T[],
  limit: number,
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const queue = items.slice();
  const outputs: R[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift())
      outputs.push(await read(item));
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, () => worker()),
  );
  return outputs;
}

async function readAssignedTask(
  scope: TaskDeadlineScope,
  task: { readonly id: number; readonly product?: Task["product"] },
  project: number,
  boundary: TaskReadBoundary & { signal: AbortSignal; maxPages: number },
  projectProducts: ReturnType<typeof createProjectProductMemo>,
  gaps: Gap[],
): Promise<TaskDetail | undefined> {
  if (boundary.signal.aborted || !scope.isAuthorized())
    throw new BztError("ZENTAO_TIMEOUT", "扫描轮次已结束。");
  const raw = await getTaskDetail(scope.client, task.id, boundary);
  const detail =
    raw.isParent || raw.children.length > 0 ? { ...raw, isParent: true } : raw;
  if (detail.id !== task.id)
    throw new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "任务详情与个人任务清单不一致。",
      {
        reasonCode: "execution_mismatch",
      },
    );
  const resolved = await resolveTaskDetailProduct(
    scope.client,
    { ...detail, project },
    boundary,
    task.product,
    projectProducts,
  );
  if (scope.includesProduct?.(resolved.product) === false) return undefined;
  const parent = resolved.isParent || resolved.children.length > 0;
  if (parent && taskResponsibleAccounts(resolved, true).length === 0) {
    gaps.push(
      describeGap({
        source: "任务 #" + task.id,
        reasonCode: "parent_task_unassigned",
      }),
    );
    return undefined;
  }
  return isResponsibleForTask(resolved, scope.account, scope.includeParentTasks)
    ? resolved
    : undefined;
}

/**
 * M2 首载优化：按账号读取禅道“我的任务 · 指派给我”，代替逐个执行拉任务列表。
 * 上游条件（禅道 22.6 `module/task/tao.php::fetchUserTasksByType`）：任务、执行、项目未删除；
 * 限定本人可见的执行；执行未暂停；指派给本人，或多人任务中本人未完成的部分；不含已关闭、已取消。
 * 本函数在其之上保留与全量扫描相同的过滤：执行状态、已完成、父任务、产品范围与责任人。
 * 接口无权限或不存在时返回 undefined，由调用方回退到逐执行扫描。
 */
export async function scanAssignedTasks(
  scope: TaskDeadlineScope,
  boundary = readBoundary(scope),
): Promise<TaskScan | undefined> {
  let executions: Awaited<ReturnType<typeof listExecutions>>;
  try {
    executions = await listExecutions(scope.client, boundary);
    if (executions.truncated)
      return {
        tasks: [],
        gaps: [
          describeGap({
            source: "执行",
            reasonCode: "execution_list_truncated",
          }),
        ],
        completeness: "partial",
      };
  } catch (error) {
    return {
      tasks: [],
      gaps: [describeGap({ source: "执行", reasonCode: gapReasonCode(error) })],
      completeness: "partial",
    };
  }
  let page: Awaited<ReturnType<typeof listMyWork>>;
  try {
    page = await listMyWork(scope.client, {
      mode: "task",
      browseType: "assignedTo",
    });
  } catch (error) {
    if (
      error instanceof BztError &&
      (error.code === "PERMISSION_DENIED" ||
        error.code === "NOT_FOUND" ||
        error.code === "ZENTAO_SCHEMA_MISMATCH")
    )
      return undefined;
    return {
      tasks: [],
      gaps: [
        describeGap({ source: "我的任务", reasonCode: gapReasonCode(error) }),
      ],
      completeness: "partial",
    };
  }
  if (boundary.signal.aborted || !scope.isAuthorized())
    throw new BztError("ZENTAO_TIMEOUT", "扫描轮次已结束。");
  const active = new Map(
    executions.items
      .filter(({ status }) => !executionInactive(status))
      .map(({ id, project }) => [id, project]),
  );
  const isTaskItem = (
    item: Awaited<ReturnType<typeof listMyWork>>["items"][number],
  ): item is Task => "execution" in item && "isParent" in item;
  const eligible = page.items.filter(
    (item): item is Task =>
      isTaskItem(item) &&
      !item.deleted &&
      item.status !== "" &&
      !isTaskFinished(item.status) &&
      (scope.includeParentTasks || !item.isParent) &&
      (typeof item.product !== "number" ||
        scope.includesProduct?.(item.product) !== false) &&
      active.has(item.execution),
  );
  const gaps: Gap[] = [];
  const projectProducts = createProjectProductMemo(scope.client, boundary);
  const tasks = (
    await mapWithWorkers(eligible, 8, (task) =>
      readAssignedTask(
        scope,
        task,
        active.get(task.execution) ?? 0,
        boundary,
        projectProducts,
        gaps,
      ),
    )
  ).filter((task): task is TaskDetail => task !== undefined);
  tasks.sort((first, second) => first.id - second.id);
  if (page.truncated)
    gaps.push(
      describeGap({ source: "我的任务", reasonCode: "task_list_truncated" }),
    );
  return { tasks, gaps, completeness: gaps.length ? "partial" : "complete" };
}

export async function scanResponsibleTasks(
  scope: TaskDeadlineScope,
  boundary = readBoundary(scope),
): Promise<TaskScan> {
  if (scope.inventory) {
    let tasks = scope.inventory.tasks.filter(
      (task) =>
        !scope.inventory?.blockedExecutionIds?.includes(task.execution) &&
        scope.includesProduct?.(task.product) !== false &&
        isResponsibleForTask(task, scope.account, scope.includeParentTasks),
    );
    if (scope.revalidateInventory && tasks.length) {
      // 复用缓存清单时逐条回读：任务转派、完成或删除后不再保留。
      const projectProducts = createProjectProductMemo(scope.client, boundary);
      const knownProject = (task: TaskDetail) =>
        scope.inventory?.tasks.find(
          ({ execution }) => execution === task.execution,
        )?.project;
      const kept = await mapWithWorkers(tasks, 8, async (task) => {
        if (boundary.signal.aborted || !scope.isAuthorized())
          throw new BztError("ZENTAO_TIMEOUT", "扫描轮次已结束。");
        try {
          return await readAssignedTask(
            scope,
            task,
            task.project ?? knownProject(task) ?? 0,
            boundary,
            projectProducts,
            [],
          );
        } catch (error) {
          // 已不可见或已删除的任务不再保留；其余错误照常上抛。
          if (
            error instanceof BztError &&
            (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
          )
            return undefined;
          throw error;
        }
      });
      tasks = kept.filter((task): task is TaskDetail => task !== undefined);
    }
    return { ...scope.inventory, tasks };
  }
  if (scope.inventorySource === "assigned") {
    const assigned = await scanAssignedTasks(scope, boundary);
    if (assigned) return assigned;
  }
  return scanTaskInventory(scope, scope.account, boundary);
}

export async function scanTaskInventory(
  scope: TaskDeadlineScope,
  account?: string,
  boundary = readBoundary(scope),
): Promise<TaskScan> {
  let executions: Awaited<ReturnType<typeof listExecutions>>;
  try {
    executions = await listExecutions(scope.client, boundary);
    if (executions.truncated)
      return {
        tasks: [],
        gaps: [
          describeGap({
            source: "执行",
            reasonCode: "execution_list_truncated",
          }),
        ],
        completeness: "partial",
      };
  } catch (error) {
    return {
      tasks: [],
      gaps: [describeGap({ source: "执行", reasonCode: gapReasonCode(error) })],
      completeness: "partial",
    };
  }
  const gaps: Gap[] = [];
  const tasks: TaskDetail[] = [];
  const blockedExecutions = new Set<number>();
  const projectProducts = createProjectProductMemo(scope.client, boundary);
  const activeExecutions = new Map(
    executions.items
      .filter(
        ({ status }) =>
          !["done", "closed", "cancel", "suspended"].includes(status),
      )
      .map(({ id, project }) => [id, project]),
  );
  const jobs = activeExecutions.entries();
  const workers = Math.min(
    activeExecutions.size,
    scope.settings?.maxConcurrency ?? riskConfig.maxConcurrency,
    16,
  );
  async function readExecution(
    executionId: number,
    project: number,
  ): Promise<TaskDetail[]> {
    const page = await listExecutionTasks(
      scope.client,
      executionId,
      "all",
      boundary,
    );
    if (page.truncated) {
      gaps.push(
        describeGap({
          source: "执行 #" + executionId,
          reasonCode: "task_list_truncated",
        }),
      );
      return [];
    }
    const fromExecution = page.items.filter(
      (task) => task.execution === executionId,
    );
    if (fromExecution.length !== page.items.length)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "执行分页返回了其他执行的任务。",
        { reasonCode: "execution_mismatch" },
      );
    const leaves = selectLeafTasks(fromExecution);
    const leafIds = new Set(leaves.map(({ id }) => id));
    const eligible = (scope.includeParentTasks ? fromExecution : leaves).filter(
      (task) =>
        !task.deleted &&
        task.status !== "" &&
        !isTaskFinished(task.status) &&
        (typeof task.product !== "number" ||
          scope.includesProduct?.(task.product) !== false) &&
        (account === undefined ||
          (scope.includeParentTasks && !leafIds.has(task.id)) ||
          task.mode === "multi" ||
          task.assignedTo === account),
    );
    const result: TaskDetail[] = [];
    for (const task of eligible) {
      try {
        const raw = await getTaskDetail(scope.client, task.id, boundary);
        const detail = leafIds.has(task.id) ? raw : { ...raw, isParent: true };
        if (
          detail.execution !== executionId ||
          detail.id !== task.id ||
          (detail.project != null && detail.project !== project)
        )
          throw new BztError(
            "ZENTAO_SCHEMA_MISMATCH",
            "任务详情与执行列表不一致。",
            { reasonCode: "execution_mismatch" },
          );
        const parent = detail.isParent || detail.children.length > 0;
        if (
          detail.deleted ||
          detail.status === "" ||
          isTaskFinished(detail.status) ||
          (parent && !scope.includeParentTasks)
        )
          continue;
        const resolved = await resolveTaskDetailProduct(
          scope.client,
          { ...detail, project },
          boundary,
          task.product,
          projectProducts,
        );
        if (scope.includesProduct?.(resolved.product) === false) continue;
        if (parent && taskResponsibleAccounts(resolved, true).length === 0) {
          gaps.push(
            describeGap({
              source: "任务 #" + task.id,
              reasonCode: "parent_task_unassigned",
            }),
          );
          if (account !== undefined) continue;
        }
        if (
          account === undefined ||
          isResponsibleForTask(resolved, account, scope.includeParentTasks)
        )
          result.push(resolved);
      } catch (error) {
        if (account !== undefined) throw error;
        blockedExecutions.add(executionId);
        gaps.push(
          describeGap({
            source: "执行 #" + executionId,
            reasonCode: gapReasonCode(error),
          }),
        );
      }
    }
    return result;
  }
  async function drain(): Promise<void> {
    for (const [id, project] of jobs) {
      try {
        if (boundary.signal.aborted || !scope.isAuthorized())
          throw new BztError("ZENTAO_TIMEOUT", "扫描轮次已结束。");
        tasks.push(...(await readExecution(id, project)));
      } catch (error) {
        gaps.push(
          describeGap({
            source: "执行 #" + id,
            reasonCode: gapReasonCode(error),
          }),
        );
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => drain()));
  if (boundary.signal.aborted || !scope.isAuthorized())
    return {
      tasks: [],
      gaps: [
        ...gaps,
        describeGap({ source: "轮次", reasonCode: "round_ended" }),
      ],
      completeness: "partial",
    };
  const byId = new Map<number, TaskDetail>();
  const ambiguous = new Set<number>();
  for (const task of tasks) {
    if (byId.has(task.id)) ambiguous.add(task.id);
    byId.set(task.id, task);
  }
  for (const id of ambiguous) {
    byId.delete(id);
    gaps.push(
      describeGap({ source: "任务 #" + id, reasonCode: "ambiguous_scope" }),
    );
  }
  return {
    tasks: [...byId.values()],
    gaps,
    completeness: gaps.length ? "partial" : "complete",
    ...(blockedExecutions.size > 0
      ? { blockedExecutionIds: [...blockedExecutions] }
      : {}),
  };
}

export function assertSafeTaskNotificationText(
  text: string,
  env: ConfigEnv = {},
): void {
  if (!sanitizeNotificationInlineText(text, 1, env))
    throw new BztError(
      "INVALID_INPUT",
      "调整原因含疑似个人资料或链接，请用工作项状态描述原因。",
    );
}

export function safeTaskNotificationText(
  text: string,
  env: ConfigEnv = {},
): string {
  return sanitizeNotificationInlineText(text, 120, env) ?? "详情请在工作台查看";
}

// 只使用已通过本人范围校验的任务编号，确保预览和改期显示相同的归属。
export function taskLocationNames(
  task: Pick<TaskDetail, "product" | "module">,
  scope: Pick<TaskDeadlineScope, "team" | "env">,
) {
  const product =
    task.product != null
      ? scope.team.products[String(task.product)]?.name
      : undefined;
  const module =
    task.product != null && task.module != null
      ? scope.team.modules[`${task.product}:${task.module}`]?.name
      : undefined;
  return {
    productName: product ? safeTaskNotificationText(product, scope.env) : null,
    moduleName: module ? safeTaskNotificationText(module, scope.env) : null,
  };
}

export function taskNotificationProductLabel(
  product: TaskDetail["product"],
  scope: Pick<TaskDeadlineScope, "team" | "env">,
  preserveMarkup = false,
): string | undefined {
  if (typeof product !== "number" || product <= 0) return;
  return (
    sanitizeNotificationInlineText(
      scope.team.products[String(product)]?.name,
      40,
      scope.env,
      preserveMarkup,
    ) ?? `产品 #${product}`
  );
}

export function taskDeadlineTimeState(
  task: Pick<Task, "status" | "deadline" | "finishedDate">,
  scope: TaskDeadlineScope,
) {
  return taskTimeStatus(task, {
    calendar: createWorkCalendar(scope.team.calendar),
    today: formatLocalDate(scope.clock(), scope.timezone),
    timezone: scope.timezone,
    dueSoonWorkdays:
      scope.settings?.dueSoonWorkdays ?? scope.team.timeState.dueSoonWorkdays,
  }).status;
}

function riskOf(
  task: Pick<Task, "status" | "deadline" | "finishedDate">,
  scope: TaskDeadlineScope,
): Risk | undefined {
  if (task.status === "") return;
  const status = taskDeadlineTimeState(task, scope);
  if (status === "due_soon") return "task_due_soon";
  if (status === "due_today") return "task_due_today";
  if (status === "overdue") return "task_overdue";
}

export function revalidateTaskRisk(
  scope: TaskDeadlineScope,
): RevalidateDelivery {
  return async (record, signal) => {
    if (
      record.objectType !== "task" ||
      record.instanceId !== scope.instanceId ||
      record.recipientAccount !== scope.account
    )
      return { valid: false, reasonCode: "scope_changed" };
    if (
      scope.settings?.workdaysOnly &&
      !isWorkday(
        formatLocalDate(scope.clock(), scope.timezone),
        createWorkCalendar(scope.team.calendar),
      )
    )
      throw new BztError("ZENTAO_UNAVAILABLE", "等待工作日再复核任务提醒。");
    try {
      const boundary = readBoundary(scope);
      const read = {
        ...boundary,
        signal: AbortSignal.any([signal, boundary.signal]),
      };
      const task = await getTaskDetail(scope.client, record.objectId, read);
      if (
        task.id !== record.objectId ||
        !isResponsibleForTask(task, scope.account, scope.includeParentTasks)
      )
        return { valid: false, reasonCode: "task_owner_changed" };
      if (scope.authorizeRecipientTask) {
        if (!(await scope.authorizeRecipientTask(task, read.signal)))
          return { valid: false, reasonCode: "recipient_acl_denied" };
      }
      if (
        task.deadline !== record.eventVersion ||
        riskOf(task, scope) !== record.scenario
      )
        return { valid: false, reasonCode: "task_deadline_changed" };
      return { valid: true };
    } catch (error) {
      if (
        error instanceof BztError &&
        ["PERMISSION_DENIED", "NOT_FOUND"].includes(error.code)
      )
        return { valid: false, reasonCode: "acl_denied" };
      throw error;
    }
  };
}

const riskReminder = {
  task_due_soon: {
    header: "【即将到期】任务进度提醒",
    tag: "即将到期",
    mdColor: "info",
    cardClass: "normal",
    hint: "请关注完成进度，必要时进入工作台调整计划。",
  },
  task_due_today: {
    header: "【今日到期】任务提醒",
    tag: "今日到期",
    mdColor: "warning",
    cardClass: "highlight",
    hint: "请及时完成，或进入工作台调整计划。",
  },
  task_overdue: {
    header: "【已逾期】任务提醒",
    tag: "已逾期",
    mdColor: "warning",
    cardClass: "highlight",
    hint: "请尽快处理，或进入工作台说明并调整计划。",
  },
} as const;

function taskRiskMessage(
  task: TaskDetail,
  deadline: string,
  risk: Risk,
  scope: TaskDeadlineScope,
  workbenchUrl?: string,
) {
  const direct = scope.deadlineLinkFor?.(task);
  return buildTaskRiskReminderMessage(
    { id: task.id, name: task.name, product: task.product, deadline },
    risk,
    scope,
    direct ?? workbenchUrl,
    !scope.deadlineLinkFor || !!direct,
  );
}

export function buildTaskRiskReminderMessage(
  task: Pick<TaskDetail, "id" | "name" | "product"> & {
    readonly deadline: string;
  },
  risk: Risk,
  scope: Pick<TaskDeadlineScope, "team" | "env">,
  workbenchUrl?: string,
  suggestAdjust = true,
): NotificationMessage {
  const { header, tag, mdColor, cardClass } = riskReminder[risk];
  const hint = suggestAdjust
    ? riskReminder[risk].hint
    : "请核对进度，预计无法按期完成时请及时联系负责人。";
  const product = taskNotificationProductLabel(task.product, scope, true);
  const safeName = safeTaskNotificationText(task.name, scope.env);
  const date = `${task.deadline}（${tag}）`;
  if (workbenchUrl) {
    const htmlProduct = product && escapeHtmlField(product, 240);
    const prefix = `<div class="normal">任务：#${task.id} `;
    const suffix =
      `</div><div class="${cardClass}">截止日：${date}</div>` +
      `<div class="gray">${htmlProduct ? `${htmlProduct} · ` : ""}${hint}</div>`;
    const name = escapeHtmlField(
      safeName,
      notificationByteLimits.cardDescription -
        Buffer.byteLength(prefix + suffix),
    );
    return {
      type: "textcard",
      title: truncateNotificationText(header, notificationByteLimits.cardTitle),
      description: prefix + name + suffix,
      url: workbenchUrl,
      btntxt: "打开工作台",
    };
  }
  const prefix = `**${header}**\n> 任务：#${task.id} `;
  const suffix =
    (product ? `\n> 产品：${escapeMarkdownField(product, 240)}` : "") +
    `\n> 截止日：<font color="${mdColor}">${date}</font>\n<font color="comment">${hint}</font>`;
  const name = escapeMarkdownField(
    safeName,
    notificationByteLimits.text - Buffer.byteLength(prefix + suffix),
  );
  return { type: "markdown", content: prefix + name + suffix };
}

type DigestRow = { task: TaskDetail; risk: Risk };

const policyRisk = z.enum(taskRiskScenarios);
const policyTask = z.strictObject({
  id: z.int().positive(),
  assignedDate: z.int().nullable(),
  deadline: z.iso.date().nullable(),
  risk: policyRisk.nullable(),
  overdueNoticeDay: z.iso.date().nullable(),
});
const policyScan = z.strictObject({
  revision: z.int().nonnegative(),
  tasks: z.array(policyTask),
});
const digestCoverage = z.array(
  policyTask.pick({ id: true, deadline: true, risk: true }).extend({
    covered: z.boolean(),
  }),
);

function policyScopeKey(scope: TaskDeadlineScope) {
  return [
    "task-policy",
    scope.instanceId,
    scope.account,
    scope.settings?.mode,
  ].join(":");
}

function membershipForScope(scope: TaskDeadlineScope): TaskScopeMembership {
  return {
    teamKeys: [
      ...Object.entries(scope.team.teams)
        .filter(([, team]) => team.members.includes(scope.account))
        .map(([key]) => key),
      ...(scope.membership?.teamKeys ?? []),
    ],
    deptIds: scope.membership?.deptIds,
  };
}

export function policyForTask(
  scope: TaskDeadlineScope,
  policy: TaskNotifyPolicyConfig,
  task: TaskDetail,
) {
  return resolveTaskPolicy(
    policy.global,
    policy.scopedOverrides,
    {
      ...task,
      instanceId: scope.instanceId,
    },
    membershipForScope(scope),
  );
}

export function summarizeTaskPreview(
  scope: TaskDeadlineScope,
  tasks: readonly TaskDetail[],
) {
  const policy = scope.notificationPolicy;
  if (!policy) return;
  const member = {
    ...membershipForScope(scope),
    account: scope.account,
    instanceId: scope.instanceId,
  };
  const [summary] = summarizeTaskPolicyForMembers(
    policy,
    tasks.length ? tasks.map((task) => ({ ...task, ...member })) : [member],
  );
  return summary;
}

export function previewTaskDigest(
  scope: TaskDeadlineScope,
  tasks: readonly TaskDetail[],
  workbenchUrl?: string,
) {
  const groups: Record<"overdue" | "due_today" | "due_soon", number[]> = {
    overdue: [],
    due_today: [],
    due_soon: [],
  };
  const rows = tasks.flatMap((task) => {
    const risk = riskOf(task, taskPreviewScope(scope, task));
    if (!risk) return [];
    const segment =
      risk === "task_overdue"
        ? "overdue"
        : risk === "task_due_today"
          ? "due_today"
          : "due_soon";
    groups[segment].push(task.id);
    return [{ task, risk }];
  });
  return {
    segments: groups,
    previewMessage: buildTaskDailyDigestMessage(rows, scope, workbenchUrl),
  };
}

export function taskPreviewScope(
  scope: TaskDeadlineScope,
  task: TaskDetail,
): TaskDeadlineScope {
  const config = scope.notificationPolicy;
  if (!config?.enabled) return scope;
  const policy = policyForTask(scope, config, task);
  return {
    ...scope,
    settings: {
      mode: scope.settings?.mode ?? "dry-run",
      runAt: policy.digestRunAt,
      workdaysOnly: policy.workdaysOnly,
      overdueMaxPerWorkday: scope.settings?.overdueMaxPerWorkday ?? 1,
      dueSoonWorkdays: policy.dueSoonWorkdays,
    },
  };
}

function riskForPolicy(
  task: TaskDetail,
  scope: TaskDeadlineScope,
  policy: TaskNotifyPolicy,
) {
  if (!scope.settings) return;
  return riskOf(task, {
    ...scope,
    settings: { ...scope.settings, dueSoonWorkdays: policy.dueSoonWorkdays },
  });
}

function digestMessage(
  rows: readonly DigestRow[],
  scope: TaskDeadlineScope,
  workbenchUrl?: string,
) {
  const title = "【任务日报】个人任务时效汇总";
  const labels = [
    ["task_overdue", "已逾期"],
    ["task_due_today", "今日到期"],
    ["task_due_soon", "临期"],
  ] as const;
  const total = labels
    .map(
      ([risk, label]) =>
        `${label} ${rows.filter((row) => row.risk === risk).length} 项`,
    )
    .join(" · ");
  const intro = workbenchUrl
    ? `<div class="normal">${total}</div>`
    : `**${title}**\n> ${total}\n`;
  const out = workbenchUrl
    ? '<div class="gray">请进入工作台查看全部任务。</div>'
    : '<font color="comment">请进入工作台查看全部任务。</font>';
  const limit = workbenchUrl
    ? notificationByteLimits.cardDescription
    : notificationByteLimits.text;
  let content = intro;
  const included: DigestRow[] = [];
  for (const [risk, label] of labels) {
    for (const row of rows.filter((item) => item.risk === risk)) {
      const name = (workbenchUrl ? escapeHtmlField : escapeMarkdownField)(
        safeTaskNotificationText(row.task.name, scope.env),
        72,
      );
      const text = `${label} · #${row.task.id} ${name} · ${row.task.deadline}`;
      const line = workbenchUrl
        ? `<div class="normal">${text}</div>`
        : `> ${text}\n`;
      if (Buffer.byteLength(content + line + out) > limit) break;
      content += line;
      included.push(row);
    }
  }
  const message: NotificationMessage = workbenchUrl
    ? {
        type: "textcard",
        title,
        description: content + out,
        url: workbenchUrl,
        btntxt: "打开工作台",
      }
    : { type: "markdown", content: content + out };
  return { message, included };
}

export function buildTaskDailyDigestMessage(
  rows: readonly DigestRow[],
  scope: TaskDeadlineScope,
  workbenchUrl?: string,
): NotificationMessage {
  return digestMessage(rows, scope, workbenchUrl).message;
}

export function buildTaskAssignedMessage(
  task: TaskDetail,
  scope: TaskDeadlineScope,
  workbenchUrl?: string,
): NotificationMessage {
  const title = "【新任务】你有新的任务指派";
  const label = taskNotificationProductLabel(task.product, scope, true);
  const name = safeTaskNotificationText(task.name, scope.env);
  const hint = "请进入工作台查看并安排进度。";
  if (workbenchUrl) {
    const htmlLabel = label && escapeHtmlField(label, 240);
    const start = `<div class="normal">任务：#${task.id} `;
    const end = `</div><div class="gray">${htmlLabel ? htmlLabel + " · " : ""}${hint}</div>`;
    return {
      type: "textcard",
      title,
      url: workbenchUrl,
      btntxt: "打开工作台",
      description:
        start +
        escapeHtmlField(
          name,
          notificationByteLimits.cardDescription -
            Buffer.byteLength(start + end),
        ) +
        end,
    };
  }
  const prefix = `**${title}**\n> 任务：#${task.id} `;
  const suffix =
    (label ? "\n> 产品：" + escapeMarkdownField(label, 240) : "") +
    `\n<font color="comment">${hint}</font>`;
  return {
    type: "markdown",
    content:
      prefix +
      escapeMarkdownField(
        name,
        notificationByteLimits.text - Buffer.byteLength(prefix + suffix),
      ) +
      suffix,
  };
}

function digestKey(scope: TaskDeadlineScope, day: string) {
  return [scope.instanceId, "task-digest", scope.account, day].join(":");
}

function coverageOf(
  scope: TaskDeadlineScope,
  hub: NotificationHub,
  day: string,
) {
  const key = digestKey(scope, day);
  const state =
    scope.settings && hub.findDelivery(scope.settings.mode, key)?.state;
  return state === "accepted" || state === "simulated"
    ? (hub
        .getBaseline(policyScopeKey(scope) + ":digest:" + day, digestCoverage)
        ?.filter(({ covered }) => covered) ?? [])
    : [];
}

export function revalidatePolicyTaskNotification(
  scope: TaskDeadlineScope,
  hub: NotificationHub,
): RevalidateDelivery {
  return async (record, signal) => {
    const config = scope.notificationPolicy;
    if (
      !config?.enabled ||
      record.instanceId !== scope.instanceId ||
      record.recipientAccount !== scope.account ||
      record.objectType !== "task"
    )
      return { valid: false, reasonCode: "scope_changed" };
    if (signal.aborted || !scope.isAuthorized())
      return { valid: false, reasonCode: "recipient_acl_denied" };
    const day = formatLocalDate(scope.clock(), scope.timezone);
    const businessDay = isWorkday(day, createWorkCalendar(scope.team.calendar));
    const pendingDigest = record.scenario === "task_daily_digest";
    const ledger = pendingDigest
      ? hub.getBaseline(
          policyScopeKey(scope) + ":digest:" + record.eventVersion,
          digestCoverage,
        )
      : undefined;
    if (pendingDigest && (day !== record.eventVersion || !ledger))
      return { valid: false, reasonCode: "digest_expired" };
    const expected = ledger ?? [{ id: record.objectId }];
    const boundary = readBoundary(scope);
    const read = {
      ...boundary,
      signal: AbortSignal.any([signal, boundary.signal]),
    };
    try {
      if (pendingDigest && ledger?.length === 0) {
        if (
          scope.authorizeEmptyDigest &&
          !(await scope.authorizeEmptyDigest(read.signal))
        )
          return { valid: false, reasonCode: "recipient_acl_denied" };
        if (!businessDay) {
          const member = {
            instanceId: scope.instanceId,
            account: scope.account,
            ...membershipForScope(scope),
          };
          const needsTasks = config.scopedOverrides.some(
            (rule) =>
              rule.instanceId === scope.instanceId &&
              rule.scope.type !== "team_or_department" &&
              rule.policy.workdaysOnly !== undefined,
          );
          const scan = needsTasks
            ? await scanResponsibleTasks(scope, read)
            : undefined;
          if (scan?.completeness === "partial")
            throw new BztError(
              "ZENTAO_UNAVAILABLE",
              "任务范围不完整，等待复核汇总。",
            );
          const rawTasks = scan?.tasks ?? [];
          const scoped: TaskDetail[] = [];
          if (scope.filterRecipientTask) {
            for (const task of rawTasks) {
              if (await scope.filterRecipientTask(task, read.signal))
                scoped.push(task);
            }
          } else {
            scoped.push(...rawTasks);
          }
          const tasks = scoped.map((task) => ({ ...task, ...member }));
          const [person] = summarizeTaskPolicyForMembers(
            config,
            tasks.length ? tasks : [member],
          );
          if (person?.schedule?.workdaysOnly !== false)
            return { valid: false, reasonCode: "digest_expired" };
        }
      }
      let executions: Awaited<ReturnType<typeof listExecutions>> | undefined;
      const projectProducts = createProjectProductMemo(scope.client, read);
      for (const item of expected) {
        const raw = await getTaskDetail(scope.client, item.id, read);
        if (
          raw.id !== item.id ||
          !isResponsibleForTask(raw, scope.account, scope.includeParentTasks)
        )
          return { valid: false, reasonCode: "task_owner_changed" };
        const knownProject = scope.inventory?.tasks.find(
          ({ execution }) => execution === raw.execution,
        )?.project;
        let project = raw.project ?? knownProject;
        if (
          project == null &&
          config.scopedOverrides.some(
            ({ instanceId, scope: target }) =>
              instanceId === scope.instanceId &&
              target.type === "project_or_execution" &&
              target.projectId !== undefined,
          )
        ) {
          executions ??= await listExecutions(scope.client, read);
          project = executions.items.find(
            ({ id }) => id === raw.execution,
          )?.project;
          if (project == null || executions.truncated)
            return { valid: false, reasonCode: "scope_changed" };
        }
        const detail = await resolveTaskDetailProduct(
          scope.client,
          { ...raw, project },
          read,
          undefined,
          projectProducts,
        );
        if (
          scope.authorizeRecipientTask &&
          !(await scope.authorizeRecipientTask(detail, read.signal))
        )
          return { valid: false, reasonCode: "recipient_acl_denied" };
        const policy = policyForTask(scope, config, detail);
        if (!pendingDigest && policy.workdaysOnly && !businessDay)
          throw new BztError(
            "ZENTAO_UNAVAILABLE",
            "等待工作日复核个人任务通知。",
          );
        if (record.scenario === "task_assigned") {
          const marker = record.eventVersion.split("|")[1];
          if (
            String(detail.assignedDate ?? "") !== marker ||
            !policy.keyEvents.taskAssigned
          )
            return { valid: false, reasonCode: "task_assignment_changed" };
          continue;
        }
        const risk = riskForPolicy(detail, scope, policy);
        const expectedRisk = "risk" in item ? item.risk : record.scenario;
        const deadline =
          "deadline" in item ? item.deadline : record.eventVersion;
        if (detail.deadline !== deadline || risk !== expectedRisk)
          return { valid: false, reasonCode: "task_deadline_changed" };
        if (
          !pendingDigest &&
          coverageOf(scope, hub, day).some(
            (entry) =>
              entry.id === item.id &&
              entry.risk === risk &&
              entry.deadline === deadline,
          )
        )
          return { valid: false, reasonCode: "covered_by_digest" };
        if (
          !pendingDigest &&
          risk === "task_due_today" &&
          !policy.keyEvents.dueToday
        )
          return { valid: false, reasonCode: "task_policy_changed" };
      }
    } catch (error) {
      if (
        error instanceof BztError &&
        (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
      )
        return { valid: false, reasonCode: "acl_denied" };
      throw error;
    }
    return scope.isAuthorized() && !read.signal.aborted
      ? { valid: true }
      : { valid: false, reasonCode: "recipient_acl_denied" };
  };
}

async function runTaskPolicyRound(
  scope: TaskDeadlineScope,
  settings: NonNullable<TaskDeadlineScope["settings"]>,
  config: TaskNotifyPolicyConfig,
  hub: NotificationHub,
  workbenchUrl?: string,
) {
  const results: NotificationDeliveryResult[] = [];
  const empty = { completeness: "complete" as const, gaps: [], results };
  const now = scope.clock();
  const day = formatLocalDate(now, scope.timezone);
  const calendar = createWorkCalendar(scope.team.calendar);
  const businessDay = isWorkday(day, calendar);
  if (
    !businessDay &&
    config.global.workdaysOnly &&
    !config.scopedOverrides.some(
      (rule) =>
        rule.instanceId === scope.instanceId &&
        rule.policy.workdaysOnly === false,
    )
  )
    return empty;
  const key = policyScopeKey(scope);
  const round = scope.riskControl?.getRiskRound(key, day);
  if (round?.nextRetryAfterMs != null && now < round.nextRetryAfterMs)
    return {
      completeness: "partial" as const,
      gaps: round.gaps.map(describeGap),
      results,
    };

  const boundary = readBoundary(scope);
  const scan = await scanResponsibleTasks(scope, boundary);
  const partial = (gaps: Gap[]) => {
    if (round)
      scope.riskControl?.recordPartialRiskRound(key, day, round.revision, gaps);
    return { completeness: "partial" as const, gaps, results };
  };
  if (
    scan.gaps.some(({ reasonCode }) => reasonCode !== "parent_task_unassigned")
  )
    return partial(scan.gaps);
  let scopedTasks: TaskDetail[];
  try {
    if (scope.filterRecipientTask) {
      scopedTasks = [];
      for (const task of scan.tasks) {
        if (await scope.filterRecipientTask(task, boundary.signal))
          scopedTasks.push(task);
      }
    } else {
      scopedTasks = scan.tasks;
    }
  } catch {
    return partial([
      describeGap({ source: "轮次", reasonCode: "read_unavailable" }),
    ]);
  }
  const membership = membershipForScope(scope);
  const directory = scopedTasks.map((task) => ({
    ...task,
    ...membership,
    instanceId: scope.instanceId,
    account: scope.account,
  }));
  const [person] = summarizeTaskPolicyForMembers(
    config,
    directory.length
      ? directory
      : [
          {
            account: scope.account,
            instanceId: scope.instanceId,
            ...membershipForScope(scope),
          },
        ],
  );
  const digestPolicy = person?.schedule;
  if (!digestPolicy)
    return partial([
      describeGap({ source: "轮次", reasonCode: "task_policy_conflict" }),
    ]);
  const authorized: TaskDetail[] = [];
  try {
    for (const task of scopedTasks) {
      if (
        !scope.authorizeRecipientTask ||
        (await scope.authorizeRecipientTask(task, boundary.signal))
      )
        authorized.push(task);
      else
        return partial([
          describeGap({
            source: "任务 #" + task.id,
            reasonCode: "recipient_acl_denied",
          }),
        ]);
    }
  } catch {
    return partial([
      describeGap({ source: "轮次", reasonCode: "read_unavailable" }),
    ]);
  }
  if (boundary.signal.aborted || !scope.isAuthorized())
    return partial([
      describeGap({ source: "轮次", reasonCode: "round_ended" }),
    ]);
  const previous = hub.getBaseline(key, policyScan);
  const known = new Map(previous?.tasks.map((task) => [task.id, task]));
  const classified = authorized
    .sort((a, b) => a.id - b.id)
    .map((task) => {
      const policy = policyForTask(scope, config, task);
      return { task, policy, risk: riskForPolicy(task, scope, policy) };
    });
  const dispatch = (
    policy: TaskNotifyPolicy,
    fields: Pick<
      Parameters<NotificationHub["enqueueAndDeliver"]>[0],
      "dedupeKey" | "scenario" | "objectId" | "eventVersion" | "message"
    >,
  ) =>
    hub.enqueueAndDeliver(
      {
        ...fields,
        instanceId: scope.instanceId,
        recipientAccount: scope.account,
        objectType: "task",
        mode: settings.mode,
        quietHours: policy.quietHours,
        quietHoursPolicy: policy.quietHoursPolicy,
      },
      {
        signal: boundary.signal,
        revalidate: revalidatePolicyTaskNotification(scope, hub),
      },
    );
  const digest = digestKey(scope, day);
  const digestTimeReached =
    formatNotificationDateTime(now, scope.timezone).slice(-5) >=
    digestPolicy.digestRunAt;
  if (
    (!digestPolicy.workdaysOnly || businessDay) &&
    digestTimeReached &&
    !hub.findDelivery(settings.mode, digest)
  ) {
    const rows = classified.flatMap(({ task, risk }) =>
      risk ? [{ task, risk }] : [],
    );
    if (
      rows.length ||
      (digestPolicy.emptyDigestBehavior === "send" &&
        (!scope.authorizeEmptyDigest ||
          (await scope.authorizeEmptyDigest(boundary.signal))))
    ) {
      const { message, included } = digestMessage(rows, scope, workbenchUrl);
      const includedIds = new Set(included.map(({ task }) => task.id));
      hub.saveBaseline(
        key + ":digest:" + day,
        rows.map(({ task, risk }) => ({
          id: task.id,
          deadline: task.deadline ?? null,
          risk,
          covered: includedIds.has(task.id),
        })),
      );
      results.push(
        await dispatch(digestPolicy, {
          dedupeKey: digest,
          scenario: "task_daily_digest",
          objectId: 0,
          eventVersion: day,
          message,
        }),
      );
    }
  }

  const revision = (previous?.revision ?? 0) + 1;
  const covered = coverageOf(scope, hub, day);
  const next = [];
  for (const { task, risk, policy } of classified) {
    if (boundary.signal.aborted || !scope.isAuthorized())
      return partial([
        describeGap({ source: "轮次", reasonCode: "round_ended" }),
      ]);
    const old = known.get(task.id);
    const assignedDate = task.assignedDate ?? null;
    const deadline = task.deadline ?? null;
    let overdueNoticeDay =
      old && old.deadline === deadline ? old.overdueNoticeDay : null;
    if (!previous && risk === "task_overdue") overdueNoticeDay = day;
    if (previous && (!policy.workdaysOnly || businessDay)) {
      if (
        policy.keyEvents.taskAssigned &&
        (!old || assignedDate !== old.assignedDate)
      )
        results.push(
          await dispatch(policy, {
            dedupeKey: [key, "assigned", task.id, revision].join(":"),
            scenario: "task_assigned",
            objectId: task.id,
            eventVersion: `${revision}|${assignedDate ?? ""}`,
            message: buildTaskAssignedMessage(task, scope, workbenchUrl),
          }),
        );
      if (risk && deadline && digestTimeReached) {
        const digestCovers = covered.some(
          (item) =>
            item.id === task.id &&
            item.risk === risk &&
            item.deadline === deadline,
        );
        const overdue = risk === "task_overdue";
        const firstOverdue =
          overdue && old && old.risk !== risk && policy.keyEvents.firstOverdue;
        const repeatOverdue =
          overdue &&
          old?.risk === risk &&
          policy.ongoingOverdueMode === "every_n_workdays" &&
          countWorkdaysBetween(overdueNoticeDay ?? deadline, day, calendar) >=
            policy.overdueEveryNWorkdays;
        const dueToday =
          risk === "task_due_today" &&
          policy.keyEvents.dueToday &&
          (old?.risk !== risk || old.deadline !== deadline);
        if ((dueToday || firstOverdue || repeatOverdue) && !digestCovers) {
          const result = await dispatch(policy, {
            dedupeKey: [key, risk, task.id, deadline, day].join(":"),
            scenario: risk,
            objectId: task.id,
            eventVersion: deadline,
            message: taskRiskMessage(task, deadline, risk, scope, workbenchUrl),
          });
          if (overdue) overdueNoticeDay = day;
          results.push(result);
        }
        if (overdue && digestCovers) overdueNoticeDay = day;
      }
    }
    next.push({
      id: task.id,
      assignedDate,
      deadline,
      risk: (previous && !digestTimeReached ? old?.risk : risk) ?? null,
      overdueNoticeDay,
    });
  }
  if (scan.completeness === "partial") return partial(scan.gaps);
  if (
    round &&
    scope.riskControl?.completeRiskRound(key, day, round.revision) === false
  )
    return empty;
  hub.saveBaseline(key, { revision, tasks: next });
  return { ...empty, results };
}

export function previewTaskDeadlineMessage(
  task: TaskDetail,
  scope: TaskDeadlineScope,
  workbenchUrl?: string,
): NotificationMessage | null {
  const risk = riskOf(task, scope);
  return risk && task.deadline
    ? taskRiskMessage(task, task.deadline, risk, scope, workbenchUrl)
    : null;
}

export async function runTaskDeadlineNotifications(
  scope: TaskDeadlineScope,
  hub: NotificationHub,
  workbenchUrl?: string,
): Promise<{
  completeness: TaskScan["completeness"];
  gaps: Gap[];
  results: NotificationDeliveryResult[];
}> {
  const results: NotificationDeliveryResult[] = [];
  const empty = { completeness: "complete" as const, gaps: [], results };
  const settings = scope.settings;
  if (!settings || !scope.isAuthorized()) return empty;
  if (scope.notificationPolicy?.enabled)
    return runTaskPolicyRound(
      scope,
      settings,
      scope.notificationPolicy,
      hub,
      workbenchUrl,
    );
  const now = scope.clock();
  const today = formatLocalDate(now, scope.timezone);
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: scope.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  if (
    localTime < settings.runAt ||
    (settings.workdaysOnly &&
      !isWorkday(today, createWorkCalendar(scope.team.calendar)))
  )
    return empty;
  const baseline = taskRiskBaselineKey(
    scope.instanceId,
    scope.account,
    settings.mode,
  );
  const round = scope.riskControl?.getRiskRound(baseline, today);
  if (hub.getBaseline(baseline, lastRound)?.day === today) return empty;
  if (round?.nextRetryAfterMs != null && now < round.nextRetryAfterMs)
    return {
      completeness: "partial",
      gaps: round.gaps.map(describeGap),
      results,
    };
  const boundary = readBoundary(scope);
  const scan = await scanResponsibleTasks(scope, boundary);
  const revalidate = revalidateTaskRisk(scope);
  const gaps = [...scan.gaps];
  const blockedExecutions = new Set<number>();
  const ordered = scan.tasks.sort(
    (first, second) =>
      (first.deadline ?? "").localeCompare(second.deadline ?? "") ||
      first.id - second.id,
  );
  for (const task of ordered) {
    if (boundary.signal.aborted || !scope.isAuthorized()) break;
    if (blockedExecutions.has(task.execution)) continue;
    const risk = riskOf(task, scope);
    if (!risk || !task.deadline) continue;
    if (
      (scope.filterRecipientTask &&
        !(await scope.filterRecipientTask(task, boundary.signal))) ||
      (scope.authorizeRecipientTask &&
        !(await scope.authorizeRecipientTask(task, boundary.signal)))
    )
      continue;
    if (risk === "task_overdue" && settings.overdueMaxPerWorkday === 0)
      continue;
    const suffix =
      risk.slice("task_".length) +
      ":dl=" +
      task.deadline +
      (risk === "task_due_soon" ? ":enter" : ":day=" + today);
    const trackReadGap = (reasonCode: TaskRiskGap["reasonCode"]) => {
      gaps.push(describeGap({ source: "执行 #" + task.execution, reasonCode }));
      blockedExecutions.add(task.execution);
    };
    results.push(
      await hub.enqueueAndDeliver(
        {
          scenario: risk,
          dedupeKey: [
            scope.instanceId,
            "task",
            task.id,
            scope.account,
            suffix,
          ].join(":"),
          recipientAccount: scope.account,
          instanceId: scope.instanceId,
          objectType: "task",
          objectId: task.id,
          eventVersion: task.deadline,
          message: taskRiskMessage(
            task,
            task.deadline,
            risk,
            scope,
            workbenchUrl,
          ),
          mode: settings.mode,
        },
        {
          signal: boundary.signal,
          revalidate: async (record, signal) => {
            try {
              const verdict = await revalidate(record, signal);
              if (!verdict.valid && verdict.reasonCode === "acl_denied")
                trackReadGap("pre_delivery_acl_denied");
              return verdict;
            } catch (error) {
              trackReadGap(gapReasonCode(error));
              throw error;
            }
          },
        },
      ),
    );
  }
  if (boundary.signal.aborted || !scope.isAuthorized())
    gaps.push(describeGap({ source: "轮次", reasonCode: "round_ended" }));
  const completeness = gaps.length ? "partial" : "complete";
  if (completeness === "complete") {
    // 同步核对版本与写基线，调期失效不能插入这两个步骤之间。
    if (
      !round ||
      scope.riskControl?.completeRiskRound(baseline, today, round.revision)
    )
      hub.saveBaseline(baseline, { day: today });
  } else if (round) {
    scope.riskControl?.recordPartialRiskRound(
      baseline,
      today,
      round.revision,
      gaps,
    );
  }
  return { completeness, gaps, results };
}
