import { z } from "zod";
import { civilDate } from "../../core/calendar.ts";
import { PROBE_PRODUCT_ID } from "../../core/config-checks.ts";

const id = z.int().positive();
const ref = { productId: z.literal(PROBE_PRODUCT_ID), id };
const text = z.string().refine((value) => value.trim() !== "");
const priority = z.int().min(1).max(4);
const empty = z.strictObject({});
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
    body: z.strictObject({ title: text, spec: text, verify: text }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("story.review"),
    body: z.strictObject({
      result: z.enum(["pass", "revert", "clarify", "reject"]),
      comment: text,
    }),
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
    body: z.strictObject({ assignedTo: text.regex(/^[^\s,，、;；]+$/u) }),
  }),
  z.strictObject({
    ...ref,
    action: z.enum(["task.start", "task.pause", "task.restart", "task.cancel"]),
    body: empty,
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.activate"),
    body: z.strictObject({ status: z.enum(["wait", "doing"]) }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.comment"),
    body: z.strictObject({ comment: text }),
  }),
  z.strictObject({
    ...ref,
    action: z.literal("task.recordEffort"),
    body: z.strictObject({
      date: civilDate,
      consumed: z.number().positive(),
      left: z.number().nonnegative(),
      work: text.optional(),
    }),
  }),
] as const;

export type LifecycleProbeRequest = z.infer<
  (typeof lifecycleProbeRequests)[number]
>;

export function lifecycleProbeRoute(request: LifecycleProbeRequest) {
  const { action, id: objectId } = request;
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
    "story.review": "story/review",
    "story.reopen": "story/activate",
    "task.assign": "task/assignTo",
    "task.start": "task/start",
    "task.pause": "task/pause",
    "task.restart": "task/restart",
    "task.cancel": "task/cancel",
    "task.activate": "task/activate",
    "task.recordEffort": "task/recordEstimate",
  } as const;
  const pathTemplate = `/api.php/v2/${paths[action]}`;
  return {
    method: "POST" as const,
    path: `${pathTemplate}?${action.startsWith("task.") ? "taskID" : "storyID"}=${objectId}`,
    pathTemplate,
    objectId,
  };
}
