import { getDepartments, listUsers } from "../api/org.ts";
import type { DepartmentNode, User } from "../core/dto/org.ts";
import { BztError } from "../core/errors.ts";
import type { TaskPolicyMember } from "../domain/task-notify-policy.ts";
import {
  isResponsibleForTask,
  scanTaskInventory,
  type TaskDeadlineScope,
} from "./task-deadline-notify.ts";

export async function loadNotificationDirectory(scope: TaskDeadlineScope) {
  const budgetMs = Math.min(
    300_000,
    Math.max(30_000, scope.settings?.roundBudgetMs ?? 30_000),
  );
  const boundary = {
    signal: scope.signal,
    isAuthorized: scope.isAuthorized,
    roundDeadline: scope.clock() + budgetMs,
  };
  const [directory, departments] = await Promise.all([
    listUsers(scope.client, boundary),
    getDepartments(scope.client, boundary)
      .then((rows) => ({ rows, complete: true }))
      .catch(() => ({ rows: [], complete: false })),
  ]);
  if (directory.truncated || !scope.isAuthorized() || scope.signal?.aborted)
    throw new BztError("ZENTAO_UNAVAILABLE", "无法确认完整的通知接收人目录。");
  return {
    directory: new Map(directory.items.map((item) => [item.account, item])),
    departments: departments.rows,
    departmentDirectoryComplete: departments.complete,
    validDepartments: deptIds(departments.rows),
  };
}

export type NotificationDirectory = Awaited<
  ReturnType<typeof loadNotificationDirectory>
>;

function deptIds(nodes: readonly DepartmentNode[]): Set<number> {
  const result = new Set<number>();
  const pending = [...nodes];
  for (let node = pending.pop(); node; node = pending.pop()) {
    result.add(node.id);
    pending.push(...node.items);
  }
  return result;
}

export async function loadNotificationEvidence(
  scope: TaskDeadlineScope,
  inventoryRead = scanTaskInventory(scope),
) {
  const [directory, inventory] = await Promise.all([
    loadNotificationDirectory(scope),
    inventoryRead,
  ]);
  const membership = (user: User) => ({
    teamKeys: Object.entries(scope.team.teams)
      .filter(([, team]) => team.members.includes(user.account))
      .map(([key]) => key),
    deptIds:
      user.dept && directory.validDepartments.has(user.dept) ? [user.dept] : [],
  });
  const members: (TaskPolicyMember & { taskId?: number })[] = [];
  for (const task of inventory.tasks) {
    const accounts =
      task.mode === "multi"
        ? task.team.map(({ account }) => account)
        : [task.assignedTo];
    for (const account of new Set(accounts)) {
      if (!account || !isResponsibleForTask(task, account)) continue;
      const user = directory.directory.get(account);
      if (!user || user.deleted || user.enabled === false) continue;
      members.push({
        taskId: task.id,
        instanceId: scope.instanceId,
        account,
        assignedTo: account,
        product: task.product,
        module: task.module,
        project: task.project,
        execution: task.execution,
        ...membership(user),
      });
    }
  }
  const assigned = new Set(members.map(({ account }) => account));
  for (const user of directory.directory.values()) {
    if (user.deleted || user.enabled === false || assigned.has(user.account))
      continue;
    members.push({
      instanceId: scope.instanceId,
      account: user.account,
      ...membership(user),
    });
  }
  return { ...directory, inventory, membership, members };
}

export type NotificationEvidence = Awaited<
  ReturnType<typeof loadNotificationEvidence>
>;
