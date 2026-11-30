import { z } from "zod";
import {
  operationPlanSchema,
  preparedOperationSchema,
  type ConfirmOperation,
} from "../contracts/operation.ts";
import { civilDate } from "../core/calendar.ts";
import { BztError } from "../core/errors.ts";
import {
  isTaskPlanDateField,
  storyChangeSpecFields,
  taskCreatePlanFields,
  type FormDraftSnapshot,
  type LifecycleFormTool,
} from "./ai/copilot-contracts.ts";
import { assertCapabilityChannel } from "./capability-runtime.ts";
import { parseLifecycle, type LifecycleOptions } from "./lifecycle-session.ts";
import type { PortalRole } from "./portal-policy.ts";
import { StoryLifecycleService } from "./story-lifecycle.ts";
import { TaskCreateService } from "./task-create.ts";
import { TaskLifecycleService } from "./task-lifecycle.ts";

const storyPreviews = {
  edit: "edit",
  change: "change",
  review: "review",
  "submit-review": "submitReview",
  transition: "transition",
  comment: "comment",
  link: "link",
  unlink: "unlink",
} as const;

const taskPreviews = {
  create: "create",
  edit: "edit",
  assign: "assign",
  transition: "transition",
  comment: "comment",
  "create-subtasks": "createSubtasks",
  "record-effort": "recordEffort",
} as const;

export type LifecycleKind = "story" | "task";
type StoryAction = keyof typeof storyPreviews | "history" | "candidates";
type TaskAction =
  | keyof typeof taskPreviews
  | "detail"
  | "candidates"
  | "create-options"
  | "create-candidates";
export type PortalLifecycleRoute =
  { kind: "story"; action: StoryAction } | { kind: "task"; action: TaskAction };

export function portalLifecycleRoute(
  path: string,
): PortalLifecycleRoute | undefined {
  const [, kind, action] =
    /^\/api\/lifecycle\/(story|task)\/([a-z-]+)$/u.exec(path) ?? [];
  if (action === undefined) return undefined;
  if (kind === "story" && isStoryAction(action)) return { kind, action };
  if (kind === "task" && isTaskAction(action)) return { kind, action };
  return undefined;
}

function isStoryAction(action: string): action is StoryAction {
  return (
    action === "history" ||
    action === "candidates" ||
    Object.hasOwn(storyPreviews, action)
  );
}

function isTaskAction(action: string): action is TaskAction {
  return (
    action === "detail" ||
    action === "candidates" ||
    action === "create-options" ||
    action === "create-candidates" ||
    Object.hasOwn(taskPreviews, action)
  );
}

export function isLifecyclePreview(route: PortalLifecycleRoute): boolean {
  return (
    route.action !== "history" &&
    route.action !== "detail" &&
    route.action !== "candidates" &&
    route.action !== "create-options" &&
    route.action !== "create-candidates"
  );
}

const taskCandidateRequest = z.looseObject({
  purpose: z.literal("subtasks").optional(),
});
const storedPlan = z.object({
  instanceHash: z.string(),
  plan: operationPlanSchema,
});

const formRoutes = {
  story_edit: { kind: "story", action: "edit" },
  story_change: { kind: "story", action: "change" },
  story_comment: { kind: "story", action: "comment" },
  task_edit: { kind: "task", action: "edit" },
  task_assign: { kind: "task", action: "assign" },
} as const satisfies Record<
  Exclude<LifecycleFormTool, "task_create">,
  PortalLifecycleRoute
>;

const candidateNotAllowed = {
  ok: false as const,
  reason: "请从当前对象的有效目录中选择。",
};
const positiveId = /^[1-9]\d{0,9}$/u;
const invalidCandidateCodes = new Set([
  "INVALID_INPUT",
  "NOT_FOUND",
  "AMBIGUOUS_ENTITY",
  "PERMISSION_DENIED",
  "RULE_VIOLATION",
]);

function withCandidateKinds<
  T extends { kind: string; items: readonly object[] },
>(result: T) {
  return {
    ...result,
    items: result.items.map((item) => ({ ...item, kind: result.kind })),
  };
}

type PortalLifecycleOptions = Omit<LifecycleOptions, "role" | "channel"> & {
  readonly role: PortalRole;
  readonly channel: "gui" | "ai";
  readonly flowCandidates?: (
    input: unknown,
  ) => Promise<{ kind: string; items: readonly object[] }>;
};

