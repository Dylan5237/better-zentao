import {
  taskNotifyPolicySchema,
  type TaskNotifyPolicy,
  type TaskNotifyPolicyConfig,
  type TaskPolicyOverride,
} from "../core/dto/task-notification.ts";
import {
  matchesTaskScope,
  type TaskScopeMembership,
  type TaskScopeTarget,
} from "./manager-routing.ts";

export type { TaskPolicyOverride };
export const defaultTaskPolicy = taskNotifyPolicySchema.parse({}).global;

export type TaskPolicyMember = TaskScopeTarget &
  TaskScopeMembership & { readonly account: string };
type Scope = TaskPolicyOverride["scope"];
type PolicyFields = TaskPolicyOverride["policy"];

function scopesCanOverlap(a: Scope, b: Scope): boolean {
  if (a.type === "product" && b.type === "product")
    return a.productId === b.productId;
  if (a.type === "project_or_execution" && b.type === "project_or_execution") {
    return (
      (a.projectId !== undefined &&
        (b.executionId !== undefined || a.projectId === b.projectId)) ||
      (a.executionId !== undefined &&
        (b.projectId !== undefined || a.executionId === b.executionId))
    );
  }
  // 产品、执行和成员属性可相交。同一员工也可加入多个团队。
  return true;
}

function fields(policy: PolicyFields): Map<string, unknown> {
  const entries = new Map(
    Object.entries(policy).filter(
      ([key, value]) => key !== "keyEvents" && value !== undefined,
    ),
  );
  for (const [key, value] of Object.entries(policy.keyEvents ?? {}))
    if (value !== undefined) entries.set(`keyEvents.${key}`, value);
  return entries;
}

const personFields = [
  "digestRunAt",
  "workdaysOnly",
  "emptyDigestBehavior",
  "quietHours",
  "quietHoursPolicy",
] as const;

export interface TaskPolicyConflict {
  readonly ruleIds: string[];
  readonly field: string;
  readonly accounts: string[];
  readonly values: Record<string, unknown>;
  readonly reason: string;
}

export function isDigestInQuietHours(
  time: string,
  [start, end]: readonly [string, string],
): boolean {
  return start <= end
    ? time >= start && time < end
    : time >= start || time < end;
}

function applies(override: TaskPolicyOverride, member: TaskPolicyMember) {
  return (
    override.instanceId === member.instanceId &&
    matchesTaskScope(member, override.scope, member)
  );
}

export function summarizeTaskPolicyForMembers(
  config: TaskNotifyPolicyConfig,
  members: readonly TaskPolicyMember[],
) {
  const grouped = new Map<string, TaskPolicyMember[]>();
  for (const member of members) {
    const key = JSON.stringify([member.instanceId, member.account]);
    const group = grouped.get(key) ?? [];
    group.push(member);
    grouped.set(key, group);
  }
  const summaries = [];
  for (const group of grouped.values()) {
    const first = group[0];
    if (!first) continue;
    const conflicts: TaskPolicyConflict[] = [];
    const effective = group.map((member) => {
      const rules = config.scopedOverrides.filter((rule) =>
        applies(rule, member),
      );
      const policy = resolveTaskPolicy(config.global, rules, member, member);
      return { rules, policy };
    });
    const matching = config.scopedOverrides.filter((rule) =>
      group.some((member) => applies(rule, member)),
    );
    const account = first.account;
    for (const [index, a] of matching.entries()) {
      for (const b of matching.slice(index + 1)) {
        if (!group.some((member) => applies(a, member) && applies(b, member)))
          continue;
        const aFields = fields(a.policy);
        for (const [field, value] of fields(b.policy)) {
          if (
            aFields.has(field) &&
            JSON.stringify(aFields.get(field)) !== JSON.stringify(value)
          )
            conflicts.push({
              ruleIds: [a.id, b.id],
              field,
              accounts: [account],
              values: { [a.id]: aFields.get(field), [b.id]: value },
              reason: "同一任务命中配置不同的规则。",
            });
        }
      }
    }
    for (const field of personFields) {
      const values = Object.fromEntries(
        effective.flatMap(({ rules }) => {
          const pairs = rules
            .filter((rule) => rule.policy[field] !== undefined)
            .map((rule) => [rule.id, rule.policy[field]] as const);
          return pairs.length
            ? pairs
            : [["global", config.global[field]] as const];
        }),
      );
      const ruleIds = Object.keys(values);
      if (
        new Set(Object.values(values).map((value) => JSON.stringify(value)))
          .size > 1 &&
        !conflicts.some(
          (conflict) =>
            conflict.field === field &&
            ruleIds.length === conflict.ruleIds.length &&
            ruleIds.every((id) => conflict.ruleIds.includes(id)),
        )
      )
        conflicts.push({
          ruleIds,
          field,
          accounts: [account],
          values,
          reason: "同一员工在不同归属下的人员级策略不一致。",
        });
    }
    for (const { rules, policy } of effective) {
      if (!isDigestInQuietHours(policy.digestRunAt, policy.quietHours))
        continue;
      const relevant = rules.filter(
        ({ policy }) =>
          policy.digestRunAt !== undefined || policy.quietHours !== undefined,
      );
      const values = Object.fromEntries(
        relevant.map((rule) => [
          rule.id,
          {
            digestRunAt: rule.policy.digestRunAt,
            quietHours: rule.policy.quietHours,
          },
        ]),
      );
      conflicts.push({
        ruleIds: [...new Set(["global", ...relevant.map(({ id }) => id)])],
        field: "digestRunAt_quiet_hours",
        accounts: [account],
        values: {
          global: {
            digestRunAt: config.global.digestRunAt,
            quietHours: config.global.quietHours,
          },
          ...values,
        },
        reason: "汇总时点落在生效的静默时段内。",
      });
    }
    const policies = effective.map(({ policy }) => policy);
    const baseline = policies[0] ?? config.global;
    const conflicted = conflicts.length > 0;
    const taskFields = { ...config.global, ...baseline };
    for (const field of [
      "dueSoonWorkdays",
      "keyEvents",
      "ongoingOverdueMode",
      "overdueEveryNWorkdays",
    ] as const) {
      if (
        policies.some(
          (row) =>
            JSON.stringify(row[field]) !== JSON.stringify(baseline[field]),
        )
      )
        Object.assign(taskFields, { [field]: undefined });
    }
    summaries.push({
      account,
      ...taskFields,
      schedule: conflicted ? undefined : baseline,
      conflicted,
      conflicts,
      conflictRuleIds: [
        ...new Set(conflicts.flatMap(({ ruleIds }) => ruleIds)),
      ],
      conflictReasons: [...new Set(conflicts.map(({ reason }) => reason))],
      conflictValues: conflicts.map(({ field, values }) => ({ field, values })),
    });
  }
  return summaries;
}

