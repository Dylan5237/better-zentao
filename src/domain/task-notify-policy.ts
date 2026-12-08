import {
  taskNotifyPolicySchema,
  type TaskNotifyPolicy,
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

export function validateTaskPolicyConfig(
  _basePolicy: TaskNotifyPolicy,
  overrides: readonly TaskPolicyOverride[],
  memberDirectory: readonly TaskPolicyMember[] = [],
): { ruleIds: [string, string]; field: string }[] {
  const conflicts: { ruleIds: [string, string]; field: string }[] = [];
  for (const [index, a] of overrides.entries()) {
    const aFields = fields(a.policy);
    for (const b of overrides.slice(index + 1)) {
      if (a.instanceId !== b.instanceId) continue;
      const overlaps = scopesCanOverlap(a.scope, b.scope);
      const aMembers = new Set(
        memberDirectory
          .filter(
            (member) =>
              member.instanceId === a.instanceId &&
              matchesTaskScope(member, a.scope, member),
          )
          .map(({ account }) => account),
      );
      const sameEmployee = memberDirectory.some(
        (member) =>
          member.instanceId === b.instanceId &&
          aMembers.has(member.account) &&
          matchesTaskScope(member, b.scope, member),
      );
      for (const [field, value] of fields(b.policy)) {
        if (
          (overlaps || (field === "digestRunAt" && sameEmployee)) &&
          aFields.has(field) &&
          JSON.stringify(aFields.get(field)) !== JSON.stringify(value)
        )
          conflicts.push({ ruleIds: [a.id, b.id], field });
      }
    }
  }
  return conflicts;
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
