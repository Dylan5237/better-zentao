import { z } from "zod";
import {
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
