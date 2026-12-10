import {
  recipientGrantAccountSchema,
  recipientGrantProductsSchema,
  wecomOnlyGrantConfirmationSchema,
} from "../core/store/recipient-grant-store.ts";
import { z } from "zod";
import {
  managerScopeRuleSchema,
  taskNotifyPolicySchema,
  type TaskNotifyPolicyConfig,
} from "../core/dto/task-notification.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import type { WecomDirectorySyncResult } from "../core/dto/wecom-directory.ts";
import { BztError } from "../core/errors.ts";
import {
  notificationScenarioSchema,
  notificationStateSchema,
} from "../core/notification-contract.ts";
import type { BugLifecycleNotifyConfig } from "../core/server-config.ts";
import {
  assertSafeNotificationData,
  sanitizeNotificationInlineText,
  sanitizeReviewEvidenceNote,
} from "../core/notification-privacy.ts";
import {
  notificationPilotScopeSchema,
  type NotificationAdminConfigStore,
} from "../core/store/notification-admin-config-store.ts";
import type { RecipientGrantStore } from "../core/store/recipient-grant-store.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import { buildPeopleDirectory } from "./people-directory.ts";
import { readTeamRoleAdmin, saveTeamRoleAdmin } from "./team-role-admin.ts";
import { writeServerEvent } from "../core/logger.ts";
import {
  deadlineChangeRequestId,
  deadlineReviewInput,
  type DeadlineReviewInput,
} from "../core/task-deadline.ts";
import { wecomUserIdSchema } from "../core/wecom-identity.ts";
import {
  buildBugAcceptedMessage,
  extractHistoricalFeedbackHint,
  safeBugTitleForNotification,
} from "../domain/bug-feedback.ts";
import {
  previewManagerRouting,
  taskResponsibleAccounts,
} from "../domain/manager-routing.ts";
import {
  summarizeTaskPolicyForMembers,
  validateTaskPolicyConfig,
  type TaskPolicyMember,
} from "../domain/task-notify-policy.ts";
import type { NotificationEvidence } from "./background-notifications.ts";
import type { createBackgroundCollectorAuth } from "./collector-auth.ts";
import {
  notificationCatalog,
  notificationBugDiagnostics,
  type BugLaunches,
  type ReporterNotifications,
} from "./notification-admin-views.ts";
import type { NotificationHub } from "./notification-hub.ts";
import {
  batchMatchRecipients,
  externalFeedbackPrincipals,
  type createRecipientAuthorization,
  type RecipientDirectoryEntry,
} from "./recipient-authorization.ts";
import {
  previewTaskDigest,
  type TaskDeadlineScope,
} from "./task-deadline-notify.ts";

export const notificationAdminActions = [
  "state",
  "catalog",
  "bugs",
  "bugs/test-title",
  "outbox",
  "outbox/confirm-receipt",
  "outbox/acknowledge-unknown",
  "recipients/match",
  "recipients/wecom-sync",
  "recipients/confirm",
  "recipients/wecom-only/confirm",
  "recipients/revoke",
  "manager-scopes",
  "manager-scopes/preview",
  "pilot-scope",
  "deadline-remediate",
  "deadline-review/resolve",
  "policy",
  "policy/preview",
  "simulate",
  "collector/rotate",
  "collector/revoke",
  "people/roles",
  "people/roles/save",
] as const;
export type NotificationAdminAction = (typeof notificationAdminActions)[number];
const text = z.string().trim().min(1).max(128);
const positive = z.int().positive();
const organizations = z.strictObject({
  account: text,
  realname: text,
  deleted: z.boolean(),
  enabled: z.boolean().optional(),
  deptId: positive.nullable().optional(),
  deptName: text.nullable().optional(),
});
const candidate = z.strictObject({
  userId: wecomUserIdSchema,
  account: text.optional(),
  realname: text,
  enabled: z.boolean().optional(),
  status: z.int().optional(),
});
const matching = z.strictObject({
  directory: z.array(organizations).max(10_000).optional(),
  candidates: z.array(candidate).max(10_000),
});
const confirmation = z.strictObject({
  account: recipientGrantAccountSchema,
  wecomUserId: wecomUserIdSchema,
  resolutionMode: z.enum(["auto", "explicit_homonym"]).optional(),
  taskNotifyAuthorized: z.boolean(),
  bugNotifyAuthorized: z.boolean(),
  bugMinimalDisclosureApproved: z.boolean(),
  managerNotifyAuthorized: z.boolean(),
  taskDeadlineAdjustAuthorized: z.boolean().default(false),
  allowedProducts: recipientGrantProductsSchema,
});
const pilotScopeInput = z.strictObject({
  pilotScope: notificationPilotScopeSchema,
});
const sampleTask = z.strictObject({
  taskId: positive.optional(),
  product: positive.optional(),
  module: positive.optional(),
  project: positive.optional(),
  execution: positive.optional(),
  assignedTo: text.optional(),
  teamKeys: z.array(text).optional(),
  deptIds: z.array(positive).optional(),
});
const scopesInput = z.union([
  z.strictObject({
    rules: z
      .array(
        managerScopeRuleSchema.omit({
          revokedAt: true,
          updatedAt: true,
          updatedBy: true,
        }),
      )
      .min(1)
      .max(100),
  }),
  z.strictObject({ revokeRuleId: text }),
]);
const policyInput = z.strictObject({ policy: taskNotifyPolicySchema });
const noInput = z.strictObject({});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "通知管理请求字段不合法。");
  return result.data;
}

