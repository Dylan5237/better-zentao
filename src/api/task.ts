import { z } from "zod";
import {
  taskDetailDtoFor,
  taskDtoFor,
  type Task,
  type TaskDetail,
} from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";
import { taskEffortDetailDto } from "../core/dto/task-write.ts";
import {
  probeExecutionDto,
  probeProjectDto,
  type TaskWorkState,
} from "../core/dto/execution.ts";
import { zNullableId } from "../core/dto/common.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";

const executionTaskFilter = z.enum([
  "all",
  "undone",
  "delayed",
  "wait",
  "doing",
]);

export type ExecutionTaskFilter = z.infer<typeof executionTaskFilter>;

export async function listExecutionTasks(
  client: ZentaoReadClient,
  executionId: number,
  status: ExecutionTaskFilter = "all",
): Promise<{ items: Task[]; truncated: boolean }> {
  if (!executionTaskFilter.safeParse(status).success) {
    throw new BztError("INVALID_INPUT", "执行任务查询状态不合法。");
  }
  const { http, timezone } = getReadClient(client);
  return paginate(
    http,
    {
      pathTemplate: "/api.php/v1/executions/{id}/tasks",
      params: { id: executionId },
      objectId: executionId,
      query: { status },
      schemaFields: ["tasks", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: pageSchema("tasks", taskDtoFor(timezone)),
    },
  );
}

export async function getTaskDetail(
  client: ZentaoReadClient,
  taskId: number,
): Promise<TaskDetail> {
  const { http, timezone } = getReadClient(client);
  const schema = taskDetailDtoFor(timezone);
  return http.read(
    {
      pathTemplate: "/api.php/v1/tasks/{id}",
      params: { id: taskId },
      objectId: taskId,
      schemaFields: Object.keys(schema.in.shape),
    },
    schema,
  );
}

/** The task resource does not contain the open-source work-hour list. */
export function getTaskEfforts(client: ZentaoReadClient, taskId: number) {
  return getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/tasks/{id}/estimate",
      params: { id: taskId },
      objectId: taskId,
      schemaFields: ["effort"],
    },
    taskEffortDetailDto(taskId),
  );
}

const workExecution = probeExecutionDto
  .pick({
    id: true,
    project: true,
    status: true,
    deleted: true,
  })
  .extend({ type: z.string().min(1) });
const workProgram = probeProjectDto
  .pick({ id: true, status: true, deleted: true })
  .extend({ parent: zNullableId });
const workProject = z.object({
  project: workProgram.extend({ path: z.string().optional() }),
});

// Task start/restart/effort may start waiting scopes through syncPPEStatus.
export async function getTaskWorkState(
  client: ZentaoReadClient,
  executionId: number,
): Promise<TaskWorkState> {
  const { http } = getReadClient(client);
  const invalid = () =>
    new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "无法核对任务所属执行、项目或项目集。",
    );
  const execution = await http.read(
    {
      pathTemplate: "/api.php/v1/executions/{id}",
      params: { id: executionId },
    },
    workExecution,
  );
  if (execution.id !== executionId || execution.deleted) throw invalid();
  const { project } = await http.read(
    {
      pathTemplate: "/api.php/v2/project/view",
      query: { projectID: execution.project },
    },
    workProject,
  );
  if (project.id !== execution.project || project.deleted) throw invalid();

  let programStatuses: string[] = [];
  if (project.parent !== null) {
    if (!project.path || !/^(?:,[1-9]\d*)+,$/u.test(project.path))
      throw invalid();
    const path = project.path.slice(1, -1).split(",").map(Number);
    if (
      path.length > 16 ||
      new Set(path).size !== path.length ||
      path.pop() !== project.id ||
      path.at(-1) !== project.parent ||
      path.some((id) => !Number.isSafeInteger(id))
    )
      throw invalid();
    const programs = await Promise.all(
      path.map((id) =>
        http.read(
          {
            pathTemplate: "/api.php/v1/programs/{id}",
            params: { id },
          },
          workProgram,
        ),
      ),
    );
    if (
      programs.some(
        (row, index) =>
          row.id !== path[index] ||
          row.deleted ||
          row.parent !== (path[index - 1] ?? null),
      )
    )
      throw invalid();
    programStatuses = programs.map(({ status }) => status);
  }
  return {
    execution: execution.id,
    project: project.id,
    executionStatus: execution.status,
    executionType: execution.type,
    projectStatus: project.status,
    programStatuses,
  };
}
