import { z } from "zod";
import {
  taskActionAccountsDto,
  taskDetailWithActors,
  taskDetailDtoFor,
  taskDtoFor,
  type Task,
  type TaskDetail,
} from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { clientSchema, getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

const taskPage = clientSchema((timezone) =>
  pageSchema("tasks", taskDtoFor(timezone)),
);
const taskDetail = clientSchema(taskDetailDtoFor);

export function getTaskActionAccounts(
  client: ZentaoReadClient,
  taskId: number,
  boundary?: TaskReadBoundary,
) {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v2/task/view",
      query: { taskID: taskId },
      objectId: taskId,
      signal: boundary?.signal,
      isAuthorized: boundary?.isAuthorized,
      roundDeadline: boundary?.roundDeadline,
      schemaFields: ["task", "actions"],
    },
    taskActionAccountsDto,
  );
}

/** docs/06。v1 将作者替换为显示名，仅对需要归属的改期或备注动作核实账号。 */
export async function verifiedTaskActions(
  client: ZentaoReadClient,
  task: TaskDetail,
  boundary: TaskReadBoundary,
  after: number,
  kind: "deadline" | "comment" = "deadline",
) {
  const pending = task.actions.filter(
    (item) =>
      item.id > after &&
      (kind === "comment"
        ? item.action === "commented"
        : item.deadlineHistory.some(({ old, new: next }) => old !== next)),
  );
  if (!pending.length) return task;
  const row = await getTaskActionAccounts(client, task.id, boundary);
  const actions = new Map(row.actions.map((action) => [action.id, action]));
  if (
    row.id !== task.id ||
    row.execution !== task.execution ||
    row.deleted ||
    row.story !== task.story ||
    (row.project != null &&
      task.project != null &&
      row.project !== task.project) ||
    (row.product != null &&
      task.product != null &&
      row.product !== task.product) ||
    actions.size !== row.actions.length
  )
    throw new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "任务动作与原任务归属不一致。",
    );
  const actors = new Map<number, string>();
  for (const item of pending) {
    const action = actions.get(item.id);
    if (!action?.actor || action.action !== item.action || actors.has(item.id))
      throw new BztError("ZENTAO_SCHEMA_MISMATCH", "未能核实任务操作人。");
    actors.set(item.id, action.actor);
  }
  return taskDetailWithActors(task, actors);
}

const executionTaskFilter = z.enum([
  "all",
  "undone",
  "delayed",
  "wait",
  "doing",
]);

export type ExecutionTaskFilter = z.infer<typeof executionTaskFilter>;

export interface TaskReadBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
}

export async function listExecutionTasks(
  client: ZentaoReadClient,
  executionId: number,
  status: ExecutionTaskFilter = "all",
  scope?: TaskReadBoundary & { readonly maxPages: number },
): Promise<{ items: Task[]; truncated: boolean }> {
  if (!executionTaskFilter.safeParse(status).success) {
    throw new BztError("INVALID_INPUT", "执行任务查询状态不合法。");
  }
  const state = getReadClient(client);
  const { http, timezone, collectorProductAllowed } = state;
  const result = await paginate(
    http,
    {
      pathTemplate: "/api.php/v1/executions/{id}/tasks",
      params: { id: executionId },
      objectId: executionId,
      query: { status },
      signal: scope?.signal,
      isAuthorized: scope?.isAuthorized,
      roundDeadline: scope?.roundDeadline,
      schemaFields: scope
        ? ["tasks", "total", "pager", "page", "limit"]
        : ["tasks", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: scope
        ? pageSchema("tasks", taskDtoFor(timezone), false, true)
        : taskPage(state),
      ...(scope
        ? {
            stableScope: {
              maxPages: scope.maxPages,
              identity: (task: Task) => task.id,
            },
          }
        : {}),
    },
  );
  return !collectorProductAllowed
    ? result
    : {
        ...result,
        items: result.items.filter(
          ({ product }) => product == null || collectorProductAllowed(product),
        ),
      };
}

export async function getTaskDetail(
  client: ZentaoReadClient,
  taskId: number,
  boundary?: TaskReadBoundary,
): Promise<TaskDetail> {
  const state = getReadClient(client);
  const schema = taskDetail(state);
  return state.http.read(
    {
      pathTemplate: "/api.php/v1/tasks/{id}",
      params: { id: taskId },
      objectId: taskId,
      ...boundary,
      schemaFields: Object.keys(schema.in.shape),
    },
    schema,
  );
}
