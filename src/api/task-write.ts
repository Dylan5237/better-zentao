import { z } from "zod";
import { civilDate } from "../core/calendar.ts";
import { probeProjectViewDto } from "../core/dto/execution.ts";
import type { TaskDetail } from "../core/dto/task.ts";
import {
  storyLinkExecutionReceiptDto,
  subtaskReceiptDto,
  taskActivateFields,
  taskCommentReceiptDto,
  taskActionReceiptDto,
  taskCreateReceiptDto,
  taskExecutionTeamDto,
  taskEffortColumns,
  taskEffortFields,
  taskStartFields,
} from "../core/dto/task-write.ts";
import { BztError } from "../core/errors.ts";
import { assertCapabilityExecutable } from "./capabilities.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";
import { getStoryDetail } from "./story.ts";
import { getTaskDetail } from "./task.ts";

const id = z.int().positive();
const text = z.string().refine((value) => value.trim() !== "");
const taskCreateBody = z.strictObject({
  execution: id,
  module: id,
  story: id,
  name: text,
  type: z.enum([
    "design",
    "devel",
    "request",
    "test",
    "study",
    "discuss",
    "ui",
    "affair",
    "misc",
  ]),
  assignedTo: text.regex(/^[^\s,，、;；]+$/u),
  pri: z.int().min(1).max(4),
  estStarted: civilDate,
  deadline: civilDate,
  desc: text,
  estimate: z.number().nonnegative().optional(),
});

type WriteOptions = Readonly<{
  opId?: string;
  instanceVersion?: string;
  channel?: "mcp" | "cli";
}>;
type TaskWriteReceipt =
  { status: "accepted"; data: { id: number } } | { status: "unknown" };

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "任务或执行写入字段不符合已验证配方。");
  return result.data;
}

function writeClient(
  client: ZentaoReadClient,
  action: string,
  options?: WriteOptions,
) {
  assertCapabilityExecutable(action, {
    channel: options?.channel ?? "mcp",
    instanceVersion: options?.instanceVersion,
  });
  const { http } = getReadClient(client, "write");
  const opLog = options?.opId === undefined ? {} : { opId: options.opId };
  return { http, opLog };
}

export async function linkStoryToExecution(
  client: ZentaoReadClient,
  executionId: number,
  product: number,
  storyId: number,
  options?: WriteOptions,
): Promise<TaskWriteReceipt> {
  const { http, opLog } = writeClient(client, "story.linkExecution", options);
  const execution = parse(id, executionId);
  const objectId = parse(id, storyId);
  const productId = parse(id, product);
  const story = await getStoryDetail(client, objectId);
  if (story.id !== objectId || story.product !== productId || story.deleted)
    throw new BztError("NOT_FOUND", "未找到目标产品内的需求。");
  if (story.status !== "active")
    throw new BztError(
      "RULE_VIOLATION",
      "需求需先通过 handoff_story 激活移交。",
    );
  if (!story.executions.some(({ id }) => id === execution)) {
    const receipt = await http.write(
      {
        ...opLog,
        method: "POST",
        pathTemplate: "/api.php/v2/execution/linkStory",
        objectId,
        query: { objectID: execution },
        body: { stories: [objectId] },
        allowReceiptMessage: true,
      },
      storyLinkExecutionReceiptDto,
    );
    if (receipt.status === "unknown") return { status: "unknown" };
  }
  return { status: "accepted", data: { id: objectId } };
}

export async function createTask(
  client: ZentaoReadClient,
  executionId: number,
  body: Readonly<Record<string, z.infer<z.ZodJSONSchema>>>,
  options?: WriteOptions,
): Promise<TaskWriteReceipt> {
  const { http, opLog } = writeClient(client, "task.create", options);
  const execution = parse(id, executionId);
  const fields = parse(taskCreateBody, body);
  if (fields.execution !== execution || fields.estStarted > fields.deadline)
    throw new BztError(
      "INVALID_INPUT",
      "执行编号不一致或任务的截止日期早于开始日期。",
    );
  const receipt = await http.write(
    {
      ...opLog,
      method: "POST",
      pathTemplate: "/api.php/v1/executions/{id}/tasks",
      params: { id: execution },
      objectId: execution,
      body: fields,
      allowReceiptMessage: true,
    },
    taskCreateReceiptDto,
  );
  return receipt.status === "accepted" ? receipt : { status: "unknown" };
}

