import { z } from "zod";
import { assertCapabilityExecutable } from "../api/capabilities.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import {
  getStoryDetail,
  getStoryDetailV2,
  listProductStories,
} from "../api/story.ts";
import { listExecutionsIncludingClosed } from "../api/execution.ts";
import { getPlanDetail } from "../api/plan.ts";
import {
  getTaskDetail,
  getTaskEfforts,
  getTaskWorkState,
  listExecutionTasks,
} from "../api/task.ts";
import {
  closeTask,
  createTask,
  getTaskProjectProducts,
  linkStoryToExecution,
  writeTaskLifecycle,
} from "../api/task-write.ts";
import { htmlFragments } from "../domain/html-fragments.ts";
import { getRequirementDetail } from "../api/requirement.ts";
import {
  linkRequirementStory,
  unlinkRequirementStory,
} from "../api/requirement-write.ts";
import {
  assertStoryReviewReadbackBasis,
  assertStoryUnlinkUnchanged,
  matchesStoryReviewConclusion,
  matchesStoryReviewSubmission,
  matchingNewAction,
  storyCandidateMatches,
  storyRevision,
  storyUnlinkEvidence,
  assertTaskCloseReadbackBasis,
  assertTaskEffortWriteBasis,
  assertTaskWriteBasis,
  taskCandidateMatches,
  taskLifecycleSnapshot,
} from "./lifecycle-evidence.ts";
import { writeStory } from "../api/story-write.ts";
import type { OperationStep } from "../contracts/operation.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import {
  assertTaskEditFacts,
  assertTaskSubtaskExecution,
  assertTaskWorkStarted,
  needsRunningTaskScope,
} from "../domain/task-lifecycle.ts";
import { resolveStoryRoles } from "../domain/roles.ts";
import { parseStoryRoleTag } from "../domain/story-html-spec.ts";
import type { OperationGateway, OperationTargetSnapshot } from "./operation.ts";

interface GatewayOptions {
  client: ZentaoReadClient;
  account: string;
  instanceVersion: string | undefined;
  channel?: "mcp" | "cli" | undefined;
  readStepId?: (opId: string, seq: number) => number | null | undefined;
  storyRoles: {
    get: (id: number) => {
      maintainer?: string | null;
      receiver?: string | null;
    };
  };
}

const commentSkewMs = 60_000;
const positiveId = z.int().positive();

function requireId(value: unknown) {
  const parsed = positiveId.safeParse(value);
  if (!parsed.success)
    throw new BztError("INVALID_INPUT", "操作缺少有效的对象编号。");
  return parsed.data;
}

function visibleStage(desc: string | null | undefined) {
  const text = desc ?? "";
  let stage: string | undefined;
  for (const match of text.matchAll(htmlFragments)) {
    const fragment =
      match.groups?.footer ??
      (match.index + match[0].length === text.length ? match[0].trim() : "");
    if (/^\[bzt:stage=[a-z]+\]$/u.test(fragment)) stage = fragment;
  }
  return stage;
}

function snapshot(
  story: Parameters<typeof storyRevision>[0],
  type: OperationStep["type"],
  maintainer: string | null,
): OperationTargetSnapshot {
  return {
    id: story.id,
    product: story.product,
    type,
    status: story.status,
    maintainer,
    assignedTo: story.assignedTo,
    plan: story.plan,
    executions: story.executions.map(({ id }) => id),
    lastEditedDate: story.lastEditedDate,
    spec: story.spec,
    title: story.title,
    keywords: story.keywords,
    revision: storyRevision(story),
  };
}

function createdStoryMatches(
  story: StoryDetail,
  { fields }: OperationStep,
): boolean {
  const expectedSpec = fields.spec?.value;
  const expectedTag =
    typeof expectedSpec === "string"
      ? parseStoryRoleTag(expectedSpec)
      : undefined;
  return (
    story.title === fields.title?.value &&
    story.module === fields.module?.value &&
    story.status === "draft" &&
    story.assignedTo === fields.assignedTo?.value &&
    story.category === fields.category?.value &&
    (fields.feedbackBy === undefined ||
      story.feedbackBy === fields.feedbackBy.value) &&
    !story.plan?.length &&
    (expectedTag === undefined ||
      JSON.stringify(parseStoryRoleTag(story.spec ?? "")) ===
        JSON.stringify(expectedTag))
  );
}

