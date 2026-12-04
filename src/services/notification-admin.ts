import { z } from "zod";
import {
  managerScopeRuleSchema,
  taskNotifyPolicySchema,
  type TaskNotifyPolicyConfig,
} from "../core/dto/task-notification.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { assertSafeNotificationData } from "../core/notification-privacy.ts";
import type { NotificationAdminConfigStore } from "../core/store/notification-admin-config-store.ts";
import type { RecipientGrantStore } from "../core/store/recipient-grant-store.ts";
import { wecomUserIdSchema } from "../core/wecom-identity.ts";
import { buildBugAcceptedMessage } from "../domain/bug-feedback.ts";
import {
  matchesTaskScope,
  previewManagerRouting,
} from "../domain/manager-routing.ts";
import {
  resolveTaskPolicy,
  validateTaskPolicyConfig,
  type TaskPolicyMember,
} from "../domain/task-notify-policy.ts";
import type { NotificationEvidence } from "./background-notifications.ts";
import type { createBackgroundCollectorAuth } from "./collector-auth.ts";
import type { NotificationHub } from "./notification-hub.ts";
import {
  batchMatchRecipients,
  type createRecipientAuthorization,
  type RecipientDirectoryEntry,
} from "./recipient-authorization.ts";
import {
  taskDeadlineTimeState,
  type TaskDeadlineScope,
} from "./task-deadline-notify.ts";

