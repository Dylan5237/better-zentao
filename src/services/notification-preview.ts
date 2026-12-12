import { listProductBugsForPreview } from "../api/bug.ts";
import { getCapability } from "../api/capabilities.ts";
import { listUsers } from "../api/org.ts";
import { listProductReleases } from "../api/release.ts";
import { formatLocalDate } from "../core/calendar.ts";
import type { BugPreviewRow } from "../core/dto/bug.ts";
import type { ReleaseDetail } from "../core/dto/release.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { sanitizeNotificationInlineText } from "../core/notification-privacy.ts";
import type { BugLifecycleNotifyConfig } from "../core/server-config.ts";
import type { RecipientGrant } from "../core/store/recipient-grant-store.ts";
import type { WecomIdentityResolver } from "../core/wecom-identity.ts";
import {
  buildBugAcceptedMessage,
  buildBugReleasedMessage,
  extractHistoricalFeedbackHint,
  isFormallyPublishedRelease,
  resolveBugFeedbackReporter,
  resolveBugFeedbackReporters,
  type FeedbackDirectoryEntry,
} from "../domain/bug-feedback.ts";
import {
  previewManagerRouting,
  type ManagerScopeRule,
} from "../domain/manager-routing.ts";
import {
  previewTaskDeadlineMessage,
  previewTaskDigest,
  summarizeTaskPreview,
  taskPreviewScope,
  safeTaskNotificationText,
  scanResponsibleTasks,
  taskDeadlineTimeState,
  type TaskDeadlineScope,
  type TaskScan,
} from "./task-deadline-notify.ts";

interface PreviewOptions {
  readonly bug: BugLifecycleNotifyConfig;
  readonly admin: boolean;
  readonly pilotAccount: boolean;
  readonly taskDiscoveryAllowed: boolean;
  readonly grant?: RecipientGrant;
  readonly collectorState?: string;
  readonly identities: WecomIdentityResolver;
  readonly adjustEnabled: boolean;
  readonly canAdjust: (task: TaskDetail) => boolean;
  readonly workbenchUrl?: string;
  readonly managerScopes?: readonly ManagerScopeRule[];
  readonly onScan?: (scan: TaskScan) => void;
}

async function previewTasks(scope: TaskDeadlineScope, options: PreviewOptions) {
  const grant = options.grant;
  const identityApproved =
    options.identities.resolve(scope.instanceId, scope.account).status ===
    "approved";
  const statusNote = options.admin
    ? undefined
    : !options.pilotAccount
      ? "当前账号不在本轮通知试点内。"
      : !options.taskDiscoveryAllowed ||
          !identityApproved ||
          (grant && grant.matchState !== "matched")
        ? "当前没有适用于本轮产品的任务提醒接收授权。"
        : undefined;
  // 试点外不扫描、不复用上次清单，也不把无权预览显示为零风险。
  const scan: TaskScan = statusNote
    ? { tasks: [], gaps: [], completeness: "complete" }
    : await scanResponsibleTasks(scope);
  if (!statusNote && !scope.inventory) options.onScan?.(scan);
  const deliverableTask = (task: TaskDetail) =>
    options.admin ||
    (identityApproved &&
      (!grant ||
        (grant.mappingStatus === "approved" &&
          grant.matchState === "matched" &&
          grant.taskNotifyAuthorized &&
          (grant.allowedProducts === "*" ||
            (typeof task.product === "number" &&
              grant.allowedProducts.includes(task.product))))));
  const tasks = scan.tasks.filter(deliverableTask);
  const personalPolicy = summarizeTaskPreview(scope, tasks);
  const summary = {
    total: tasks.length,
    overdue: 0,
    dueToday: 0,
    dueSoon: 0,
    normal: 0,
    unscheduled: 0,
  };
  const items = tasks
    .sort((a, b) => a.id - b.id)
    .map((task) => {
      const taskScope = taskPreviewScope(scope, task);
      const timeState = taskDeadlineTimeState(task, taskScope);
      if (timeState === "overdue") summary.overdue++;
      else if (timeState === "due_today") summary.dueToday++;
      else if (timeState === "due_soon") summary.dueSoon++;
      else if (timeState === "unscheduled") summary.unscheduled++;
      else summary.normal++;
      const routes = previewManagerRouting(
        { ...task, instanceId: scope.instanceId },
        options.managerScopes ?? [],
        {
          teamKeys: Object.entries(scope.team.teams)
            .filter(
              ([, team]) =>
                task.assignedTo != null &&
                team.members.includes(task.assignedTo),
            )
            .map(([key]) => key),
          deptIds: scope.membership?.deptIds,
        },
      );
      const manager = routes.managers[0]?.managerAccount ?? null;
      const managerReasonCode = !manager
        ? "manager_not_configured"
        : options.identities.resolve(scope.instanceId, manager).status !==
            "approved"
          ? "manager_mapping_missing"
          : "manager_authorization_unverified";
      const rawProductName =
        task.product != null
          ? scope.team.products[String(task.product)]?.name
          : undefined;
      const rawModuleName =
        task.product != null && task.module != null
          ? scope.team.modules[`${task.product}:${task.module}`]?.name
          : undefined;
      return {
        id: task.id,
        name: safeTaskNotificationText(task.name, scope.env),
        product: task.product ?? null,
        module: task.module ?? null,
        productName: rawProductName
          ? safeTaskNotificationText(rawProductName, scope.env)
          : null,
        moduleName: rawModuleName
          ? safeTaskNotificationText(rawModuleName, scope.env)
          : null,
        status: task.status,
        deadline: task.deadline,
        timeState,
        canAdjust: options.canAdjust(task),
        isMultiPerson:
          task.mode === "multi" ||
          task.mode === "linear" ||
          task.team.length > 0,
        managerAccount: manager
          ? safeTaskNotificationText(manager, scope.env)
          : null,
        managerReasonCode,
        managers: routes.managers.map(({ managerAccount, matchedRuleIds }) => ({
          managerAccount: safeTaskNotificationText(managerAccount, scope.env),
          matchedRuleIds,
        })),
        previewMessage: previewTaskDeadlineMessage(
          task,
          taskScope,
          options.workbenchUrl,
        ),
      };
    });
  const mode = scope.settings?.mode ?? "off";
  return {
    mode,
    statusNote,
    adjustEnabled: options.adjustEnabled,
    writeAvailable:
      options.adjustEnabled &&
      getCapability("task.deadline.update").state === "verified",
    mappingStatus: options.identities.resolve(scope.instanceId, scope.account)
      .status,
    completeness: scan.completeness,
    gaps: scan.gaps,
    summary,
    items,
    digest:
      statusNote || personalPolicy?.conflicted
        ? undefined
        : previewTaskDigest(scope, tasks, options.workbenchUrl),
    personalPolicy,
  };
}