export function createZentaoGateway(options: GatewayOptions): OperationGateway {
  const { client, account, instanceVersion, storyRoles } = options;
  async function readStory(id: number, product: number) {
    const story = await getStoryDetail(client, id);
    if (story.deleted || story.id !== id || story.product !== product)
      throw new BztError("NOT_FOUND", "未找到目标产品内的需求。");
    return story;
  }

  async function readStoryV2(id: number, product: number) {
    const detail = await getStoryDetailV2(client, id);
    if (
      detail.story.deleted ||
      detail.story.id !== id ||
      detail.story.product !== product
    )
      throw new BztError("NOT_FOUND", "未找到目标产品内的研发需求。");
    return detail;
  }
  async function readRequirement(id: number, product: number) {
    const detail = await getRequirementDetail(client, id);
    if (
      detail.story.deleted ||
      detail.story.id !== id ||
      detail.story.product !== product
    )
      throw new BztError("NOT_FOUND", "未找到目标产品内的用户需求。");
    return detail;
  }

  async function readTask(id: number, product: number) {
    const task = await getTaskDetail(client, id);
    if (
      task.id === id &&
      !task.deleted &&
      (!task.product || task.product === product)
    ) {
      if (task.story) {
        await readStory(task.story, product);
        return task;
      }
      const project =
        task.project ??
        (await listExecutionsIncludingClosed(client)).items.find(
          (execution) => execution.id === task.execution,
        )?.project;
      if (
        project &&
        (
          await getTaskProjectProducts(client, project, { includeClosed: true })
        ).includes(product)
      )
        return task;
    }
    throw new BztError("NOT_FOUND", "未确认目标任务属于该产品。");
  }

  function linkTarget(opId: string, step: OperationStep) {
    const { fields } = step;
    if (fields.stories !== undefined) {
      const [target] = z.tuple([positiveId]).parse(fields.stories.value);
      return target;
    }
    return requireId(
      fields.pairFromStep === undefined
        ? fields.derivesFrom?.value
        : options.readStepId?.(opId, requireId(fields.pairFromStep.value)),
    );
  }

  function readUnlinkPair(step: OperationStep, id: number) {
    const peerId = requireId(step.fields.linkedStoryId?.value);
    if (
      id === peerId ||
      (step.action === "requirement.unlinkStory"
        ? step.type !== "requirement"
        : step.type !== "story")
    )
      throw new BztError("INVALID_INPUT", "解除需求关联的对象不匹配。");
    return Promise.all([
      step.type === "requirement"
        ? readRequirement(id, step.product)
        : readStoryV2(id, step.product),
      readStoryV2(peerId, step.product),
    ]);
  }

  function storySnapshot(
    story: Parameters<typeof storyRevision>[0],
    type: OperationStep["type"],
  ) {
    let stored;
    try {
      stored = storyRoles.get(story.id);
    } catch (error) {
      if (!(error instanceof BztError) || error.code !== "NOT_FOUND")
        throw error;
    }
    return snapshot(
      story,
      type,
      resolveStoryRoles({ story, stored }).maintainer,
    );
  }

  return {
    async readTarget({ id, product, type }, lifecycle) {
      if (type === "task")
        return taskLifecycleSnapshot(await readTask(id, product), product);
      if (type === "requirement")
        return storySnapshot((await readRequirement(id, product)).story, type);
      if (type === "story" && lifecycle)
        return storySnapshot((await readStoryV2(id, product)).story, type);
      if (type !== "story")
        throw new BztError("INVALID_INPUT", "此操作只支持研发需求。");
      return storySnapshot(await readStory(id, product), type);
    },
    async write({ opId, step, id, priorPlan, lifecycle }) {
      const capability = {
        channel: options.channel ?? "mcp",
        instanceVersion,
      } satisfies Parameters<typeof assertCapabilityExecutable>[1];
      assertCapabilityExecutable(step.action, capability);
      const fields = Object.fromEntries(
        Object.entries(step.fields).map(([key, field]) => [key, field.value]),
      );
      // 通知意图属于操作计划，禅道指派接口只接受账号与原因。
      delete fields.notify;
      delete fields.priorActionId;
      delete fields.priorEffortId;
      delete fields.priorEffortRevision;
      delete fields.priorTaskRevision;
      delete fields.expectedRealStartedAt;
      delete fields.expectedConsumed;
      delete fields.expectedEditFacts;
      delete fields.expectedEditLeft;
      delete fields.priorInvariant;
      const storyWorkflow =
        step.action === "story.submitReview" || step.action === "story.review";
      if (!storyWorkflow && step.action !== "story.change")
        delete fields.priorVersion;
      if (storyWorkflow && !lifecycle)
        throw new BztError(
          "PERMISSION_DENIED",
          "审核须使用人工生命周期操作。",
          { phase: "pre_send" },
        );
      const expectedStatus = fields.expectedStatus;
      delete fields.expectedStatus;
      const writeOptions = {
        opId,
        instanceVersion,
        channel: capability.channel,
      };
      if (step.type === "task") {
        let receipt;
        if (step.action === "task.create" && id === undefined) {
          const story = await readStory(requireId(fields.story), step.product);
          const execution = requireId(fields.execution);
          if (!story.executions.some(({ id }) => id === execution))
            throw new BztError(
              "RULE_VIOLATION",
              "需求尚未关联到任务所属执行。",
            );
          // title 供执行器反查，禅道任务配方只接收 name。
          delete fields.title;
          receipt = await createTask(client, execution, fields, writeOptions);
        } else if (step.action === "task.close") {
          const task = await readTask(requireId(id), step.product);
          const assertCurrent = (current: typeof task) => {
            assertTaskWriteBasis(current, step);
            assertTaskCloseReadbackBasis(current, step);
          };
          assertCurrent(task);
          receipt = await closeTask(
            client,
            task.id,
            {
              ...writeOptions,
              doneOnly: fields.doneOnly === true,
              assertCurrent,
            },
            expectedStatus === "closed",
          );
        } else if (step.action === "task.create.subtask" && id === undefined) {
          const parentId = requireId(fields.parent);
          const workState = await getTaskWorkState(
            client,
            requireId(fields.execution),
          ).catch(() => {
            throw new BztError(
              "PERMISSION_DENIED",
              "无法确认当前执行仍可安全拆分。",
            );
          });
          const parent = await readTask(parentId, step.product);
          if (
            parent.story !== fields.story ||
            parent.execution !== fields.execution ||
            (parent.module != null && parent.module !== fields.module) ||
            parent.parent !== null ||
            !["wait", "doing", "pause"].includes(parent.status)
          )
            throw new BztError(
              "PERMISSION_DENIED",
              "任务父级或所属范围已变化。",
            );
          try {
            assertTaskSubtaskExecution(parent, workState);
          } catch {
            throw new BztError(
              "PERMISSION_DENIED",
              "无法确认当前执行和父任务仍可安全拆分。",
            );
          }
          delete fields.title;
          receipt = await writeTaskLifecycle(
            client,
            step.action,
            parent.id,
            fields,
            writeOptions,
          );
        } else {
          let task = await readTask(requireId(id), step.product);
          if (step.action === "task.edit") {
            try {
              assertTaskEditFacts(
                task,
                typeof fields.estimate === "number"
                  ? fields.estimate
                  : undefined,
              );
            } catch {
              throw new BztError(
                "PERMISSION_DENIED",
                "禅道普通编辑可能改动实际事实，已停止派发。",
              );
            }
          }
          if (needsRunningTaskScope(step.action)) {
            try {
              assertTaskWorkStarted(
                task,
                await getTaskWorkState(client, task.execution),
              );
            } catch {
              throw new BztError(
                "PERMISSION_DENIED",
                "无法确认任务上级均已开始，已停止派发。",
              );
            }
          }
          if (step.action === "task.recordEffort") {
            const efforts = await getTaskEfforts(client, task.id).catch(() => {
              throw new BztError(
                "PERMISSION_DENIED",
                "无法核验当前工时明细，已停止登记。",
              );
            });
            assertTaskEffortWriteBasis(efforts, step);
          }
          if (needsRunningTaskScope(step.action))
            task = await readTask(task.id, step.product);
          assertTaskWriteBasis(task, step);
          if (step.action === "task.activate" && expectedStatus !== undefined)
            fields.status = expectedStatus;
          receipt = await writeTaskLifecycle(
            client,
            step.action,
            task.id,
            fields,
            writeOptions,
          );
        }
        if (receipt.status === "unknown") return {};
        if (step.action === "task.comment")
          return { actionId: receipt.data.id };
        return { id: receipt.data.id };
      }
      if (
        step.type === "requirement" &&
        step.action === "requirement.linkStory"
      ) {
        const target = requireId(id);
        await readRequirement(target, step.product);
        await readStoryV2(linkTarget(opId, step), step.product);
        const receipt = await linkRequirementStory(
          client,
          target,
          fields,
          writeOptions,
        );
        return receipt.status === "accepted" ? { id: target } : {};
      }

      if (
        step.action === "requirement.unlinkStory" ||
        step.action === "story.unlinkStory"
      ) {
        if (!lifecycle)
          throw new BztError(
            "PERMISSION_DENIED",
            "解除需求关联须使用生命周期预检。",
          );
        const [source, target] = await readUnlinkPair(step, requireId(id));
        assertStoryUnlinkUnchanged(source, target, step);
        const edge = { linkedStoryId: target.story.id };
        const receipt =
          step.action === "requirement.unlinkStory"
            ? await unlinkRequirementStory(
                client,
                source.story.id,
                edge,
                writeOptions,
              )
            : await writeStory(
                client,
                step.action,
                step.product,
                source.story.id,
                edge,
                writeOptions,
              );
        return receipt.status === "accepted" ? { id: source.story.id } : {};
      }

      if (fields.category === "design" && step.action !== "story.edit.fields")
        assertCapabilityExecutable("story.create.design", capability);
      if (fields.feedbackBy !== undefined)
        assertCapabilityExecutable("story.create.feedbackBy", capability);
      if (step.type !== "story")
        throw new BztError("INVALID_INPUT", "此操作只支持研发需求。");
      if (step.action === "story.linkExecution") {
        const receipt = await linkStoryToExecution(
          client,
          requireId(fields.execution),
          step.product,
          requireId(id),
          writeOptions,
        );
        return receipt.status === "accepted" ? { id: receipt.data.id } : {};
      }
      if (step.action === "story.linkStory") {
        const target = linkTarget(opId, step);
        const linked = lifecycle
          ? (await readStoryV2(target, step.product)).story
          : await getStoryDetail(client, target);
        if (linked.id !== target || linked.deleted)
          throw new BztError("NOT_FOUND", "未找到待关联的需求。");
        delete fields.derivesFrom;
        delete fields.pairFromStep;
        fields.stories = [target];
      }
      if (id !== undefined) {
        const target = lifecycle
          ? (await readStoryV2(id, step.product)).story
          : await readStory(id, step.product);
        if (
          step.action === "story.submitReview" ||
          step.action === "story.review"
        )
          assertStoryReviewReadbackBasis(target, step, step.action);
        if (
          lifecycle &&
          step.action === "story.activate" &&
          target.status !== "draft"
        )
          throw new BztError("PERMISSION_DENIED", "需求状态已变化，不能激活。");
        if (step.action === "story.assign" && target.status === "closed")
          throw new BztError("RULE_VIOLATION", "已关闭的需求不能重新指派。", {
            phase: "pre_send",
          });
        if (
          step.action === "story.assign" &&
          target.assignedTo === fields.assignedTo &&
          !(typeof fields.comment === "string" && fields.comment.trim() !== "")
        )
          return { id };
        if (
          step.action === "story.edit" &&
          fields.title !== undefined &&
          fields.title !== target.title
        )
          throw new BztError(
            "CAPABILITY_UNVERIFIED",
            "已验证的编辑配方只允许修改关键词或计划。",
          );
        if (step.action === "story.edit" && fields.plan !== undefined) {
          const { plan } = await getPlanDetail(client, requireId(fields.plan));
          if (
            plan.product !== step.product ||
            plan.deleted ||
            plan.status === "closed" ||
            (step.fromStep !== undefined &&
              (plan.parent === null || plan.parent === -1))
          )
            throw new BztError(
              "RULE_VIOLATION",
              "L3 计划不在目标产品内、已删除或已关闭，未执行挂接。",
            );
          if (step.fromStep !== undefined) {
            if (target.status !== "draft")
              throw new BztError(
                "PERMISSION_DENIED",
                "仅能给本次创建的草稿自动挂接 L3 计划。",
              );
            if (target.plan?.includes(plan.id)) return { id };
            if (target.plan?.some((value) => !priorPlan?.includes(value)))
              throw new BztError(
                "RULE_VIOLATION",
                "需求已挂接其他计划，未覆盖现有归属。",
                { phase: "pre_send" },
              );
          }
        }
      }
      const receipt = await writeStory(
        client,
        step.action,
        step.product,
        id,
        fields,
        { opId, instanceVersion },
      );
      if (receipt.status === "unknown") return {};
      if (step.action === "story.comment") return { actionId: receipt.data.id };
      return { id: receipt.data.id };
    },
    async readback(request) {
      const { opId, step, zentaoId, actionId, attemptedAt } = request;
      if (zentaoId === undefined) return { verified: false };
      if (step.type === "task") {
        const task = await readTask(zentaoId, step.product);
        const { fields } = step;
        const stage =
          typeof fields.desc?.value === "string"
            ? visibleStage(fields.desc.value)
            : undefined;
        const estimate = fields.estimate?.value;
        const efforts =
          step.action === "task.recordEffort"
            ? await getTaskEfforts(client, task.id)
            : undefined;
        const verified =
          step.action !== "task.create"
            ? taskCandidateMatches(task, request, account, efforts)
            : task.name === fields.name?.value &&
              task.execution === fields.execution?.value &&
              task.story === fields.story?.value &&
              task.module === fields.module?.value &&
              task.type === fields.type?.value &&
              task.assignedTo === fields.assignedTo?.value &&
              task.pri === fields.pri?.value &&
              task.estStarted === fields.estStarted?.value &&
              task.deadline === fields.deadline?.value &&
              (estimate === undefined || task.estimate === estimate) &&
              task.parent === null &&
              task.mode !== "multi" &&
              task.mode !== "linear" &&
              task.openedBy === account &&
              (task.product == null || task.product === step.product) &&
              stage !== undefined &&
              visibleStage(task.desc) === stage;
        return verified
          ? {
              verified,
              snapshot: taskLifecycleSnapshot(task, step.product),
              ...(step.action === "task.create.subtask" && task.parent !== null
                ? {
                    relatedSnapshot: taskLifecycleSnapshot(
                      await readTask(task.parent, step.product),
                      step.product,
                    ),
                  }
                : {}),
            }
          : { verified };
      }
      if (
        step.type === "requirement" &&
        step.action === "requirement.linkStory"
      ) {
        const [requirement, story] = await Promise.all([
          readRequirement(zentaoId, step.product),
          readStoryV2(linkTarget(opId, step), step.product),
        ]);
        const verified =
          (requirement.story.linkStories?.includes(story.story.id) ||
            requirement.relations.some(
              ({ id, type }) => id === story.story.id && type === "story",
            )) &&
          (story.story.linkRequirements?.includes(zentaoId) ||
            story.relations.some(
              ({ id, type }) => id === zentaoId && type === "requirement",
            ));
        return verified
          ? { verified, snapshot: storySnapshot(requirement.story, step.type) }
          : { verified };
      }
      if (
        step.action === "story.unlinkStory" ||
        step.action === "requirement.unlinkStory"
      ) {
        if (!request.lifecycle) return { verified: false };
        const [source, target] = await readUnlinkPair(step, zentaoId);
        const evidence = storyUnlinkEvidence(source, target);
        return evidence !== undefined &&
          evidence.before === step.fields.expectedRelations?.value
          ? {
              verified: true,
              snapshot: storySnapshot(source.story, step.type),
              relatedSnapshot: storySnapshot(target.story, "story"),
            }
          : { verified: false };
      }
      const detail = request.lifecycle
        ? await readStoryV2(zentaoId, step.product)
        : undefined;
      const legacy =
        detail === undefined
          ? await readStory(zentaoId, step.product)
          : undefined;
      const story = detail?.story ?? legacy;
      if (story === undefined) return { verified: false };
      let verified: boolean;
      switch (step.action) {
        case "story.create":
        case "story.create.design":
        case "story.create.feedbackBy":
          verified = legacy !== undefined && createdStoryMatches(legacy, step);
          break;
        case "story.assign":
          verified = story.assignedTo === step.fields.assignedTo?.value;
          break;
        case "story.activate":
          verified = story.status === "active";
          break;
        case "story.edit":
          verified =
            (step.fields.keywords === undefined ||
              (story.keywords ?? "") === step.fields.keywords.value) &&
            (step.fields.plan === undefined ||
              story.plan?.includes(requireId(step.fields.plan.value)) === true);
          break;
        case "story.edit.fields":
        case "story.reopen":
          verified = storyCandidateMatches(story, step);
          break;
        case "story.change":
          verified =
            detail !== undefined &&
            storyCandidateMatches(story, step) &&
            matchingNewAction(detail.actions, request, account, "changed");
          break;
        case "story.submitReview":
          verified =
            detail !== undefined &&
            matchesStoryReviewSubmission(detail, request, account);
          break;
        case "story.review": {
          const view = detail ?? (await readStoryV2(zentaoId, step.product));
          verified = matchesStoryReviewConclusion(view, request, account);
          break;
        }
        case "story.close":
          verified =
            story.status === "closed" &&
            story.closedReason === step.fields.closedReason?.value;
          break;
        case "story.linkExecution":
          verified = story.executions.some(
            ({ id }) => id === step.fields.execution?.value,
          );
          break;
        case "story.linkStory": {
          const target = linkTarget(opId, step);
          const [from, to] = await Promise.all([
            detail ?? getStoryDetailV2(client, zentaoId),
            getStoryDetailV2(client, target),
          ]);
          verified =
            from.story.id === zentaoId &&
            from.story.product === step.product &&
            to.story.id === target &&
            !to.story.deleted &&
            from.relations.some(
              ({ id, type }) => id === target && type === "story",
            ) &&
            to.relations.some(
              ({ id, type }) => id === zentaoId && type === "story",
            );
          break;
        }
        case "story.comment": {
          if (step.fields.priorActionId !== undefined) {
            verified = matchingNewAction(
              (detail ?? (await readStoryV2(zentaoId, step.product))).actions,
              request,
              account,
              "commented",
            );
            break;
          }
          const comment = step.fields.comment?.value;
          if (typeof comment !== "string") return { verified: false };
          let actions = legacy?.actions;
          if (actions === undefined) {
            const detail = await getStoryDetailV2(client, zentaoId);
            if (
              detail.story.id !== zentaoId ||
              detail.story.product !== step.product
            )
              return { verified: false };
            actions = detail.actions;
          }
          const commentSince =
            attemptedAt === undefined
              ? undefined
              : Math.floor(attemptedAt / 1000) * 1000 - commentSkewMs;
          verified =
            actions.filter(
              (action) =>
                action.actor === account &&
                (actionId === undefined
                  ? action.date !== null &&
                    commentSince !== undefined &&
                    action.date >= commentSince
                  : action.id === actionId) &&
                (action.comment?.trim() === comment.trim() ||
                  action.comment?.trim() === `<p>${comment.trim()}</p>`),
            ).length === 1;
          break;
        }
        default:
          return { verified: false };
      }
      return verified
        ? { verified, snapshot: storySnapshot(story, step.type) }
        : { verified };
    },
    async reverseLookup({
      type,
      product,
      title,
      createdBy,
      since,
      until,
      execution,
      parent,
    }) {
      if (type === "task" && execution !== undefined) {
        const { items, truncated } = await listExecutionTasks(
          client,
          execution,
        );
        const matches = [];
        for (const task of items) {
          const createdAt = task.openedDate;
          if (
            task.deleted ||
            task.execution !== execution ||
            (parent !== undefined && task.parent !== parent) ||
            (task.product != null && task.product !== product) ||
            task.name !== title ||
            task.openedBy !== createdBy ||
            createdAt == null ||
            createdAt < since ||
            createdAt > until
          )
            continue;
          // Multiple candidates must stay unknown even if only one matches readback.
          matches.push({ id: task.id, product, title, createdBy, createdAt });
        }
        return { complete: !truncated, matches };
      }
      if (type !== "story") return { complete: false, matches: [] };
      const { items, truncated } = await listProductStories(
        client,
        product,
        "all",
      );
      const matches = items.flatMap((story) => {
        const createdAt = story.openedDate;
        if (
          story.deleted ||
          story.product !== product ||
          story.title !== title ||
          story.openedBy !== createdBy ||
          createdAt == null ||
          createdAt < since ||
          createdAt > until
        )
          return [];
        return [{ id: story.id, product, title, createdBy, createdAt }];
      });
      return { complete: !truncated, matches };
    },
  };
}
