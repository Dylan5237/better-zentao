import { BztError } from "../core/errors.ts";

export type CapabilityState =
  "verified" | "unverified" | "disabled" | "cli-only";

type Registration = { readonly id: string; readonly note?: string } & (
  | { readonly state: "verified"; readonly verifiedOn: string }
  | { readonly state: Exclude<CapabilityState, "verified"> }
);

// docs/06 §7。新增验证结论时须同步回读证据和契约测试。
const registrations = [
  {
    id: "story.create",
    state: "verified",
    verifiedOn: "22.6",
    note: "v2/stories，reviewer=[]、status=draft、可见微标签",
  },
  {
    id: "story.create.plan",
    state: "unverified",
    note: "22.6 v2/stories 创建时忽略 plan，改由 story.edit 挂接计划",
  },
  {
    id: "story.create.feedbackBy",
    state: "verified",
    verifiedOn: "22.6",
    note: "创建后反馈者文本回读一致",
  },
  {
    id: "story.create.design",
    state: "verified",
    verifiedOn: "22.6",
    note: "category=design",
  },
  { id: "story.assign", state: "verified", verifiedOn: "22.6" },
  {
    id: "story.edit",
    state: "verified",
    verifiedOn: "22.6",
    note: "v1 PUT 已验证改关键词和计划；不修改 spec 正文",
  },
  {
    id: "story.activate",
    state: "verified",
    verifiedOn: "22.6",
    note: "v1 PUT status=active，从草稿激活",
  },
  {
    id: "story.linkExecution",
    state: "verified",
    verifiedOn: "22.6",
    note: "v2 execution/linkStory?objectID={id}，仅接受 active 需求",
  },
  {
    id: "story.close",
    state: "verified",
    verifiedOn: "22.6",
    note: "v1 close，已验证关闭原因为 cancel",
  },
  {
    id: "story.close.done",
    state: "unverified",
    note: "完成关闭的独立写入及回读待 #29 验证",
  },
  {
    id: "story.close.duplicate",
    state: "unverified",
    note: "重复关闭的独立写入及回读待验",
  },
  {
    id: "story.close.postponed",
    state: "unverified",
    note: "延期关闭的独立写入及回读待验",
  },
  {
    id: "story.close.willnotdo",
    state: "unverified",
    note: "不做关闭的独立写入及回读待验",
  },
  {
    id: "story.comment",
    state: "verified",
    verifiedOn: "22.6",
    note: "v2 action/comment，需求动作列表回读评论",
  },
  {
    id: "requirement.linkStory",
    state: "unverified",
    note: "#29 尚无可用用户需求，待验证",
  },
  {
    id: "story.linkStory",
    state: "verified",
    verifiedOn: "22.6",
    note: "v2 story/linkStory?storyID={id}，v2/story/view relations.story 双向回读",
  },
  {
    id: "task.create",
    state: "verified",
    verifiedOn: "22.6",
    note: "v1 executions/{id}/tasks 单级任务与可见 [bzt:stage=...] 标签；L4 子任务 v2 batchCreate 待验",
  },
  {
    id: "task.close",
    state: "verified",
    verifiedOn: "22.6",
    note: "v2 task/close?taskID={id}，未开始/进行中任务需先 v2 task/cancel",
  },
  {
    id: "release.read",
    state: "unverified",
    note: "v1/products/{id}/releases 仅实测空列表，非空结构待验证",
  },
  { id: "task.finish", state: "disabled", note: "事实性字段，禁止代填" },
  { id: "bug.create", state: "disabled" },
  { id: "story.delete", state: "cli-only" },
  {
    id: "story.edit.fields",
    state: "unverified",
    note: "候选 PUT v1/stories/{id}，title/pri/module/category 待 #29 回读",
  },
  {
    id: "story.change",
    state: "unverified",
    note: "原生变更表单保存待提交，必需审核配置、版本时间及保留字段待 #29 回读",
  },
  {
    id: "story.submitReview",
    state: "unverified",
    note: "原生送审需选择合资格测试审核人，实例写入与回读待 #29 核定",
  },
  {
    id: "story.unlinkStory",
    state: "unverified",
    note: "原生 story/linkStory 的 remove 分支待 #29 实测双向回读",
  },
  {
    id: "requirement.unlinkStory",
    state: "unverified",
    note: "原生 requirement/linkStory 的 remove 分支待 #29 实测双向回读",
  },
  {
    id: "story.review",
    state: "unverified",
    note: "候选 POST v2/story/review，审核结论及状态待 #29 回读",
  },
  {
    id: "story.reopen",
    state: "unverified",
    note: "候选 POST v2/story/activate，关闭后重开待 #29 回读",
  },
  {
    id: "task.create.subtask",
    state: "unverified",
    note: "候选 POST v2/task/batchCreate，上次返回 fail，L4 父子关系待 #29 回读",
  },
  {
    id: "task.edit",
    state: "unverified",
    note: "候选 PUT v1/tasks/{id}，计划字段和迭代归属待 #29 回读",
  },
  {
    id: "task.assign",
    state: "unverified",
    note: "候选 POST v2/task/assignTo，单账号指派待 #29 回读",
  },
  {
    id: "task.start",
    state: "unverified",
    note: "候选 POST v2/task/start，状态和服务端事实待 #29 回读",
  },
  {
    id: "task.pause",
    state: "unverified",
    note: "候选 POST v2/task/pause，待 #29 回读",
  },
  {
    id: "task.restart",
    state: "unverified",
    note: "候选 POST v2/task/restart，待 #29 回读",
  },
  {
    id: "task.cancel",
    state: "unverified",
    note: "候选 POST v2/task/cancel，独立取消待 #29 回读，不改变 task.close 的既有复合配方",
  },
  {
    id: "task.activate",
    state: "unverified",
    note: "候选 POST v2/task/activate，恢复状态待 #29 回读",
  },
  {
    id: "task.comment",
    state: "unverified",
    note: "候选 POST v2/action/comment (task)，动作回读待 #29 验证",
  },
  {
    id: "task.recordEffort",
    state: "unverified",
    note: "候选 POST/GET v1/tasks/{id}/estimate（原厂工时表单），仅人工 CLI，工时明细待 #29 回读",
  },
] as const satisfies readonly Registration[];

