import { z } from "zod";
import type { ZentaoReadClient } from "../api/client.ts";
import { listExecutions } from "../api/execution.ts";
import {
  listExecutionTasks,
  getTaskDetail,
  type TaskReadBoundary,
} from "../api/task.ts";
import {
  createWorkCalendar,
  formatLocalDate,
  isWorkday,
} from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv, TeamConfig } from "../core/config.ts";
import type { Task, TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import {
  notificationByteLimits,
  truncateNotificationText,
  type TaskRiskGap,
} from "../core/notification-contract.ts";
import { sanitizeNotificationInlineText } from "../core/notification-privacy.ts";
import type { TaskDeadlineNotifyConfig } from "../core/server-config.ts";
import {
  taskRiskBaselineKey,
  type TaskRiskControl,
} from "../core/store/task-notification-control.ts";
import {
  isTaskFinished,
  selectLeafTasks,
  taskTimeStatus,
} from "../domain/task.ts";
import type {
  NotificationDeliveryResult,
  NotificationHub,
  NotificationMessage,
  RevalidateDelivery,
} from "./notification-hub.ts";
import { resolveTaskDetailProduct } from "./task-product.ts";

export const taskRiskScenarios = [
  "task_due_soon",
  "task_due_today",
  "task_overdue",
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
}

type Gap = TaskRiskGap & { reason: string };
type TaskScan = {
  tasks: TaskDetail[];
  gaps: Gap[];
  completeness: "complete" | "partial";
};
const lastRound = z.strictObject({ day: z.iso.date() });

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
): boolean {
  if (
    task.deleted ||
    task.isParent ||
    task.children.length > 0 ||
    task.status === "" ||
    isTaskFinished(task.status)
  )
    return false;
  if (task.mode === "multi") {
    return task.team.some(
      (member) =>
        member.account === account &&
        member.status != null &&
        !isTaskFinished(member.status),
    );
  }
  return task.assignedTo === account;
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
};

function describeGap({ source, reasonCode }: TaskRiskGap): Gap {
  return { source, reasonCode, reason: riskGapLabels[reasonCode] };
}

function gapReasonCode(error: unknown): TaskRiskGap["reasonCode"] {
  if (error instanceof BztError) {
    if (error.code === "PERMISSION_DENIED" || error.code === "NOT_FOUND")
      return "acl_denied";
    if (error.code === "ZENTAO_SCHEMA_MISMATCH") return "schema_mismatch";
  }
  return "read_unavailable";
}

export async function scanResponsibleTasks(
  scope: TaskDeadlineScope,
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
  const ids = [
    ...new Set(
      executions.items
        .filter(
          ({ status }) =>
            !["done", "closed", "cancel", "suspended"].includes(status),
        )
        .map(({ id }) => id),
    ),
  ];
  const jobs = ids.values();
  const workers = Math.min(
    ids.length,
    scope.settings?.maxConcurrency ?? riskConfig.maxConcurrency,
    16,
  );
  async function readExecution(executionId: number): Promise<TaskDetail[]> {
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
      );
    const eligible = selectLeafTasks(fromExecution).filter(
      (task) =>
        task.status !== "" &&
        !isTaskFinished(task.status) &&
        (task.mode === "multi" || task.assignedTo === scope.account),
    );
    const result: TaskDetail[] = [];
    for (const task of eligible) {
      const detail = await getTaskDetail(scope.client, task.id, boundary);
      if (detail.execution !== executionId || detail.id !== task.id)
        throw new BztError(
          "ZENTAO_SCHEMA_MISMATCH",
          "任务详情与执行列表不一致。",
        );
      if (isResponsibleForTask(detail, scope.account))
        result.push(
          await resolveTaskDetailProduct(
            scope.client,
            detail,
            boundary,
            task.product,
          ),
        );
    }
    return result;
  }
  async function drain(): Promise<void> {
    for (const id of jobs) {
      try {
        if (boundary.signal.aborted || !scope.isAuthorized())
          throw new BztError("ZENTAO_TIMEOUT", "扫描轮次已结束。");
        tasks.push(...(await readExecution(id)));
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

export function taskNotificationProductLabel(
  product: TaskDetail["product"],
  scope: Pick<TaskDeadlineScope, "team" | "env">,
): string | undefined {
  if (typeof product !== "number" || product <= 0) return;
  return (
    sanitizeNotificationInlineText(
      scope.team.products[String(product)]?.name,
      40,
      scope.env,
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
      const task = await getTaskDetail(scope.client, record.objectId, {
        ...boundary,
        signal: AbortSignal.any([signal, boundary.signal]),
      });
      if (
        task.id !== record.objectId ||
        !isResponsibleForTask(task, scope.account)
      )
        return { valid: false, reasonCode: "task_owner_changed" };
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

export function buildTaskRiskReminderMessage(
  task: Pick<TaskDetail, "id" | "name" | "product"> & {
    readonly deadline: string;
  },
  risk: Risk,
  scope: Pick<TaskDeadlineScope, "team" | "env">,
  workbenchUrl?: string,
): NotificationMessage {
  const { header, tag, mdColor, cardClass, hint } = riskReminder[risk];
  const product = taskNotificationProductLabel(task.product, scope);
  const safeName = safeTaskNotificationText(task.name, scope.env);
  const date = `${task.deadline}（${tag}）`;
  if (workbenchUrl) {
    const prefix = `<div class="normal">任务：#${task.id} `;
    const suffix =
      `</div><div class="${cardClass}">截止日：${date}</div>` +
      `<div class="gray">${product ? `${product} · ` : ""}${hint}</div>`;
    const name = truncateNotificationText(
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
    (product ? `\n> 产品：${product}` : "") +
    `\n> 截止日：<font color="${mdColor}">${date}</font>\n<font color="comment">${hint}</font>`;
  const name = truncateNotificationText(
    safeName,
    notificationByteLimits.text - Buffer.byteLength(prefix + suffix),
  );
  return { type: "markdown", content: prefix + name + suffix };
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
          message: buildTaskRiskReminderMessage(
            {
              id: task.id,
              name: task.name,
              product: task.product,
              deadline: task.deadline,
            },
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
