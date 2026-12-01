import { z } from "zod";
import {
  storyActionReceiptDto,
  storyLinkReceiptDto,
  storyCommentReceiptDto,
  storyWriteReceiptDto,
  storyWriteTargetDto,
} from "../core/dto/story-write.ts";
import { storyChangeContentSchema } from "../core/dto/story-change.ts";
import {
  assertNativeStoryWorkflowTarget,
  assertStoryReviewForm,
  storyReviewResults,
  storyReviewerAccount,
} from "../core/dto/story-review.ts";
import { BztError } from "../core/errors.ts";
import {
  storyCloseCapability,
  storyCloseReasonSchema,
} from "../core/story-close.ts";
import { assertCapabilityExecutable } from "./capabilities.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";
import { getStoryDetail } from "./story.ts";
import {
  getStoryChangeForm,
  nativeStoryChangePath,
  prepareStoryChangeBody,
  storyMentionedAccounts,
} from "./story-change.ts";
import { listUsers } from "./org.ts";
import {
  nativeStoryReviewPath,
  nativeStorySubmissionPath,
  readStoryReviewForm,
  readStorySubmissionForm,
} from "./story-review.ts";

const id = z.int().positive();
const text = z.string().refine((value) => value.trim() !== "");
const createBody = z.strictObject({
  product: id,
  type: z.literal("story").optional(),
  module: id,
  modules: z.tuple([id]),
  title: text,
  category: z.enum(["feature", "design"]),
  source: text.optional(),
  sourceNote: z.string().optional(),
  feedbackBy: text.optional(),
  pri: z.int().min(1).max(4).optional(),
  estimate: z.literal(0).optional(),
  spec: text,
  verify: text,
  keywords: z.string().optional(),
  assignedTo: text,
  reviewer: z.tuple([]),
  status: z.literal("draft"),
});
const assignBody = z.strictObject({
  assignedTo: text,
  comment: z.string().optional(),
});
const activateBody = z.strictObject({ status: z.literal("active") });
const editBody = z
  .strictObject({
    title: text.optional(),
    keywords: z.string().optional(),
    plan: id.optional(),
  })
  .refine(({ keywords, plan }) => keywords !== undefined || plan !== undefined);
const closeBody = z.strictObject({
  closedReason: storyCloseReasonSchema,
  comment: z.string().optional(),
});
const linkBody = z.strictObject({ stories: z.tuple([id]) });
const unlinkBody = z.strictObject({ linkedStoryId: id });
const commentBody = z.strictObject({ comment: text });
const editableFields = z
  .strictObject({
    title: text.optional(),
    pri: z.int().min(1).max(4).optional(),
    module: id.optional(),
    category: z.enum(["design", "feature"]).optional(),
  })
  .refine((fields) =>
    Object.values(fields).some((value) => value !== undefined),
  );
const changePlan = storyChangeContentSchema.extend({
  priorModule: id,
  priorVersion: id,
  priorEditedAt: id,
});
const submitReviewPlan = z.strictObject({
  reviewer: storyReviewerAccount,
  priorModule: id,
  priorVersion: id,
  priorAssignedTo: storyReviewerAccount.nullable(),
});
const reviewPlan = z.strictObject({
  result: z.enum(storyReviewResults),
  comment: text,
  assignedTo: storyReviewerAccount,
  pri: z.int().min(1).max(4),
  estimate: z.number().nonnegative(),
  priorModule: id,
  priorVersion: id,
  priorChanged: z.boolean(),
});
const discardedDeleteReceipt = z.unknown().transform(() => undefined);

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "需求写入字段不符合已验证配方。");
  return result.data;
}

async function assertSingleStoryWriteTarget(
  client: ZentaoReadClient,
  { id, product, ...opLog }: { id: number; product: number; opId?: string },
  action: string,
): Promise<void> {
  const details = { phase: "pre_send" };
  const {
    id: currentId,
    product: currentProduct,
    deleted,
    twins: hasTwins,
    parent: hasParent,
    isParent,
    linkStories: hasStoryLinks,
  } = await getReadClient(client)
    .http.read(
      {
        ...opLog,
        pathTemplate: "/api.php/v1/stories/{id}",
        params: { id },
        objectId: id,
        schemaFields: Object.keys(storyWriteTargetDto.shape),
      },
      storyWriteTargetDto,
    )
    .catch((error: unknown) => {
      if (!(error instanceof BztError) || error.code === "AUTH_FAILED")
        throw error;
      throw new BztError(
        "RULE_VIOLATION",
        "无法读取禅道需求及其关系，已停止写入。",
        details,
      );
    });
  if (currentId !== id || currentProduct !== product || deleted)
    throw new BztError(
      "RULE_VIOLATION",
      "禅道返回的需求与目标产品或编号不一致，或需求已删除。已停止写入。",
      details,
    );
  if (hasTwins === undefined)
    throw new BztError(
      "RULE_VIOLATION",
      "无法核实孪生关系，已停止写入。",
      details,
    );
  if (hasTwins)
    throw new BztError(
      "RULE_VIOLATION",
      "禅道会同步孪生需求，请在禅道核对影响后处理。",
      details,
    );
  if (action === "story.assign") return;
  if (hasParent || isParent)
    throw new BztError(
      "RULE_VIOLATION",
      "禅道可能联动父子需求，请在禅道核对影响后处理。",
      details,
    );
  if (hasParent === undefined || isParent === undefined)
    throw new BztError(
      "RULE_VIOLATION",
      "无法核实父子关系，已停止写入。",
      details,
    );
  if (
    action === "story.edit" ||
    action === "story.edit.fields" ||
    action === "story.activate"
  ) {
    if (hasStoryLinks === undefined)
      throw new BztError(
        "RULE_VIOLATION",
        "无法核实需求互链，已停止写入。",
        details,
      );
    if (hasStoryLinks)
      throw new BztError(
        "RULE_VIOLATION",
        "原生编辑会解除需求互链，请在禅道核对影响后处理。",
        details,
      );
  }
}