function projectProduct(
  scope: TaskDeadlineScope,
  identities: WecomIdentityResolver,
  productId: number,
  rows: readonly BugPreviewRow[],
  releases: readonly ReleaseDetail[],
  directory: readonly FeedbackDirectoryEntry[],
) {
  const configuredName = scope.team.products[String(productId)]?.name;
  const bugs = rows.filter(({ deleted }) => !deleted);
  const today = formatLocalDate(scope.clock(), scope.timezone);
  const normalReleases = releases.filter((release) =>
    isFormallyPublishedRelease(release, today),
  );
  const hints = bugs.map((bug) => {
    const reporter = resolveBugFeedbackReporter(bug.feedbackBy, directory);
    const hint = extractHistoricalFeedbackHint(bug.title ?? "", directory);
    const hintReporter =
      hint.status === "needs_manual_confirm"
        ? resolveBugFeedbackReporter(hint.candidateText, directory)
        : undefined;
    // 即使标题带显式标记，也只显示已在本人可读目录中核对的候选。
    const hintCandidate =
      hint.status === "needs_manual_confirm" &&
      hintReporter?.status === "resolved" &&
      safeTaskNotificationText(hint.candidateText, scope.env) ===
        hint.candidateText
        ? hint.candidateText
        : null;
    const account = reporter.status === "resolved" ? reporter.account : null;
    const mappingAccount =
      account ??
      (hintCandidate && hintReporter?.status === "resolved"
        ? hintReporter.account
        : null);
    return {
      bugId: bug.id,
      status: ["active", "resolved", "closed"].includes(bug.status)
        ? bug.status
        : "unknown",
      hasStructuredFeedback: Boolean(bug.feedbackBy?.trim()),
      hintCandidate,
      feedbackAccount: account
        ? safeTaskNotificationText(account, scope.env)
        : null,
      mappingStatus: mappingAccount
        ? identities.resolve(scope.instanceId, mappingAccount).status
        : ("missing" as const),
    };
  });
  const confirmRank = (hint: (typeof hints)[number]) =>
    Number(hint.status === "closed") * 2 +
    Number(!hint.hintCandidate || Boolean(hint.feedbackAccount));
  const sample = bugs[0];
  const moduleId = sample?.module;
  const messageContext = {
    productName: configuredName,
    moduleName:
      moduleId == null
        ? undefined
        : scope.team.modules[`${productId}:${moduleId}`]?.name,
    title: sample?.title,
    directory,
    isUnsafe: (text: string) =>
      sanitizeNotificationInlineText(text, 120, scope.env) === undefined,
  };
  return {
    productId,
    productName: configuredName
      ? safeTaskNotificationText(configuredName, scope.env)
      : null,
    totalBugs: bugs.length,
    activeBugs: bugs.filter(({ status }) => status === "active").length,
    resolvedBugs: bugs.filter(({ status }) => status === "resolved").length,
    closedBugs: bugs.filter(({ status }) => status === "closed").length,
    structuredFeedbackCount: hints.filter(
      ({ hasStructuredFeedback }) => hasStructuredFeedback,
    ).length,
    structuredResolvedCount: hints.filter(
      ({ feedbackAccount }) => feedbackAccount !== null,
    ).length,
    titleHintCount: hints.filter(({ hintCandidate }) => hintCandidate !== null)
      .length,
    missingFeedbackCount: hints.filter(
      ({ hasStructuredFeedback }) => !hasStructuredFeedback,
    ).length,
    normalReleaseCount: normalReleases.length,
    totalReleases: releases.length,
    sampleAcceptedMessage: sample
      ? buildBugAcceptedMessage(sample.id, messageContext).content
      : null,
    sampleReleasedMessage: sample
      ? buildBugReleasedMessage(
          sample.id,
          normalReleases[0]?.name ?? "示例版本",
          messageContext,
        ).content
      : null,
    manualConfirmHints: hints
      .filter(
        ({ hintCandidate, hasStructuredFeedback }) =>
          hintCandidate || hasStructuredFeedback,
      )
      .sort((a, b) => confirmRank(a) - confirmRank(b) || a.bugId - b.bugId)
      .slice(0, 30),
  };
}

