import type { BugDetail } from "../core/dto/bug.ts";
import type { ReleaseDetail } from "../core/dto/release.ts";

export interface FeedbackDirectoryEntry {
  readonly account: string;
  readonly realname: string;
}

export type BugFeedbackReporter =
  | { readonly status: "resolved"; readonly account: string }
  | { readonly status: "missing" }
  | { readonly status: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly status: "unresolved" };

/**
 * 反馈人只认结构化 `feedbackBy`：精确账号，或全目录唯一的中文显示名。
 * 不做模糊、子串或拼音匹配，避免把通知发错人。
 */
export function resolveBugFeedbackReporter(
  feedbackBy: string | null | undefined,
  directory: readonly FeedbackDirectoryEntry[],
): BugFeedbackReporter {
  const text = typeof feedbackBy === "string" ? feedbackBy.trim() : "";
  if (text === "") return { status: "missing" };
  if (directory.some(({ account }) => account === text))
    return { status: "resolved", account: text };
  const matchedAccounts = [
    ...new Set(
      directory
        .filter(({ realname }) => realname.trim() === text)
        .map(({ account }) => account.trim())
        .filter((account) => account !== ""),
    ),
  ];
  if (matchedAccounts.length >= 2)
    return { status: "ambiguous", candidates: [...matchedAccounts].sort() };
  if (matchedAccounts.length === 1)
    for (const account of matchedAccounts)
      return { status: "resolved", account };
  return { status: "unresolved" };
}

export type HistoricalFeedbackHint =
  | { readonly status: "needs_manual_confirm"; readonly candidateText: string }
  | { readonly status: "none" };

const bracketFeedback =
  /[【[]\s*(?:反馈人|反馈)\s*[：:]\s*([^】\]\r\n]+?)\s*[】\]]/u;
const plainFeedback = /反馈人\s*[：:]\s*([^】\]\s,，;；。\r\n]+)/u;
const identityBrackets = /【([^【】\r\n]+)】|\[([^\[\]\r\n]+)\]/gu;

/** 历史标题约定只作离线回填提示，调用方必须人工确认，永不自动通知。 */
export function extractHistoricalFeedbackHint(
  title: string,
  directory?: readonly FeedbackDirectoryEntry[],
): HistoricalFeedbackHint {
  const bracket = bracketFeedback.exec(title)?.[1]?.trim();
  const plain = bracket || plainFeedback.exec(title)?.[1]?.trim();
  if (plain) return { status: "needs_manual_confirm", candidateText: plain };
  if (directory) {
    for (const [, fullWidth, square] of title.matchAll(identityBrackets)) {
      const candidate = (fullWidth ?? square ?? "").trim();
      if (!candidate || [...candidate].length > 30) continue;
      const named = directory.filter(
        ({ realname, account }) =>
          realname.trim() === candidate && account.trim() !== "",
      );
      if (new Set(named.map(({ account }) => account.trim())).size === 1)
        return { status: "needs_manual_confirm", candidateText: candidate };
    }
  }
  return { status: "none" };
}

export type AcceptanceBug = Pick<
  BugDetail,
  "product" | "status" | "resolution" | "resolvedBuildId" | "deleted"
>;

export type AcceptanceRelease = Pick<
  ReleaseDetail,
  "id" | "name" | "product" | "status" | "deleted" | "buildIds"
> & { readonly releasedDate?: string | null };

export type BugReleaseAcceptance =
  | {
      readonly eligible: true;
      readonly releaseId: number;
      readonly releaseName: string;
      readonly resolvedBuildId: number;
    }
  | { readonly eligible: false; readonly reason: string };

export function isFormallyPublishedRelease(
  {
    status,
    deleted,
    releasedDate,
  }: Pick<AcceptanceRelease, "status" | "deleted" | "releasedDate">,
  today?: string,
): boolean {
  return (
    status === "normal" &&
    !deleted &&
    (!today || !releasedDate || releasedDate <= today)
  );
}

/**
 * 四道门：未删除且已修复；构建为正整数；同产品未删除的发布包含该构建；
 * 发布状态为 normal。计划日期或构建名称都不能推断为已发布。
 */
export function evaluateBugReleaseAcceptance(
  bug: AcceptanceBug,
  releases: readonly AcceptanceRelease[],
  today?: string,
): BugReleaseAcceptance {
  if (bug.deleted === true) return { eligible: false, reason: "bug_deleted" };
  if (bug.resolution !== "fixed")
    return { eligible: false, reason: "bug_not_fixed" };
  const buildId = bug.resolvedBuildId;
  if (typeof buildId !== "number" || buildId <= 0)
    return { eligible: false, reason: "missing_resolved_build" };
  const matches = releases.filter(
    (release) =>
      release.product === bug.product &&
      release.deleted !== true &&
      release.buildIds.includes(buildId),
  );
  if (matches.length === 0)
    return { eligible: false, reason: "release_not_found" };
  let chosen: AcceptanceRelease | undefined;
  for (const release of matches) {
    if (!isFormallyPublishedRelease(release, today)) continue;
    if (chosen === undefined || release.id < chosen.id) chosen = release;
  }
  if (chosen === undefined)
    return { eligible: false, reason: "release_not_published" };
  return {
    eligible: true,
    releaseId: chosen.id,
    releaseName: chosen.name,
    resolvedBuildId: buildId,
  };
}

export interface BugNotificationMessage {
  readonly type: "text";
  readonly content: string;
}

/** 模板只含 Bug 编号；标题、步骤、患者资料和研发流程永不进入通知。 */
export function buildBugAcceptedMessage(bugId: number): BugNotificationMessage {
  return { type: "text", content: `Bug #${bugId} 已受理。` };
}

export function buildBugReleasedMessage(
  bugId: number,
  releaseName: string,
): BugNotificationMessage {
  return {
    type: "text",
    content: `Bug #${bugId} 已在版本「${releaseName.trim()}」正式发布，请协助验收；如仍有问题请按原渠道反馈。`,
  };
}