// docs/06 §6.4: deletion never enters the MCP write dispatcher.
export async function deleteStory(
  client: ZentaoReadClient,
  storyId: number,
): Promise<"confirmed" | "unknown"> {
  assertCapabilityExecutable("story.delete", { channel: "cli" });
  const objectId = parse(id, storyId);
  const { http } = getReadClient(client, "write");
  try {
    await http.write(
      {
        method: "DELETE",
        pathTemplate: "/api.php/v1/stories/{id}",
        params: { id: objectId },
        objectId,
        allowReceiptMessage: true,
      },
      discardedDeleteReceipt,
    );
  } catch (error) {
    // The story may disappear between the preview and the delete request.
    if (!(error instanceof BztError && error.code === "NOT_FOUND")) throw error;
  }

  try {
    const current = await getStoryDetail(client, objectId);
    return current.id === objectId && current.deleted === true
      ? "confirmed"
      : "unknown";
  } catch (error) {
    return error instanceof BztError && error.code === "NOT_FOUND"
      ? "confirmed"
      : "unknown";
  }
}

export async function writeStory(
  client: ZentaoReadClient,
  action: string,
  product: number,
  storyId: number | undefined,
  fields: Readonly<Record<string, z.infer<z.ZodJSONSchema>>>,
  options?: Readonly<{ opId?: string; instanceVersion?: string }>,
): Promise<
  { status: "accepted"; data: { id: number } } | { status: "unknown" }