export function validateTaskPolicyConfig(
  basePolicy: TaskNotifyPolicy,
  overrides: readonly TaskPolicyOverride[],
  members: readonly TaskPolicyMember[] = [],
): TaskPolicyConflict[] {
  const conflicts = new Map<string, TaskPolicyConflict>();
  function add(conflict: TaskPolicyConflict) {
    const key = JSON.stringify([conflict.field, [...conflict.ruleIds].sort()]);
    const previous = conflicts.get(key);
    conflicts.set(
      key,
      previous
        ? {
            ...previous,
            accounts: [
              ...new Set([...previous.accounts, ...conflict.accounts]),
            ].sort(),
          }
        : conflict,
    );
  }
  for (const person of summarizeTaskPolicyForMembers(
    { global: basePolicy, scopedOverrides: [...overrides], enabled: true },
    members,
  ))
    for (const conflict of person.conflicts) add(conflict);
  for (const [index, a] of overrides.entries()) {
    const aFields = fields(a.policy);
    for (const b of overrides.slice(index + 1)) {
      if (a.instanceId !== b.instanceId || !scopesCanOverlap(a.scope, b.scope))
        continue;
      for (const [field, value] of fields(b.policy)) {
        if (
          aFields.has(field) &&
          JSON.stringify(aFields.get(field)) !== JSON.stringify(value)
        )
          add({
            ruleIds: [a.id, b.id],
            field,
            accounts: [],
            values: { [a.id]: aFields.get(field), [b.id]: value },
            reason: "两个可能相交的范围设定了不同的值。",
          });
      }
    }
  }
  for (const rule of [undefined, ...overrides]) {
    const digestRunAt = rule?.policy.digestRunAt ?? basePolicy.digestRunAt;
    const quietHours = rule?.policy.quietHours ?? basePolicy.quietHours;
    if (!isDigestInQuietHours(digestRunAt, quietHours)) continue;
    const values = {
      global: { digestRunAt: basePolicy.digestRunAt, quietHours },
    };
    add({
      ruleIds: rule ? ["global", rule.id] : ["global"],
      field: "digestRunAt_quiet_hours",
      accounts: [
        ...new Set(
          members
            .filter((member) => !rule || applies(rule, member))
            .map(({ account }) => account),
        ),
      ],
      values: rule
        ? { ...values, [rule.id]: { digestRunAt, quietHours } }
        : values,
      reason: "汇总时点落在生效的静默时段内。",
    });
  }
  return [...conflicts.values()];
}

export function resolveTaskPolicy(
  base: TaskNotifyPolicy,
  overrides: readonly TaskPolicyOverride[],
  task: TaskScopeTarget,
  member?: TaskScopeMembership,
): TaskNotifyPolicy {
  return overrides.reduce((policy, override) => {
    if (
      override.instanceId !== task.instanceId ||
      !matchesTaskScope(task, override.scope, member)
    )
      return policy;
    const { keyEvents, ...patch } = override.policy;
    return {
      ...policy,
      ...Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      ),
      keyEvents: {
        ...policy.keyEvents,
        ...Object.fromEntries(
          Object.entries(keyEvents ?? {}).filter(
            ([, value]) => value !== undefined,
          ),
        ),
      },
    };
  }, base);
}