export function taskPolicyConflicts(
  policy: TaskNotifyPolicyConfig,
  members: readonly TaskPolicyMember[],
) {
  return validateTaskPolicyConfig(
    policy.global,
    policy.scopedOverrides,
    members,
  );
}

interface AdminContext {
  readonly scope: TaskDeadlineScope;
  readonly managedAuthorization: boolean;
  readonly collector?: ReturnType<typeof createBackgroundCollectorAuth>;
  readonly recentCollectorEvents: readonly unknown[];
  readonly recentGaps: readonly { source: string; reasonCode: string }[];
  readonly launches: BugLaunches;
  readonly bug: BugLifecycleNotifyConfig;
  readonly bugPreLaunchExcluded: (
    scopeKey: string,
    bugId: number,
  ) => boolean | undefined;
  readonly reportDelivery: (
    productId: number,
    bugId: number,
  ) => ReporterNotifications;
  readonly wecomChannelConfigured: boolean;
  readonly teamConfigPath?: string;
  readonly logSink?: (line: string) => void;
  readonly readWecomDirectory?: () => Promise<WecomDirectorySyncResult>;
  readonly workbenchUrl?: string;
  readonly readDirectory: () => Promise<readonly RecipientDirectoryEntry[]>;
  readonly evidence: (
    fresh: boolean,
  ) => Promise<NotificationEvidence | undefined>;
  readonly readTask: (id: number) => Promise<TaskDetail>;
  readonly remediate: (
    requestId: string,
    recipientKey?: string,
  ) => Promise<unknown>;
  readonly resolveDeadlineReview: (
    input: DeadlineReviewInput,
  ) => Promise<unknown>;
  readonly catalogReader: () => Promise<TaskDeadlineScope>;
  readonly simulate: () => Promise<unknown>;
}