> {
  const capability = {
    channel: "mcp",
    instanceVersion: options?.instanceVersion,
  } satisfies Parameters<typeof assertCapabilityExecutable>[1];
  const opLog = options?.opId === undefined ? {} : { opId: options.opId };
  assertCapabilityExecutable(action, capability);
  const { http } = getReadClient(client, "write");
  if (
    action === "story.create" ||
    action === "story.create.design" ||
    action === "story.create.feedbackBy"
  ) {
    if (Object.hasOwn(fields, "plan"))
      assertCapabilityExecutable("story.create.plan", capability);
    const body = parse(createBody, fields);
    if (
      body.product !== product ||
      body.modules[0] !== body.module ||
      storyId !== undefined
    )
      throw new BztError(
        "INVALID_INPUT",
        "新需求的产品或模块与操作计划不一致。",
      );
    if (body.category === "design")
      assertCapabilityExecutable("story.create.design", capability);
    if (body.feedbackBy)
      assertCapabilityExecutable("story.create.feedbackBy", capability);
    return http.write(
      {
        ...opLog,
        method: "POST",
        pathTemplate: "/api.php/v2/stories",
        query: { productID: product },
        body,
        allowReceiptMessage: true,
      },
      storyWriteReceiptDto,
    );
  }

  const objectId = parse(id, storyId);
  const target = { params: { id: objectId }, objectId, ...opLog };
  // docs/06 §6.4：写锁内读取原生关系，避免使用排队前的详情。
  const assertCurrent = () =>
    assertSingleStoryWriteTarget(
      client,
      { id: objectId, product, ...opLog },
      action,
    );
  switch (action) {
    case "story.assign":
      return http.write(
        {
          ...target,
          method: "POST",
          pathTemplate: "/api.php/v1/stories/{id}/assign",
          body: parse(assignBody, fields),
          assertCurrent,
        },
        storyWriteReceiptDto,
      );
    case "story.activate":
      return http.write(
        {
          ...target,
          method: "PUT",
          pathTemplate: "/api.php/v1/stories/{id}",
          body: parse(activateBody, fields),
          assertCurrent,
        },
        storyWriteReceiptDto,
      );
    case "story.edit":
      return http.write(
        {
          ...target,
          method: "PUT",
          pathTemplate: "/api.php/v1/stories/{id}",
          body: parse(editBody, fields),
          assertCurrent,
        },
        storyWriteReceiptDto,
      );
    case "story.edit.fields":
      return http.write(
        {
          ...target,
          method: "PUT",
          pathTemplate: "/api.php/v1/stories/{id}",
          body: parse(editableFields, fields),
          assertCurrent,
        },
        storyWriteReceiptDto,
      );
    case "story.change":
    case "story.submitReview":
    case "story.review":
    case "story.reopen": {
      let pathTemplate = "/api.php/v2/story/activate";
      let body;
      let assertReviewCurrent: (() => Promise<void>) | undefined;
      if (action === "story.change") {
        const { priorModule, priorVersion, priorEditedAt, ...content } = parse(
          changePlan,
          fields,
        );
        const form = await getStoryChangeForm(client, objectId);
        pathTemplate = nativeStoryChangePath;
        body = prepareStoryChangeBody(
          form,
          { id: objectId, product, module: priorModule },
          { version: priorVersion, editedAt: priorEditedAt },
          content,
        );
      } else if (action === "story.submitReview") {
        const { reviewer, priorModule, priorVersion, priorAssignedTo } = parse(
          submitReviewPlan,
          fields,
        );
        assertReviewCurrent = async () => {
          const [form, directory] = await Promise.all([
            readStorySubmissionForm(client, objectId),
            listUsers(client),
          ]);
          assertNativeStoryWorkflowTarget(form, {
            id: objectId,
            product,
            module: priorModule,
            version: priorVersion,
          });
          if (
            form.status !== "draft" ||
            form.assignedTo !== priorAssignedTo ||
            !form.reviewByDefault ||
            !form.availableReviewers.includes(reviewer) ||
            directory.truncated ||
            !directory.items.some(
              (user) => !user.deleted && user.account === reviewer,
            )
          )
            throw new BztError("PLAN_STALE", "草稿状态或审核人资格已变化。", {
              phase: "pre_send",
            });
        };
        pathTemplate = nativeStorySubmissionPath;
        body = { reviewer: [reviewer] };
      } else if (action === "story.review") {
        const { priorModule, priorVersion, priorChanged, ...planned } = parse(
          reviewPlan,
          fields,
        );
        assertReviewCurrent = async () => {
          const form = await readStoryReviewForm(client, objectId);
          assertNativeStoryWorkflowTarget(form, {
            id: objectId,
            product,
            module: priorModule,
            version: priorVersion,
          });
          const retained = assertStoryReviewForm(
            form,
            getReadClient(client).account,
          );
          if (
            !form.results.includes(planned.result) ||
            priorChanged !== Boolean(form.changedBy) ||
            retained.assignedTo !== planned.assignedTo ||
            retained.pri !== planned.pri ||
            retained.estimate !== planned.estimate ||
            storyMentionedAccounts(planned.comment).size > 0
          )
            throw new BztError(
              "PLAN_STALE",
              "审核结论、保留字段或通知范围已变化。",
              { phase: "pre_send" },
            );
        };
        pathTemplate = nativeStoryReviewPath;
        body = planned;
      } else {
        body = parse(z.strictObject({}), fields);
      }
      const receipt = await http.write(
        {
          ...opLog,
          objectId,
          method: "POST",
          pathTemplate,
          query: { storyID: objectId },
          body,
          allowReceiptMessage: true,
          ...(action === "story.reopen" && { assertCurrent }),
          ...(assertReviewCurrent && { assertCurrent: assertReviewCurrent }),
        },
        storyActionReceiptDto,
      );
      return receipt.status === "accepted"
        ? { status: "accepted", data: { id: objectId } }
        : receipt;
    }
    case "story.close": {
      const body = parse(closeBody, fields);
      assertCapabilityExecutable(
        storyCloseCapability(body.closedReason),
        capability,
      );
      return http.write(
        {
          ...target,
          method: "POST",
          pathTemplate: "/api.php/v1/stories/{id}/close",
          body,
          assertCurrent,
        },
        storyWriteReceiptDto,
      );
    }
    case "story.linkStory":
      return http.write(
        {
          ...opLog,
          method: "POST",
          pathTemplate: "/api.php/v2/story/linkStory",
          objectId,
          query: { storyID: objectId },
          body: parse(
            linkBody.refine(({ stories }) => stories[0] !== objectId),
            fields,
          ),
          allowReceiptMessage: true,
        },
        // The relation endpoint acknowledges the request without returning an object ID.
        storyLinkReceiptDto.transform(() => ({ id: objectId })),
      );
    case "story.unlinkStory": {
      const { linkedStoryId } = parse(
        unlinkBody.refine(({ linkedStoryId }) => linkedStoryId !== objectId),
        fields,
      );
      return http.write(
        {
          ...opLog,
          method: "POST",
          pathTemplate: "/api.php/v2/story/linkStory",
          query: {
            storyID: objectId,
            type: "remove",
            linkedStoryID: linkedStoryId,
          },
          objectId,
          body: {},
          allowReceiptMessage: true,
        },
        storyActionReceiptDto.transform(() => ({ id: objectId })),
      );
    }
    case "story.comment":
      return http.write(
        {
          ...opLog,
          method: "POST",
          pathTemplate: "/api.php/v2/action/comment",
          objectId,
          query: { objectType: "story", objectID: objectId },
          body: parse(commentBody, fields),
        },
        storyCommentReceiptDto,
      );
    default:
      throw new BztError(
        "CAPABILITY_UNVERIFIED",
        "该能力没有已验证的需求写入配方。",
      );
  }
}