async function previewBugs(scope: TaskDeadlineScope, options: PreviewOptions) {
  const { bug, identities } = options;
  // 预览与正式派发同一边界：试点启用时只读取试点产品。
  const products =
    bug.mode === "off"
      ? []
      : [...new Set(bug.products)].filter(
          (id) => scope.includesProduct?.(id) !== false,
        );
  const scannerAllowed =
    bug.mode !== "off" &&
    (bug.scannerAccounts?.includes(scope.account) ?? true);
  const productsPreview: ReturnType<typeof projectProduct>[] = [];
  const gaps: { source: string; reason: string }[] = [];
  const boundary = {
    signal: scope.signal,
    isAuthorized: scope.isAuthorized,
    roundDeadline: scope.clock() + 30_000,
  };
  let directory: readonly FeedbackDirectoryEntry[] = [];
  if (products.length > 0) {
    try {
      const users = await listUsers(scope.client, boundary);
      if (users.truncated)
        throw new BztError("ZENTAO_SCHEMA_MISMATCH", "用户目录不完整。");
      directory = users.items.filter(({ deleted }) => !deleted);
    } catch {
      gaps.push({ source: "users", reason: "本人会话未能完整读取用户目录。" });
    }
  }
  for (const productId of products) {
    let bugs;
    try {
      bugs = await listProductBugsForPreview(scope.client, productId, boundary);
      if (bugs.truncated || bugs.productMismatch)
        throw new BztError("ZENTAO_SCHEMA_MISMATCH", "Bug 列表不完整。");
    } catch {
      gaps.push({
        source: `bugs:${productId}`,
        reason: "本人会话未能完整读取该产品的 Bug。",
      });
      continue;
    }
    let releases: readonly ReleaseDetail[] = [];
    try {
      const listed = await listProductReleases(
        scope.client,
        productId,
        boundary,
      );
      if (listed.truncated)
        throw new BztError("ZENTAO_SCHEMA_MISMATCH", "发布列表不完整。");
      releases = listed.items;
    } catch {
      gaps.push({
        source: `releases:${productId}`,
        reason: "本人会话未能完整读取该产品的发布。",
      });
    }
    productsPreview.push(
      projectProduct(
        scope,
        identities,
        productId,
        bugs.items,
        releases,
        directory,
      ),
    );
  }
  return {
    mode: bug.mode,
    products,
    scannerAllowed,
    mappingStatus: identities.resolve(scope.instanceId, scope.account).status,
    completeness: gaps.length ? ("partial" as const) : ("complete" as const),
    gaps,
    productsPreview,
  };
}