export function createPortalLifecycle(options: PortalLifecycleOptions) {
  const story = new StoryLifecycleService(options);
  const task = new TaskLifecycleService(options);
  const taskCreate = new TaskCreateService(options);

  async function invoke(
    route: PortalLifecycleRoute,
    input: unknown,
  ): Promise<unknown> {
    const isRead =
      route.action === "history" ||
      route.action === "detail" ||
      route.action === "create-options";
    assertCapabilityChannel(
      options.channel,
      options.readOnly === true,
      isRead ? "read" : "prepare",
    );
    if (isLifecyclePreview(route) && options.channel !== "gui")
      throw new BztError(
        "PERMISSION_DENIED",
        "生命周期操作须在人工表单中预检。",
      );

    if (route.kind === "story") {
      if (route.action === "history") return story.inspect(input);
      if (route.action === "candidates") {
        if (
          typeof input === "object" &&
          input !== null &&
          Object.hasOwn(input, "operation")
        ) {
          if (!options.flowCandidates)
            throw new BztError("PERMISSION_DENIED", "当前入口无授权目录。");
          return withCandidateKinds(await options.flowCandidates(input));
        }
        return withCandidateKinds(await story.candidates(input));
      }
      return preparedOperationSchema.parse(
        await story[storyPreviews[route.action]](input),
      );
    }
    if (route.action === "create-options")
      return taskCreate.createOptions(input);
    if (route.action === "create-candidates")
      return withCandidateKinds(await taskCreate.candidates(input));
    if (route.action === "create")
      return preparedOperationSchema.parse(await taskCreate.create(input));
    if (route.action === "detail") return task.inspect(input);
    if (route.action === "candidates") {
      const { purpose, ...request } = parseLifecycle(
        taskCandidateRequest,
        input,
      );
      return withCandidateKinds(await task.candidates(request, purpose));
    }
    return preparedOperationSchema.parse(
      await task[taskPreviews[route.action]](input),
    );
  }

  async function authorizeForm(tool: LifecycleFormTool, objectId: number) {
    assertCapabilityChannel(
      options.channel,
      options.readOnly === true,
      "prepare",
    );
    if (tool === "task_create") {
      const { actions } = await taskCreate.createOptions({ storyId: objectId });
      const create = actions.find(
        ({ action, enabled }) => action === "create" && enabled,
      );
      return new Set<string>(
        taskCreatePlanFields.filter((field) => create?.fields?.includes(field)),
      );
    }
    const { kind, action } = formRoutes[tool];
    const { actions } =
      kind === "story"
        ? await story.inspect({ storyId: objectId })
        : await task.inspect({ taskId: objectId });
    const allowed = actions.find(
      (item) => item.action === action && item.enabled,
    );
    const fields = new Set<string>(allowed?.fields ?? []);
    if (tool === "story_change" && fields.delete("spec"))
      for (const field of storyChangeSpecFields) fields.add(field);
    return fields;
  }

  async function validateFormCandidate(
    form: FormDraftSnapshot,
    field: string,
    value: string,
  ): Promise<{ ok: true } | typeof candidateNotAllowed> {
    assertCapabilityChannel(
      options.channel,
      options.readOnly === true,
      "prepare",
    );
    const id = form.targetObjectId;
    if (id === undefined) return candidateNotAllowed;
    try {
      if (form.tool === "task_create" && isTaskPlanDateField(field)) {
        const chosen = form.fields.execution;
        if (typeof chosen !== "string" || !positiveId.test(chosen))
          return {
            ok: false,
            reason: "请先从当前需求的授权目录选择执行迭代。",
          };
        const { actions, executions } = await taskCreate.createOptions({
          storyId: id,
        });
        const allowed = actions.some(
          ({ action, enabled, fields }) =>
            action === "create" && enabled && fields?.includes(field),
        );
        const execution = executions.find(({ id }) => String(id) === chosen);
        if (
          allowed &&
          execution?.begin &&
          execution.end &&
          civilDate.safeParse(value).success &&
          execution.begin <= value &&
          value <= execution.end
        )
          return { ok: true };
        return {
          ok: false,
          reason: "计划日期须在当前需求的授权执行起止日期内。",
        };
      }
      if (
        form.tool === "story_edit" &&
        (field === "plan" || field === "module")
      ) {
        const chosenModule = form.fields.module;
        if (!positiveId.test(value)) return candidateNotAllowed;
        const result = await story.candidates({
          storyId: id,
          kind: field,
          query: value,
          ...(field === "plan" &&
          typeof chosenModule === "string" &&
          positiveId.test(chosenModule)
            ? { module: Number(chosenModule) }
            : {}),
        });
        if (
          result.completeness === "complete" &&
          !result.truncated &&
          result.items.some((item) => "id" in item && item.id === Number(value))
        )
          return { ok: true };
      }
      if (form.tool === "task_assign" && field === "assignedTo") {
        const result = await task.candidates({
          taskId: id,
          kind: "person",
          query: value,
        });
        if (
          result.completeness === "complete" &&
          !result.truncated &&
          result.items.some(
            (item) => "account" in item && item.account === value,
          )
        )
          return { ok: true };
      }
    } catch (error) {
      if (
        !(error instanceof BztError) ||
        !invalidCandidateCodes.has(error.code)
      )
        throw error;
    }
    return candidateNotAllowed;
  }

  return {
    invoke,
    authorizeForm,
    validateFormCandidate,
    async confirm(
      kind: LifecycleKind,
      input: ConfirmOperation,
      guard: () => Promise<void>,
    ) {
      assertCapabilityChannel(
        options.channel,
        options.readOnly === true,
        "confirm",
      );
      const confirmationOptions = { ...options, assertBeforeDispatch: guard };
      let kindOfPlan: string | undefined;
      try {
        const record = options.store.operations.get(input.opId);
        kindOfPlan = storedPlan.parse(JSON.parse(record.planJson)).plan.kind;
      } catch {
        kindOfPlan = undefined;
      }
      const service =
        kind === "story"
          ? new StoryLifecycleService(confirmationOptions)
          : kindOfPlan === "task_create"
            ? new TaskCreateService(confirmationOptions)
            : new TaskLifecycleService(confirmationOptions);
      return service.confirm(input);
    },
    async recheck(kind: LifecycleKind, opId: string) {
      const { store, role } = options;
      const record = store.operations.get(opId);
      const { plan, instanceHash } = storedPlan.parse(
        JSON.parse(record.planJson),
      );
      if (
        record.actor !== store.location.account ||
        instanceHash !== store.location.instanceHash ||
        plan.lifecycleRole !== role ||
        !plan.kind.startsWith(kind + "_")
      )
        throw new BztError("PERMISSION_DENIED", "该操作计划不属于当前职责。");
      await (
        kind === "story"
          ? story
          : plan.kind === "task_create"
            ? taskCreate
            : task
      ).recheckAccess(plan);
    },
  };
}