export async function closeTask(
  client: ZentaoReadClient,
  taskId: number,
  options?: WriteOptions & {
    readonly doneOnly?: boolean;
    readonly assertCurrent?: (task: TaskDetail) => void;
  },
  terminalOnly = false,
): Promise<TaskWriteReceipt> {
  const { http, opLog } = writeClient(client, "task.close", options);
  const objectId = parse(id, taskId);
  async function readStatus(beforeWrite = false) {
    const task = await getTaskDetail(client, objectId);
    if (task.id !== objectId || task.deleted)
      throw new BztError("NOT_FOUND", "未找到待关闭的任务。");
    if (beforeWrite) options?.assertCurrent?.(task);
    return task.status;
  }

  async function apply(
    pathTemplate: string,
    expectedStatus: TaskDetail["status"],
  ) {
    async function assertCurrent() {
      if ((await readStatus(true)) !== expectedStatus)
        throw new BztError("RULE_VIOLATION", "任务状态已变化，请重新预检。", {
          phase: "pre_send",
        });
    }
    try {
      await http.write(
        {
          ...opLog,
          method: "POST",
          pathTemplate,
          query: { taskID: objectId },
          objectId,
          body: { comment: "" },
          allowReceiptMessage: true,
          ...(options?.assertCurrent && { assertCurrent }),
        },
        taskActionReceiptDto,
      );
    } catch (error) {
      // A 2xx business refusal can race with another change. Read the current
      // state before deciding whether the next transition is applicable.
      if (
        !(error instanceof BztError) ||
        error.code !== "ZENTAO_BUSINESS_ERROR" ||
        error.details?.status !== undefined
      )
        throw error;
    }
    try {
      // A missing receipt can still be resolved by reading the persisted state.
      return await readStatus();
    } catch (error) {
      if (!(error instanceof BztError)) throw error;
      return undefined;
    }
  }

  let status: Awaited<ReturnType<typeof readStatus>> | undefined =
    await readStatus(true);
  let cancelled = false;
  if (options?.doneOnly && status !== "done" && status !== "closed")
    throw new BztError("RULE_VIOLATION", "任务已不再是完成状态，未执行关闭。", {
      phase: "pre_send",
    });
  if (status !== "closed" && status !== "cancel" && status !== "done") {
    if (terminalOnly)
      throw new BztError(
        "PERMISSION_DENIED",
        "任务状态已变化，不能执行独立关闭。",
      );
    status = await apply("/api.php/v2/task/cancel", status);
    if (status !== "cancel" && status !== "closed")
      return { status: "unknown" };
    cancelled = status === "cancel";
  }
  if (status === "cancel" || status === "done") {
    try {
      status = await apply("/api.php/v2/task/close", status);
    } catch (error) {
      // 本步骤已执行取消，撤权只能阻止后续关闭。保留 unknown 供核对，不得记为零派发。
      if (
        cancelled &&
        error instanceof BztError &&
        error.details?.phase === "pre_send"
      )
        return { status: "unknown" };
      throw error;
    }
  }
  return status === "closed"
    ? { status: "accepted", data: { id: objectId } }
    : { status: "unknown" };
}

const taskEditBody = z
  .strictObject({
    name: text.optional(),
    estStarted: civilDate.optional(),
    deadline: civilDate.optional(),
    estimate: z.number().nonnegative().optional(),
    pri: z.int().min(1).max(4).optional(),
    module: id.optional(),
    execution: id.optional(),
  })
  .refine((fields) =>
    Object.values(fields).some((value) => value !== undefined),
  )
  .refine(
    ({ estStarted, deadline }) =>
      estStarted === undefined ||
      deadline === undefined ||
      estStarted <= deadline,
  );
const assignBody = z.strictObject({
  assignedTo: taskCreateBody.shape.assignedTo,
});
const commentBody = z.strictObject({ comment: text });
const subtaskBody = taskCreateBody.extend({ parent: id });
const noFields = z.strictObject({});
const taskActions = {
  "task.pause": "pause",
  "task.cancel": "cancel",
  "task.activate": "activate",
} as const;

