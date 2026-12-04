import type { ManagerScopeRule } from "../core/dto/task-notification.ts";

export type { ManagerScopeRule };
export interface TaskScopeTarget {
  readonly instanceId: string;
  readonly product?: number | null;
  readonly module?: number | null;
  readonly project?: number | null;
  readonly execution?: number | null;
  readonly assignedTo?: string | null;
}
export interface TaskScopeMembership {
  readonly teamKeys?: readonly string[];
  readonly deptIds?: readonly number[];
}

export function matchesTaskScope(
  task: TaskScopeTarget,
  scope: ManagerScopeRule["scope"],
  member?: TaskScopeMembership,
): boolean {
  switch (scope.type) {
    case "product":
      return task.product === scope.productId;
    case "product_module":
      return task.product === scope.productId && task.module === scope.moduleId;
    case "project_or_execution":
      return (
        (scope.projectId !== undefined && task.project === scope.projectId) ||
        (scope.executionId !== undefined &&
          task.execution === scope.executionId)
      );
    case "employees":
      return scope.accounts.some((account) => account === task.assignedTo);
    case "team_or_department":
      return (
        (scope.teamKeys?.some((key) => member?.teamKeys?.includes(key)) ??
          false) ||
        (scope.deptIds?.some((id) => member?.deptIds?.includes(id)) ?? false)
      );
  }
}

export function resolveExplicitManagers(
  task: TaskScopeTarget,
  rules: readonly ManagerScopeRule[],
  context?: TaskScopeMembership,
) {
  const matched = new Map<string, Set<string>>();
  for (const rule of rules) {
    if (
      !rule.enabled ||
      rule.revokedAt ||
      task.instanceId !== rule.instanceId ||
      !matchesTaskScope(task, rule.scope, context)
    )
      continue;
    const ids = matched.get(rule.managerAccount) ?? new Set<string>();
    ids.add(rule.id);
    matched.set(rule.managerAccount, ids);
  }
  return [...matched].map(([managerAccount, ids]) => ({
    managerAccount,
    matchedRuleIds: [...ids].sort(),
  }));
}

export function previewManagerRouting(
  task: TaskScopeTarget,
  rules: readonly ManagerScopeRule[],
  context?: TaskScopeMembership,
) {
  const managers = resolveExplicitManagers(task, rules, context);
  return { managers, unmatched: managers.length === 0 };
}