export function createNotificationAdmin(options: {
  readonly admins: readonly string[];
  readonly peopleAdmins: readonly string[];
  readonly settings: NotificationAdminConfigStore;
  readonly grants: RecipientGrantStore;
  readonly authorization: ReturnType<typeof createRecipientAuthorization>;
  readonly hub: NotificationHub;
}) {
  const { settings, grants, hub, authorization } = options;
  return async (
    context: AdminContext,
    action: NotificationAdminAction,
    body: unknown,
  ) => {
    const { scope } = context;
    const { instanceId, account } = scope;
    const assertAdmin = () => {
      if (!options.admins.includes(account))
        throw new BztError("PERMISSION_DENIED", "当前账号无权管理通知。");
      if (!scope.isAuthorized() || scope.signal?.aborted)
        throw new BztError("AUTH_FAILED", "禅道登录会话已失效，请重新登录。");
    };
    const assertPeopleAdmin = () => {
      if (!options.peopleAdmins.includes(account))
        throw new BztError(
          "PERMISSION_DENIED",
          "当前账号无权维护人员角色与别名。",
        );
      if (!scope.isAuthorized() || scope.signal?.aborted)
        throw new BztError("AUTH_FAILED", "禅道登录会话已失效，请重新登录。");
    };
    assertAdmin();
    if (action === "people/roles/save") {
      // revision 是团队配置内容哈希，不是凭据；其余字段仍按自由文本扫描。
      const candidate = z
        .strictObject({
          account: text,
          roles: z.array(text).max(20),
          aliases: z.array(text).max(20),
          revision: text,
        })
        .safeParse(body);
      if (candidate.success)
        assertSafeNotificationData(
          {
            account: candidate.data.account,
            roles: candidate.data.roles,
            aliases: candidate.data.aliases,
          },
          scope.env,
        );
    } else if (action !== "bugs/test-title") {
      assertSafeNotificationData(body, scope.env);
    }
    const capabilities = async () => ({
      collectorConfigured: Boolean(context.collector),
      managedAuthorization: context.managedAuthorization,
      collectorCanRotate: (await context.collector?.canRotate()) ?? false,
      collectorCanRevoke: Boolean(context.collector),
      wecomChannelConfigured: context.wecomChannelConfigured,
      wecomDirectorySyncAvailable:
        context.wecomChannelConfigured && Boolean(context.readWecomDirectory),
      bugReleaseNotifyEnabled: false,
    });
    const managerScopes = () => settings.listManagerScopes(instanceId);
    const ruleDetails = (matchedRuleIds: readonly string[]) => {
      const rules = new Map(managerScopes().map((row) => [row.id, row]));
      return matchedRuleIds.map((id) => ({
        id,
        label: rules.get(id)?.label ?? id,
      }));
    };
    switch (action) {
      case "catalog": {
        const [taskScope, cached] = await Promise.all([
          context.catalogReader(),
          context.evidence(false),
        ]);
        const [result, available] = await Promise.all([
          notificationCatalog(scope, {
            taskScope,
            cachedInventory:
              cached && cached.inventory.gaps.length === 0
                ? cached.inventory
                : undefined,
          }),
          capabilities(),
        ]);
        assertAdmin();
        return { ...result, capabilities: available };
      }
      case "bugs": {
        const result = await notificationBugDiagnostics(
          scope,
          context.bug,
          context.launches,
          grants,
          context.reportDelivery,
          context.bugPreLaunchExcluded,
        );
        assertAdmin();
        return result;
      }
      case "bugs/test-title": {
        const { title, productId, moduleId } = parse(
          z.strictObject({
            title: z.string().trim().min(1).max(1000),
            productId: positive.optional(),
            moduleId: positive.optional(),
          }),
          body,
        );
        const users = await Promise.resolve()
          .then(() => context.readDirectory())
          .catch(() => undefined);
        const directoryAvailable = users !== undefined;
        const bracketedPrefix = /^\s*(?:\[[^\]]+\]|【[^】]+】)/u.test(title);
        assertAdmin();
        const options = {
          title,
          externalPrincipals: externalFeedbackPrincipals(
            grants.list(instanceId),
          ),
          directory: (users ?? []).filter(
            ({ deleted, enabled }) => !deleted && enabled !== false,
          ),
          productName: scope.team.products[String(productId)]?.name,
          moduleName: scope.team.modules[[productId, moduleId].join(":")]?.name,
          isUnsafe: (value: string) =>
            !sanitizeNotificationInlineText(value, 120, scope.env),
        };
        const sanitized = safeBugTitleForNotification(title, options);
        const hint = extractHistoricalFeedbackHint(title, options.directory);
        return {
          completeness: directoryAvailable ? "complete" : "partial",
          directoryAvailable,
          warning: directoryAvailable
            ? null
            : "人员目录读取失败，无法核对标题开头是否为员工姓名；正式发送在目录完整前不会放行。",
          bracketedPrefixUnverified: !directoryAvailable && bracketedPrefix,
          sanitizedTitle: directoryAvailable ? (sanitized?.text ?? null) : null,
          redacted: !directoryAvailable || (sanitized?.redacted ?? true),
          previewMessage: buildBugAcceptedMessage(
            0,
            directoryAvailable ? options : { ...options, title: undefined },
          ),
          titleHint:
            hint.status === "needs_manual_confirm"
              ? (sanitizeNotificationInlineText(
                  hint.candidateText,
                  30,
                  scope.env,
                ) ?? null)
              : null,
          hintWarning:
            hint.status === "needs_manual_confirm"
              ? "标题线索仅供核对，请在禅道补录原生反馈人字段。"
              : null,
        };
      }
      case "outbox":
        return hub.listOutbox(
          instanceId,
          parse(
            z.strictObject({
              state: notificationStateSchema.optional(),
              scenario: notificationScenarioSchema.optional(),
              query: text.optional(),
              limit: z.int().min(1).max(200).optional(),
              offset: z.int().min(0).optional(),
            }),
            body,
          ),
        );
      case "outbox/confirm-receipt":
      case "outbox/acknowledge-unknown": {
        const { outboxId, note } = parse(
          z.strictObject({
            outboxId: positive,
            note: z.string(),
          }),
          body,
        );
        return hub.recordOutboxReview(
          instanceId,
          account,
          outboxId,
          sanitizeReviewEvidenceNote(note, scope.env),
          action === "outbox/confirm-receipt"
            ? "receipt_confirm"
            : "unknown_ack",
        );
      }
      case "people/roles": {
        const input = parse(z.strictObject({ account: text }), body);
        if (!context.teamConfigPath)
          throw new BztError("CONFIG_MISSING", "当前实例未配置团队配置文件。");
        assertPeopleAdmin();
        const view = await readTeamRoleAdmin(
          context.teamConfigPath,
          input.account,
        );
        assertPeopleAdmin();
        return view;
      }
      case "people/roles/save": {
        const input = parse(
          z.strictObject({
            account: text,
            roles: z.array(text).max(20),
            aliases: z.array(text).max(20),
            revision: text,
          }),
          body,
        );
        if (!context.teamConfigPath)
          throw new BztError("CONFIG_MISSING", "当前实例未配置团队配置文件。");
        assertPeopleAdmin();
        const before = await readTeamRoleAdmin(
          context.teamConfigPath,
          input.account,
        );
        // 实际提交前再次复核：等待读取期间可能已被撤权或会话失效。
        assertPeopleAdmin();
        const view = await saveTeamRoleAdmin(
          context.teamConfigPath,
          input,
          scope.env ?? {},
          {
            // 最终提交（rename 覆盖团队配置）前的授权复核。
            authorize: assertPeopleAdmin,
          },
        );
        try {
          writeServerEvent(
            {
              event: "people_roles_save",
              instanceId,
              actorAccount: account,
              targetAccount: input.account,
              beforeRoles: before.roles,
              afterRoles: view.roles,
              beforeAliases: before.aliases,
              afterAliases: view.aliases,
              outcome: "saved",
            },
            context.logSink,
            scope.env,
          );
        } catch {
          // 审计失败不改变已保存结果。
        }
        return view;
      }
      case "state": {
        const policy =
          settings.getPolicy(instanceId) ?? taskNotifyPolicySchema.parse({});
        const [evidence, available] = await Promise.all([
          context.evidence(false),
          capabilities(),
        ]);
        assertAdmin();
        return {
          instanceId,
          capabilities: available,
          canManagePeople: options.peopleAdmins.includes(account),
          collector: context.collector?.status() ?? {
            state: "unconfigured",
            scope: { products: [], projects: [] },
          },
          recentCollectorEvents: context.recentCollectorEvents,
          gaps: context.recentGaps,
          grants: grants.list(instanceId),
          people: buildPeopleDirectory(scope.team, grants.list(instanceId)),
          managerScopes: settings.listManagerScopes(instanceId),
          pilotScope: settings.getPilotScope(instanceId),
          policy,
          conflicts: taskPolicyConflicts(policy, evidence?.members ?? []),
          directoryChecked: evidence?.inventory.completeness === "complete",
          deadlineRemediation: hub
            .listDeadlineNotificationsForRemediation(instanceId)
            .filter(({ state }) =>
              [
                "unrouted",
                "mapping_missing",
                "unauthorized",
                "failed",
                "unknown",
              ].includes(state),
            )
            .map((row) => ({
              ...row,
              matchedRules: ruleDetails(row.matchedRuleIds),
            })),
          bugLaunches: context.launches,
          bugSample: buildBugAcceptedMessage(100, {
            productName: "示例产品",
            title: "筛选条件未应用",
          }).content,
          releaseDisabled: true,
          outbox: hub.summary(instanceId),
          audit: grants.audit(instanceId).slice(-50).reverse(),
        };
      }
      case "recipients/wecom-sync": {
        parse(noInput, body);
        if (!context.wecomChannelConfigured || !context.readWecomDirectory)
          throw new BztError(
            "CONFIG_MISSING",
            "当前实例尚未配置企微应用目录同步。",
          );
        const [synced, users] = await Promise.all([
          context.readWecomDirectory(),
          context.readDirectory(),
        ]);
        assertAdmin();
        if (!synced.ok) {
          return {
            ok: false as const,
            reasonCode: synced.reasonCode,
            retryable: synced.retryable,
          };
        }
        const candidates: Array<z.infer<typeof candidate>> = [];
        let filteredCount = 0;
        for (const member of synced.candidates) {
          const checked = candidate.safeParse({
            userId: member.userId,
            realname: member.realname,
            enabled: member.enabled,
            ...(member.status !== undefined ? { status: member.status } : {}),
          });
          if (checked.success) candidates.push(checked.data);
          else filteredCount += 1;
        }
        const gaps =
          filteredCount > 0
            ? [
                ...synced.gaps,
                {
                  source: "user_list" as const,
                  reasonCode: "invalid_candidate_filtered" as const,
                },
              ]
            : synced.gaps;
        return {
          ok: true as const,
          completeness: gaps.length
            ? ("partial" as const)
            : synced.completeness,
          gaps,
          departments: synced.departments,
          candidates,
          matches: batchMatchRecipients(
            users,
            candidates,
            grants.list(instanceId),
          ),
        };
      }
      case "recipients/match":
      case "recipients/confirm": {
        const input = parse(
          matching.extend({
            confirmations: z.array(z.unknown()).min(1).max(200).optional(),
          }),
          body,
        );
        const users =
          action === "recipients/match" && input.directory
            ? input.directory
            : await context.readDirectory();
        assertAdmin();
        if (action === "recipients/match")
          return {
            matches: batchMatchRecipients(
              users,
              input.candidates,
              grants.list(instanceId),
            ),
          };
        if (!input.confirmations)
          throw new BztError("INVALID_INPUT", "请选择要确认的接收者。");
        const rows = input.confirmations.map((row) =>
          confirmation.safeParse(row),
        );
        const outcome = authorization.confirmRecipientGrants(
          instanceId,
          account,
          rows.flatMap((row) => (row.success ? [row.data] : [])),
          users,
          input.candidates,
        );
        const receipts = outcome.results.values();
        const rowIdentity = z.object({
          account: recipientGrantAccountSchema.catch(""),
          wecomUserId: wecomUserIdSchema.catch(""),
        });
        const results = input.confirmations.map((raw, index) => {
          if (rows[index]?.success) {
            const receipt = receipts.next().value;
            if (receipt) return receipt;
          }
          const identity = rowIdentity.safeParse(raw);
          return {
            account: identity.data?.account ?? "",
            wecomUserId: identity.data?.wecomUserId ?? "",
            status: "failed" as const,
            reasonCode: "invalid_grant_payload",
          };
        });
        return {
          ...outcome,
          summary: {
            ...outcome.summary,
            total: results.length,
            failed: results.length - outcome.summary.succeeded,
          },
          results,
        };
      }
      case "recipients/wecom-only/confirm": {
        if (!context.managedAuthorization)
          throw new BztError(
            "RULE_VIOLATION",
            "纯企微反馈主体仅支持托管采集实例。",
            {
              reasonCode: "managed_collector_required",
            },
          );
        const { candidates, confirmations } = parse(
          z.strictObject({
            candidates: matching.shape.candidates,
            confirmations: z
              .array(wecomOnlyGrantConfirmationSchema)
              .min(1)
              .max(200),
          }),
          body,
        );
        const users = await context.readDirectory();
        assertAdmin();
        return authorization.confirmWecomOnlyGrants(
          instanceId,
          account,
          confirmations,
          users,
          candidates,
        );
      }
      case "recipients/revoke": {
        const { account: target } = parse(
          z.strictObject({
            account: z.string().trim().pipe(recipientGrantAccountSchema),
          }),
          body,
        );
        await authorization.revokeRecipientGrant(instanceId, account, target);
        return { saved: true };
      }
      case "manager-scopes": {
        const input = parse(scopesInput, body);
        if ("rules" in input) {
          if (
            input.rules.some(({ managerAccount }) =>
              isWecomOnlyPrincipalKey(managerAccount),
            )
          )
            throw new BztError("INVALID_INPUT", "主管必须使用禅道账号。");
          settings.saveManagerScopes(instanceId, account, input.rules);
        } else
          settings.revokeManagerScope(instanceId, account, input.revokeRuleId);
        return {
          saved: true,
          managerScopes: settings.listManagerScopes(instanceId),
        };
      }
      case "pilot-scope": {
        const { pilotScope } = parse(pilotScopeInput, body);
        const normalized = {
          enabled: pilotScope.enabled,
          accounts: [...new Set(pilotScope.accounts)],
          products: [...new Set(pilotScope.products)].sort((a, b) => a - b),
          includeParentTasks: pilotScope.includeParentTasks,
          ...(typeof pilotScope.maxSendCount === "number"
            ? { maxSendCount: pilotScope.maxSendCount }
            : {}),
        };
        settings.savePilotScope(instanceId, account, normalized);
        return {
          saved: true,
          pilotScope: settings.getPilotScope(instanceId),
        };
      }
      case "manager-scopes/preview": {
        const input = parse(sampleTask, body);
        const detail = input.taskId
          ? await context.readTask(input.taskId)
          : undefined;
        const task = detail ?? input;
        const evidence = detail ? await context.evidence(true) : undefined;
        assertAdmin();
        const responsibleAccounts = detail
          ? taskResponsibleAccounts(
              detail,
              detail.isParent || detail.children.length > 0,
            )
          : undefined;
        const member = responsibleAccounts
          ? {
              teamKeys: Object.entries(scope.team.teams)
                .filter(([, team]) =>
                  team.members.some((account) =>
                    responsibleAccounts.includes(account),
                  ),
                )
                .map(([key]) => key),
              deptIds: responsibleAccounts.flatMap((account) => {
                const person = evidence?.directory.get(account);
                return evidence?.departmentDirectoryComplete &&
                  person &&
                  !person.deleted &&
                  person.enabled !== false
                  ? (evidence.membership(person).deptIds ?? [])
                  : [];
              }),
            }
          : input;
        const rules = managerScopes();
        const incompleteDepartments = Boolean(
          input.taskId && !evidence?.departmentDirectoryComplete,
        );
        const routes = previewManagerRouting(
          { ...task, instanceId, responsibleAccounts },
          rules,
          member,
        );
        return {
          ...routes,
          completeness: incompleteDepartments ? "partial" : "complete",
          gaps: incompleteDepartments
            ? ["部门目录暂不可用，试算缺少任务负责人的部门归属。"]
            : [],
          managers: routes.managers.map((row) => {
            const grant = grants.get(instanceId, row.managerAccount);
            const product = task.product;
            const productAllowed =
              typeof product === "number" &&
              (grant?.allowedProducts === "*" ||
                (grant?.allowedProducts.includes(product) ?? false));
            return {
              ...row,
              matchedRules: ruleDetails(row.matchedRuleIds),
              grantStatus: grant?.mappingStatus ?? "missing",
              scenarioAuthorized: grant?.managerNotifyAuthorized ?? false,
              productAllowed,
            };
          }),
        };
      }
      case "deadline-review/resolve":
        return context.resolveDeadlineReview(parse(deadlineReviewInput, body));
      case "deadline-remediate": {
        const { requestId, recipientKey } = parse(
          z.strictObject({
            requestId: deadlineChangeRequestId,
            recipientKey: text.optional(),
          }),
          body,
        );
        const result = await context.remediate(requestId, recipientKey);
        assertAdmin();
        settings.audit(instanceId, account, "deadline_remediate", requestId);
        return result;
      }
      case "policy":
      case "policy/preview": {
        const { policy } = parse(policyInput, body);
        if (policy.scopedOverrides.some((row) => row.instanceId !== instanceId))
          throw new BztError("PERMISSION_DENIED", "策略覆盖超出当前实例。");
        const evidence = await context.evidence(true);
        assertAdmin();
        const conflicts = taskPolicyConflicts(policy, evidence?.members ?? []);
        const requiresDirectory = policy.scopedOverrides.some(({ policy }) =>
          [
            "digestRunAt",
            "workdaysOnly",
            "emptyDigestBehavior",
            "quietHours",
            "quietHoursPolicy",
          ].some((field) => Object.hasOwn(policy, field)),
        );
        const incomplete = evidence?.inventory.completeness !== "complete";
        const departmentUnavailable =
          policy.scopedOverrides.some(
            ({ scope }) =>
              scope.type === "team_or_department" && scope.deptIds?.length,
          ) && evidence?.departmentDirectoryComplete !== true;
        const blocked =
          policy.enabled &&
          (conflicts.length > 0 ||
            (requiresDirectory && incomplete) ||
            departmentUnavailable);
        if (action === "policy") {
          if (blocked)
            return {
              saved: false,
              blocked: true,
              conflicts,
              incomplete,
              departmentUnavailable,
            };
          settings.saveTaskPolicy(instanceId, account, policy);
          return { saved: true, conflicts };
        }
        const members = evidence?.members ?? [];
        const tasksById = new Map(
          evidence?.inventory.tasks.map((task) => [task.id, task]),
        );
        const people = summarizeTaskPolicyForMembers(policy, members).map(
          ({ account, schedule, ...summary }) => {
            const personMembers = members.filter(
              (row) => row.account === account,
            );
            const tasks = [
              ...new Set(personMembers.map(({ taskId }) => taskId)),
            ].flatMap((id) => {
              const task = id === undefined ? undefined : tasksById.get(id);
              return task ? [task] : [];
            });
            const preview =
              schedule &&
              previewTaskDigest(
                {
                  ...scope,
                  account,
                  membership: personMembers[0],
                  notificationPolicy: policy,
                },
                tasks,
                context.workbenchUrl,
              );
            return {
              account,
              ...summary,
              digestRunAt: schedule?.digestRunAt ?? null,
              workdaysOnly: schedule?.workdaysOnly ?? null,
              quietHours: schedule?.quietHours ?? null,
              quietHoursPolicy: schedule?.quietHoursPolicy ?? null,
              emptyDigestBehavior: schedule?.emptyDigestBehavior ?? null,
              ...preview,
            };
          },
        );
        return {
          conflicts,
          blocked,
          incomplete,
          departmentUnavailable,
          digest: people,
          global: policy.global,
        };
      }
      case "simulate":
        parse(noInput, body);
        return context.simulate();
      case "collector/rotate":
      case "collector/revoke": {
        parse(noInput, body);
        if (!context.collector)
          throw new BztError("CONFIG_MISSING", "当前实例尚未配置采集。");
        if (action === "collector/rotate") {
          if (!(await context.collector.canRotate()))
            throw new BztError(
              "PERMISSION_DENIED",
              "当前采集凭据模式不支持轮换。",
            );
          assertAdmin();
          await context.collector.rotate();
        } else context.collector.revoke();
        assertAdmin();
        settings.audit(
          instanceId,
          account,
          action === "collector/rotate"
            ? "collector_rotate"
            : "collector_revoke",
          "collector",
        );
        return { collector: context.collector.status() };
      }
    }
  };
}