export type CapabilityId = (typeof registrations)[number]["id"];

export interface Capability {
  readonly id: CapabilityId;
  readonly state: CapabilityState;
  readonly verifiedOn?: string;
  readonly note?: string;
  readonly needsReverification?: true;
}

const capabilities: readonly Capability[] = Object.freeze(
  registrations.map((registration) => Object.freeze(registration)),
);

const reverificationMessage =
  "实例版本与已验证版本不一致，写能力需要重新验证。";

function forVersion(capability: Capability, version?: string): Capability {
  if (
    version === undefined ||
    capability.state !== "verified" ||
    capability.id === "release.read" ||
    capability.verifiedOn === version
  ) {
    return capability;
  }
  return Object.freeze({
    ...capability,
    state: "unverified",
    note: reverificationMessage,
    needsReverification: true,
  });
}

export function listCapabilities(): readonly Capability[] {
  return capabilities;
}

export function getCapability(id: string, version?: string): Capability {
  const capability = capabilities.find((entry) => entry.id === id);
  if (capability === undefined) {
    throw new BztError("INVALID_INPUT", "未知禅道能力。");
  }
  return forVersion(capability, version);
}

export function resolveCapabilitiesForVersion(
  version: string,
): readonly Capability[] {
  return Object.freeze(
    capabilities.map((capability) => forVersion(capability, version)),
  );
}

export function assertCapabilityExecutable(
  id: string,
  options: Readonly<{ channel?: "mcp" | "cli"; instanceVersion?: string }> = {},
): Capability {
  const capability = getCapability(id, options.instanceVersion);
  const details = { capability: capability.id };
  if (capability.state === "unverified") {
    throw new BztError(
      "CAPABILITY_UNVERIFIED",
      capability.needsReverification
        ? reverificationMessage
        : "该能力尚未在产品 #29 验证。",
      details,
    );
  }
  if (capability.state === "disabled") {
    throw new BztError(
      "CAPABILITY_DISABLED",
      "该能力已禁用，请在禅道操作。",
      details,
    );
  }
  if (capability.state === "cli-only" && options.channel !== "cli") {
    throw new BztError(
      "CAPABILITY_CLI_ONLY",
      "该能力仅允许通过 CLI 使用。",
      details,
    );
  }
  return capability;
}
