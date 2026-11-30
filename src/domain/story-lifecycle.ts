import { BztError } from "../core/errors.ts";

export const storyNativeStatuses = [
  "draft",
  "reviewing",
  "active",
  "changing",
  "closed",
] as const;
export const storyReviewResults = [
  "pass",
  "revert",
  "clarify",
  "reject",
] as const;
export type StoryNativeStatus = (typeof storyNativeStatuses)[number];
export type StoryReviewResult = (typeof storyReviewResults)[number];
export type StoryTransition = "activate" | "reopen";

// docs/04 §3–4: a native workflow transition neither sets a stage nor proves progress.
export function storyLifecycleState(
  status: string,
  stage: string | null,
  progress: string,
) {
  return {
    nativeStatus: storyNativeStatuses.find((item) => item === status) ?? null,
    stage,
    progress,
  };
}

export function storyTransition(
  status: string,
  action: StoryTransition,
): "active" {
  if (status !== ({ activate: "draft", reopen: "closed" } as const)[action]) {
    throw new BztError("RULE_VIOLATION", "当前需求状态不允许此流转。");
  }
  return "active";
}

// CR-010: submitting a draft is a separate candidate action from recording a verdict.
export function storySubmitReviewStatus(status: string): "reviewing" {
  if (status !== "draft")
    throw new BztError("RULE_VIOLATION", "只有草稿需求可以送审。");
  return "reviewing";
}

// Candidate review semantics. Confirmation also requires the recorded verdict, not just this state.
const reviewTransitions = {
  reviewing: {
    pass: "active",
    revert: "draft",
    clarify: "reviewing",
    reject: "closed",
  },
  changing: {
    pass: "active",
    revert: "active",
    clarify: "changing",
    reject: "closed",
  },
} as const;

export function storyReviewStatus(
  status: string,
  result: StoryReviewResult,
): StoryNativeStatus {
  if (status !== "reviewing" && status !== "changing")
    throw new BztError(
      "RULE_VIOLATION",
      "只有评审中或变更中的需求可以记录审核结论。",
    );
  return reviewTransitions[status][result];
}

export function assertStoryEditable(
  status: string,
  formalChange = false,
): void {
  if (
    !(formalChange ? status === "active" : ["draft", "active"].includes(status))
  )
    throw new BztError(
      "RULE_VIOLATION",
      "当前需求状态不允许编辑或发起正式变更。",
    );
}

export function updateStoryVersion(
  keywords: string | null,
  prefix: string,
  version: string,
): string {
  return [
    ...(keywords ?? "")
      .split(/[\s,，、;；]+/u)
      .filter((word) => word && !word.startsWith(prefix)),
    prefix + version,
  ].join(",");
}

export type StoryLifecycleAction =
  | "read"
  | "edit"
  | "planning"
  | "change"
  | "review"
  | "transition"
  | "comment"
  | "link";

// Capability audit §三: product governance, module ownership and personal responsibility are separate.
export function assertStoryAccess(
  role: string,
  action: StoryLifecycleAction,
  scope: {
    readonly account: string;
    readonly maintainer: string | null;
    readonly designLead?: string | undefined;
    readonly proposer?: string | null | undefined;
    readonly feedback: boolean;
    readonly productAllowed: boolean;
  },
): void {
  const {
    account,
    maintainer,
    designLead,
    proposer,
    feedback,
    productAllowed,
  } = scope;
  if (
    productAllowed &&
    ((role === "DM" && account === designLead) ||
      (role === "DS" && account === maintainer && action !== "review") ||
      (role === "PM" && (action === "planning" || action === "read")) ||
      (role === "FB" &&
        (action === "read" || action === "comment") &&
        (account === proposer || feedback)))
  )
    return;
  throw new BztError("PERMISSION_DENIED", "当前职责无权对该需求执行此操作。");
}
