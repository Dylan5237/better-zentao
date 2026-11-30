import { z } from "zod";
import { civilDate } from "../../core/calendar.ts";
import { PROBE_PRODUCT_ID } from "../../core/config-checks.ts";
import {
  storyChangeBasisSchema,
  storyChangeBodySchema,
} from "../../core/dto/story-change.ts";
import {
  taskActionHours,
  taskActivateFields,
  taskEffortFields,
  taskLocalTime,
  taskStartFields,
} from "../../core/dto/task-write.ts";
import { storySubmissionRequest } from "./probe-story-actions.ts";

const id = z.int().positive();
const ref = { productId: z.literal(PROBE_PRODUCT_ID), id };
const text = z.string().refine((value) => value.trim() !== "");
const priority = z.int().min(1).max(4);
const empty = z.strictObject({});
const manualText = text.max(2000).regex(/^[^\u0000-\u001f\u007f]+$/u);
const manualRequests = [
  storySubmissionRequest,
  z.strictObject({
    ...ref,
    action: z.literal("task.start"),
    body: taskStartFields,
  }),
  z.strictObject({
    ...ref,
    action: z.literal("story.review"),
    body: z.strictObject({
      result: z.enum(["pass", "revert", "clarify", "reject"]),
      comment: manualText,
      assignedTo: text.optional(),
      estimate: z.number().nonnegative().optional(),
      pri: priority.optional(),
    }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.recordEffort"),
    body: taskEffortFields.extend({ work: manualText }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.finish"),
    body: z
      .strictObject({
        realStarted: taskLocalTime,
        finishedDate: taskLocalTime,
        currentConsumed: taskActionHours,
      })
      .refine(({ realStarted, finishedDate }) => realStarted <= finishedDate),
  }),
] as const;

const manualRequest = z.discriminatedUnion("action", manualRequests);
export type ManualProbeRequest = z.infer<typeof manualRequest>;
export type ManualProbeAction = ManualProbeRequest["action"];

export function isManualProbeAction(
  action: string,
): action is ManualProbeAction {
  return manualRequests.some(
    ({ shape }) => shape.action.safeParse(action).success,
  );
}

export function parseManualProbeRequest(
  input: unknown,
): ManualProbeRequest | undefined {
  const result = manualRequest.safeParse(input);
  return result.success ? result.data : undefined;
}

export const lifecycleProbeRequests = [
  z.strictObject({
    ...ref,
    action: z.literal("story.edit.fields"),
    body: z.strictObject({
      title: text,
      pri: priority,
      module: id.optional(),
      category: z.enum(["feature", "design"]),
    }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("story.change"),
    basis: storyChangeBasisSchema,
    body: storyChangeBodySchema,
  }),
  z.strictObject({ ...ref, action: z.literal("story.reopen"), body: empty }),
  z.strictObject({
    ...ref,
    action: z.literal("task.edit"),
    body: z
      .strictObject({
        name: text,
        estStarted: civilDate,
        deadline: civilDate,
        estimate: z.number().nonnegative(),
        pri: priority,
        module: id.optional(),
        execution: id.optional(),
      })
      .refine(({ estStarted, deadline }) => estStarted <= deadline),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.assign"),
    executionId: id,
    body: z.strictObject({ assignedTo: text.regex(/^[^\s,，、;；]+$/u) }),
  }),
  z.strictObject({
    ...ref,
    action: z.enum(["task.pause", "task.cancel"]),
    body: empty,
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.restart"),
    body: taskStartFields,
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.activate"),
    body: taskActivateFields,
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.comment"),
    body: z.strictObject({ comment: text }),
  }),
  ...manualRequests,
] as const;

export type LifecycleProbeRequest = z.infer<
  (typeof lifecycleProbeRequests)[number]
>;

export function lifecycleProbeRoute(request: LifecycleProbeRequest) {
  const { action, id: objectId } = request;
  if (
    action === "task.start" ||
    action === "task.restart" ||
    action === "task.finish" ||
    action === "task.recordEffort"
  ) {
    const suffix =
      action === "task.recordEffort" ? "estimate" : action.slice(5);
    return {
      method: "POST" as const,
      path: `/api.php/v1/tasks/${objectId}/${suffix}`,
      pathTemplate: `/api.php/v1/tasks/{id}/${suffix}`,
      objectId,
    };
  }
  if (action === "task.assign")
    return {
      method: "POST" as const,
      path: `/api.php/v2/task/assignTo?executionID=${request.executionId}&taskID=${objectId}`,
      pathTemplate: "/api.php/v2/task/assignTo",
      objectId,
    };
  if (action === "story.edit.fields" || action === "task.edit") {
    const route = action === "story.edit.fields" ? "stories" : "tasks";
    return {
      method: "PUT" as const,
      path: `/api.php/v1/${route}/${objectId}`,
      pathTemplate: `/api.php/v1/${route}/{id}`,
      objectId,
    };
  }
  if (action === "task.comment")
    return {
      method: "POST" as const,
      path: `/api.php/v2/action/comment?objectType=task&objectID=${objectId}`,
      pathTemplate: "/api.php/v2/action/comment",
      objectId,
    };
  const paths = {
    "story.change": "story/change",
    "story.submitReview": "story/submitReview",
    "story.review": "story/review",
    "story.reopen": "story/activate",
    "task.pause": "task/pause",
    "task.cancel": "task/cancel",
    "task.activate": "task/activate",
  } as const;
  const pathTemplate = `/api.php/v2/${paths[action]}`;
  return {
    method: "POST" as const,
    path: `${pathTemplate}?${action.startsWith("task.") ? "taskID" : "storyID"}=${objectId}`,
    pathTemplate,
    objectId,
  };
}