/** Candidate routes are unreachable unless the actual instance capability has been verified. */
export async function writeTaskLifecycle(
  client: ZentaoReadClient,
  action: string,
  targetId: number,
  fields: Readonly<Record<string, z.infer<z.ZodJSONSchema>>>,
  options?: WriteOptions,
): Promise<TaskWriteReceipt> {
  const { http, opLog } = writeClient(client, action, options);
  const objectId = parse(id, targetId);
  if (action === "task.create.subtask") {
    const { parent, execution, story, module, ...row } = parse(
      subtaskBody,
      fields,
    );
    if (objectId !== parent || row.estStarted > row.deadline)
      throw new BztError("INVALID_INPUT", "子任务父级或排期不合法。");
    const body = Object.fromEntries(
      Object.entries({ ...row, story, module, level: 0, isParent: 0 })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, [value]]),
    );
    return http.write(
      {
        ...opLog,
        method: "POST",
        pathTemplate: "/api.php/v2/task/batchCreate",
        query: {
          executionID: execution,
          storyID: story,
          moduleID: module,
          taskID: parent,
        },
        objectId,
        body,
        allowReceiptMessage: true,
      },
      subtaskReceiptDto,
    );
  }
  if (action === "task.edit")
    return http.write(
      {
        ...opLog,
        method: "PUT",
        pathTemplate: "/api.php/v1/tasks/{id}",
        params: { id: objectId },
        objectId,
        body: parse(taskEditBody, fields),
      },
      taskCreateReceiptDto,
    );
  if (action === "task.comment")
    return http.write(
      {
        ...opLog,
        method: "POST",
        pathTemplate: "/api.php/v2/action/comment",
        query: { objectType: "task", objectID: objectId },
        objectId,
        body: parse(commentBody, fields),
      },
      taskCommentReceiptDto,
    );
  if (action === "task.recordEffort" && options?.channel !== "cli")
    throw new BztError("CAPABILITY_CLI_ONLY", "实际工时仅限人工 CLI 登记。");
  if (
    action === "task.start" ||
    action === "task.restart" ||
    action === "task.recordEffort"
  ) {
    const pathTemplate =
      action === "task.start"
        ? "/api.php/v1/tasks/{id}/start"
        : action === "task.restart"
          ? "/api.php/v1/tasks/{id}/restart"
          : "/api.php/v1/tasks/{id}/estimate";
    const body =
      action === "task.recordEffort"
        ? taskEffortColumns(parse(taskEffortFields, fields))
        : parse(taskStartFields, fields);
    return http.write(
      {
        ...opLog,
        method: "POST",
        pathTemplate,
        params: { id: objectId },
        objectId,
        body,
      },
      taskCreateReceiptDto.refine(({ id }) => id === objectId),
    );
  }
  let executionID: number | undefined;
  let suffix: string;
  let body;
  switch (action) {
    case "task.assign":
      suffix = "assignTo";
      body = parse(assignBody, fields);
      {
        const current = await getTaskDetail(client, objectId);
        if (current.id !== objectId || current.deleted)
          throw new BztError("NOT_FOUND", "任务归属回读不一致。");
        executionID = current.execution;
      }
      break;
    case "task.pause":
    case "task.cancel":
    case "task.activate":
      suffix = taskActions[action];
      body =
        action === "task.activate"
          ? parse(taskActivateFields, fields)
          : { ...parse(noFields, fields), comment: "" };
      break;
    default:
      throw new BztError("INVALID_INPUT", "无此任务生命周期配方。");
  }
  const receipt = await http.write(
    {
      ...opLog,
      method: "POST",
      pathTemplate: `/api.php/v2/task/${suffix}`,
      query: {
        ...(executionID === undefined ? {} : { executionID }),
        taskID: objectId,
      },
      objectId,
      body,
      allowReceiptMessage: true,
    },
    taskActionReceiptDto,
  );
  return receipt.status === "accepted"
    ? { status: "accepted", data: { id: objectId } }
    : receipt;
}

// docs/06 §6.3: the v1 project list does not expose a reliable product relation.
export async function getTaskProjectProducts(
  client: ZentaoReadClient,
  projectId: number,
  options?: { includeClosed: boolean },
): Promise<number[]> {
  const view = await getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v2/project/view",
      query: { projectID: projectId },
      objectId: projectId,
    },
    probeProjectViewDto,
  );
  const products = view.products ?? view.project.products;
  if (view.project.id !== projectId || products === undefined)
    throw new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "无法核对目标执行所属项目的产品。",
    );
  if (
    view.project.deleted ||
    (!options?.includeClosed &&
      (!view.project.multiple ||
        !["wait", "doing"].includes(view.project.status)))
  )
    return [];
  return products;
}

export async function getTaskExecutionTeam(
  client: ZentaoReadClient,
  executionId: number,
): Promise<string[]> {
  const team = await getReadClient(client).http.read(
    {
      pathTemplate: "/api.php/v1/executions/{id}",
      params: { id: executionId },
      objectId: executionId,
    },
    taskExecutionTeamDto,
  );
  if (team.id !== executionId)
    throw new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "禅道返回的执行团队归属与请求不一致。",
    );
  return team.accounts;
}