async function previewPersonalBugs(
  scope: TaskDeadlineScope,
  options: PreviewOptions,
) {
  const { bug, grant, identities } = options;
  const mappingStatus = grant?.mappingStatus ?? "missing";
  const base = { mode: bug.mode, mappingStatus };
  const gaps: { source: string; reason: string }[] = [];
  const items: {
    bugId: number;
    productId: number;
    status: string;
    previewMessage: ReturnType<typeof buildBugAcceptedMessage>;
  }[] = [];
  const grantedProducts =
    bug.mode === "off"
      ? []
      : bug.products.filter(
          (id) =>
            grant?.allowedProducts === "*" ||
            grant?.allowedProducts.includes(id),
        );
  // 预览与正式派发同一边界：试点启用时只读取试点产品。
  const products = grantedProducts.filter(
    (id) => scope.includesProduct?.(id) !== false,
  );
  if (
    bug.mode === "off" ||
    !options.pilotAccount ||
    mappingStatus !== "approved" ||
    grant?.matchState !== "matched" ||
    identities.resolve(scope.instanceId, scope.account).status !== "approved" ||
    !grant.bugNotifyAuthorized ||
    !grant.bugMinimalDisclosureApproved ||
    !products.length
  )
    return {
      ...base,
      items,
      completeness: "complete" as const,
      gaps,
      statusNote:
        bug.mode === "off"
          ? "当前未启用 Bug 受理通知。"
          : mappingStatus === "revoked"
            ? "你的接收授权已撤销。"
            : !options.pilotAccount
              ? "当前账号不在本轮通知试点内。"
              : grantedProducts.length > 0 && !products.length
                ? "当前产品范围不在本轮通知试点内。"
                : "当前没有可用于个人预览的 Bug 通知授权。",
    };
  const boundary = {
    signal: scope.signal,
    isAuthorized: scope.isAuthorized,
    roundDeadline: scope.clock() + 30_000,
  };
  let directory: readonly FeedbackDirectoryEntry[];
  try {
    const users = await listUsers(scope.client, boundary);
    if (users.truncated)
      throw new BztError("ZENTAO_UNAVAILABLE", "目录不完整。");
    directory = users.items.filter(
      (user) => !user.deleted && user.enabled !== false,
    );
  } catch {
    return {
      ...base,
      items,
      completeness: "partial" as const,
      gaps: [{ source: "users", reason: "本人会话无法核对反馈人身份。" }],
    };
  }
  for (const productId of new Set(products)) {
    try {
      const bugs = await listProductBugsForPreview(
        scope.client,
        productId,
        boundary,
      );
      if (bugs.truncated || bugs.productMismatch)
        throw new BztError("ZENTAO_UNAVAILABLE", "Bug 列表不完整。");
      for (const row of bugs.items) {
        if (
          row.deleted ||
          !resolveBugFeedbackReporters(row.feedbackBy, directory).resolved.some(
            ({ account }) => account === scope.account,
          )
        )
          continue;
        items.push({
          bugId: row.id,
          productId,
          status: ["active", "resolved", "closed"].includes(row.status)
            ? row.status
            : "unknown",
          previewMessage: buildBugAcceptedMessage(row.id, {
            title: row.title,
            directory,
            productName: scope.team.products[String(productId)]?.name,
            moduleName: scope.team.modules[`${productId}:${row.module}`]?.name,
            isUnsafe: (text) =>
              sanitizeNotificationInlineText(text, 120, scope.env) ===
              undefined,
          }),
        });
      }
    } catch {
      gaps.push({
        source: `bugs:${productId}`,
        reason: "本人会话无法完整读取授权产品的 Bug。",
      });
    }
  }
  return {
    ...base,
    items,
    gaps,
    completeness: gaps.length ? ("partial" as const) : ("complete" as const),
  };
}

export async function buildNotificationPreview(
  scope: TaskDeadlineScope,
  options: PreviewOptions,
) {
  const [taskDeadline, bugLifecycle] = await Promise.all([
    previewTasks(scope, options),
    options.admin
      ? previewBugs(scope, options)
      : previewPersonalBugs(scope, options),
  ]);
  const { personalPolicy, ...taskPreview } = taskDeadline;
  return {
    personalPolicy,
    sessionBoundaryNote:
      options.collectorState === "ready"
        ? "后台采集已就绪，巡检与通知投递不依赖员工保持登录。个人预览和禅道任务改期写入需要本人有效工作台会话。"
        : options.collectorState
          ? "此实例已配置托管采集。后台巡检与通知投递等待采集就绪。个人预览和禅道任务改期写入需要本人有效工作台会话。"
          : "此实例使用旧版会话模式，巡检与通知投递依赖有效工作台会话。",
    taskDeadline: taskPreview,
    bugLifecycle,
  };
}