export const notificationAdminActions = [
  "state",
  "recipients/match",
  "recipients/confirm",
  "recipients/revoke",
  "manager-scopes",
  "manager-scopes/preview",
  "deadline-remediate",
  "policy",
  "policy/preview",
  "simulate",
  "collector/rotate",
  "collector/revoke",
] as const;
export type NotificationAdminAction = (typeof notificationAdminActions)[number];
const text = z.string().trim().min(1).max(128);
const positive = z.int().positive();
const organizations = z.strictObject({
  account: text,
  realname: text,
  deleted: z.boolean(),
  enabled: z.boolean().optional(),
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
  account: text,
  wecomUserId: wecomUserIdSchema,
  taskNotifyAuthorized: z.boolean(),
  bugNotifyAuthorized: z.boolean(),
  bugMinimalDisclosureApproved: z.boolean(),
  managerNotifyAuthorized: z.boolean(),
  allowedProducts: z.union([z.literal("*"), z.array(positive).max(500)]),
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
  const conflicts = validateTaskPolicyConfig(
    policy.global,
    policy.scopedOverrides,
    members,
  );
  const effective = new Map<string, { time: string; rule: string }>();
  for (const member of members) {
    const rule = policy.scopedOverrides.find(
      (override) =>
        override.instanceId === member.instanceId &&
        override.policy.digestRunAt !== undefined &&
        matchesTaskScope(member, override.scope, member),
    );
    const current = {
      time: rule?.policy.digestRunAt ?? policy.global.digestRunAt,
      rule: rule?.id ?? "global",
    };
    const key = JSON.stringify([member.instanceId, member.account]);
    const before = effective.get(key);
    if (!before) effective.set(key, current);
    else if (
      before.time !== current.time &&
      !conflicts.some(
        ({ ruleIds, field }) =>
          field === "digestRunAt" &&
          ruleIds.includes(before.rule) &&
          ruleIds.includes(current.rule),
      )
    )
      conflicts.push({
        ruleIds: [before.rule, current.rule],
        field: "digestRunAt",
      });
  }
  return conflicts;
}

interface AdminContext {
  readonly scope: TaskDeadlineScope;
  readonly collector?: ReturnType<typeof createBackgroundCollectorAuth>;
  readonly recentCollectorEvents: readonly unknown[];
  readonly recentGaps: readonly { source: string; reasonCode: string }[];
  readonly launches: readonly unknown[];
  readonly readDirectory: () => Promise<readonly RecipientDirectoryEntry[]>;
  readonly evidence: (
    fresh: boolean,
  ) => Promise<NotificationEvidence | undefined>;
  readonly readTask: (id: number) => Promise<TaskDetail>;
  readonly remediate: (requestId: string) => Promise<unknown>;
  readonly simulate: () => Promise<unknown>;
}

export function createNotificationAdmin(options: {
  readonly admins: readonly string[];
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
      scope.signal?.throwIfAborted();
      if (!scope.isAuthorized() || !options.admins.includes(account))
        throw new BztError("PERMISSION_DENIED", "当前账号无权管理通知。");
    };
    assertAdmin();
    assertSafeNotificationData(body, scope.env);
    switch (action) {
      case "state": {
        const policy =
          settings.getPolicy(instanceId) ?? taskNotifyPolicySchema.parse({});
        const evidence = await context.evidence(false);
        assertAdmin();
        return {
          instanceId,
          collector: context.collector?.status() ?? {
            state: "unconfigured",
            scope: { products: [], projects: [] },
          },
          recentCollectorEvents: context.recentCollectorEvents,
          gaps: context.recentGaps,
          grants: grants.list(instanceId),
          managerScopes: settings.listManagerScopes(instanceId),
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
            ),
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
      case "recipients/match":
      case "recipients/confirm": {
        const input = parse(
          matching.extend({
            confirmations: z.array(confirmation).min(1).max(200).optional(),
          }),
          body,
        );
        const users = input.directory ?? (await context.readDirectory());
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
        authorization.confirmRecipientGrants(
          instanceId,
          account,
          input.confirmations,
          users,
          input.candidates,
        );
        return { saved: true };
      }
      case "recipients/revoke": {
        const { account: target } = parse(
          z.strictObject({ account: text }),
          body,
        );
        await authorization.revokeRecipientGrant(instanceId, account, target);
        return { saved: true };
      }
      case "manager-scopes": {
        const input = parse(scopesInput, body);
        if ("rules" in input)
          settings.saveManagerScopes(instanceId, account, input.rules);
        else
          settings.revokeManagerScope(instanceId, account, input.revokeRuleId);
        return {
          saved: true,
          managerScopes: settings.listManagerScopes(instanceId),
        };
      }
      case "manager-scopes/preview": {
        const input = parse(sampleTask, body);
        const task = input.taskId
          ? await context.readTask(input.taskId)
          : input;
        const evidence = await context.evidence(false);
        assertAdmin();
        const assignee =
          task.assignedTo && evidence?.directory.get(task.assignedTo);
        const member = assignee
          ? evidence?.membership(assignee)
          : input.taskId
            ? undefined
            : input;
        return previewManagerRouting(
          { ...task, instanceId },
          settings.listManagerScopes(instanceId),
          member,
        );
      }
      case "deadline-remediate": {
        const { requestId } = parse(z.strictObject({ requestId: text }), body);
        const result = await context.remediate(requestId);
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
        const requiresDirectory = policy.scopedOverrides.some(
          ({ policy }) => policy.digestRunAt !== undefined,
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
              conflicts,
              incomplete,
              departmentUnavailable,
            };
          settings.saveTaskPolicy(instanceId, account, policy);
          return { saved: true, conflicts };
        }
        const people = new Map<
          string,
          {
            account: string;
            digestRunAt: string;
            workdaysOnly: boolean;
            quietHours: readonly string[];
            quietHoursPolicy: string;
            emptyDigestBehavior: string;
            segments: Record<string, number[]>;
            keyEvents: Record<string, boolean>;
          }
        >();
        const tasks = new Map(
          evidence?.inventory.tasks.map((task) => [task.id, task]),
        );
        for (const member of evidence?.members ?? []) {
          const effective = resolveTaskPolicy(
            policy.global,
            policy.scopedOverrides,
            member,
            member,
          );
          const segments: Record<string, number[]> = {
            overdue: [],
            due_today: [],
            due_soon: [],
          };
          const row = people.get(member.account) ?? {
            account: member.account,
            digestRunAt: effective.digestRunAt,
            workdaysOnly: effective.workdaysOnly,
            quietHours: effective.quietHours,
            quietHoursPolicy: effective.quietHoursPolicy,
            emptyDigestBehavior: effective.emptyDigestBehavior,
            segments,
            keyEvents: effective.keyEvents,
          };
          const task = tasks.get(member.taskId);
          if (task) {
            const risk = taskDeadlineTimeState(task, {
              ...scope,
              settings: {
                mode: "dry-run",
                runAt: effective.digestRunAt,
                workdaysOnly: effective.workdaysOnly,
                overdueMaxPerWorkday: 1,
                dueSoonWorkdays: effective.dueSoonWorkdays,
              },
            });
            const segment = row.segments[risk];
            if (segment && !segment.includes(task.id)) segment.push(task.id);
          }
          people.set(member.account, row);
        }
        return {
          conflicts,
          blocked,
          incomplete,
          departmentUnavailable,
          digest: [...people.values()],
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
        if (action === "collector/rotate") await context.collector.rotate();
        else context.collector.revoke();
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
