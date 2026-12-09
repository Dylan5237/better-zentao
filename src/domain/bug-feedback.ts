import { normalizeFeedbackMatchText } from "../core/principal.ts";
import { normalizeForPrivacyCheck } from "../core/dto/notification.ts";
import type { BugDetail } from "../core/dto/bug.ts";
import type { ReleaseDetail } from "../core/dto/release.ts";

export interface FeedbackDirectoryEntry {
  readonly account: string;
  readonly realname: string;
}

export interface ExternalFeedbackPrincipal {
  readonly principalKey: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
}

function matchesExternalName(
  token: string,
  { displayName, aliases }: ExternalFeedbackPrincipal,
): boolean {
  return (
    normalizeFeedbackMatchText(displayName) === token ||
    aliases.some((alias) => normalizeFeedbackMatchText(alias) === token)
  );
}

function matchingFeedbackPrincipals(
  token: string,
  directory: readonly FeedbackDirectoryEntry[],
  externalPrincipals: readonly ExternalFeedbackPrincipal[],
): string[] {
  return [
    ...new Set([
      ...directory
        .filter(
          ({ account, realname }) =>
            account.trim() !== "" &&
            (normalizeFeedbackMatchText(account) === token ||
              normalizeFeedbackMatchText(realname) === token),
        )
        .map(({ account }) => account),
      ...externalPrincipals
        .filter((principal) => matchesExternalName(token, principal))
        .map(({ principalKey }) => principalKey),
    ]),
  ].sort();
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
  externalPrincipals: readonly ExternalFeedbackPrincipal[] = [],
): BugFeedbackReporter {
  const text = normalizeFeedbackMatchText(feedbackBy ?? "");
  if (text === "") return { status: "missing" };
  // Legacy single-recipient reads prefer an exact account. Cross-directory
  // reads require uniqueness across all recognized matching names.
  const exact =
    externalPrincipals.length === 0
      ? [
          ...new Set(
            directory
              .filter(
                ({ account }) => normalizeFeedbackMatchText(account) === text,
              )
              .map(({ account }) => account),
          ),
        ]
      : [];
  const candidates =
    exact.length > 0
      ? exact.sort()
      : matchingFeedbackPrincipals(text, directory, externalPrincipals);
  if (candidates.length > 1) return { status: "ambiguous", candidates };
  const account = candidates[0];
  return account === undefined
    ? { status: "unresolved" }
    : { status: "resolved", account };
}

export function resolveBugFeedbackReporters(
  feedbackBy: string | null | undefined,
  directory: readonly FeedbackDirectoryEntry[],
  includeAliases = false,
  externalPrincipals: readonly ExternalFeedbackPrincipal[] = [],
): {
  readonly resolved: readonly { token: string; account: string }[];
  readonly unresolved: readonly {
    token: string;
    reason: "ambiguous" | "unresolved";
    candidates?: readonly string[];
  }[];
} {
  const raw = feedbackBy ?? "";
  const length = [...raw].length;
  const pieces = (
    raw.match(/(?:&(?:amp|lt|gt|quot|#039);|[^,，、;；/\r\n])+/gu) ?? []
  )
    .map(normalizeFeedbackMatchText)
    .filter(Boolean);
  const tokens = new Set(pieces);
  const suspectTail = length === 100 ? pieces.at(-1) : undefined;
  const resolved = new Map<string, { token: string; account: string }>();
  const unresolved: {
    token: string;
    reason: "ambiguous" | "unresolved";
    candidates?: readonly string[];
  }[] = [];
  for (const token of tokens) {
    if (
      length > 100 ||
      token === suspectTail ||
      /&(?:amp|lt|gt|quot|#039);/u.test(token)
    ) {
      unresolved.push({ token, reason: "unresolved" });
      continue;
    }
    const candidates = matchingFeedbackPrincipals(
      token,
      directory,
      externalPrincipals,
    );
    const account = candidates[0];
    if (candidates.length === 1 && account !== undefined) {
      const key = includeAliases ? token : account;
      if (!resolved.has(key)) resolved.set(key, { token, account });
    } else if (candidates.length > 1) {
      unresolved.push({
        token,
        reason: "ambiguous",
        candidates,
      });
    } else {
      unresolved.push({ token, reason: "unresolved" });
    }
  }
  return { resolved: [...resolved.values()], unresolved };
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
  readonly type: "markdown";
  readonly content: string;
}

interface BugTitleOptions {
  readonly directory?: readonly FeedbackDirectoryEntry[];
  readonly externalPrincipals?: readonly ExternalFeedbackPrincipal[];
  readonly isUnsafe?: (text: string) => boolean;
}

interface BugMessageContext extends BugTitleOptions {
  readonly productName?: string;
  readonly moduleName?: string;
  readonly title?: string;
}

const bracketFeedbackPrefix =
  /^[【[]\s*(?:反馈人|反馈)\s*[：:]\s*[^】\]\r\n]+?[】\]]\s*/u;
const plainFeedbackPrefix = /^反馈人\s*[：:]\s*[^】\]\s,，;；。\r\n]+\s*/u;
const bracketNamePrefix = /^(?:【([^【】\r\n]+)】|\[([^[\]\r\n]+)\])\s*/u;
const privateText =
  /患者|病历|病人|诊疗|诊断|病例|身份证|医保|手机号|住院号|门诊号|姓名|patient|medical[\s._-]*record/iu;
const structuredText =
  /^\s*(?:\{|\[\s*[\[{]|\x60{3}(?:json|xml)\b)|(?:患者(?:姓名|编号)?|病人(?:姓名|编号)?|病历号|身份证号|手机号|诊断结果|patient(?:[\s_-]*(?:name|id|record))|medical[\s_-]*record)\s*["']?\s*[:：=]/iu;
const identifyingText = /(?:\d[\s-]*){7,}|https?:|@/iu;
const maxMarkdownBytes = 2048;
const encoder = new TextEncoder();

function unsafeNotificationText(
  text: string,
  isUnsafe: BugTitleOptions["isUnsafe"],
): boolean {
  return [text, normalizeForPrivacyCheck(text)].some(
    (value) =>
      privateText.test(value) ||
      structuredText.test(value) ||
      identifyingText.test(value) ||
      (isUnsafe?.(value) ?? false),
  );
}

function cleanNotificationLine(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}<>\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 只去掉标题开头的明确反馈标记或目录中可核对的姓名。 */
export function safeBugTitleForNotification(
  rawTitle: string | null | undefined,
  options?: BugTitleOptions,
): { readonly text: string; readonly redacted: boolean } | undefined {
  let remainder = rawTitle?.trim() ?? "";
  while (remainder) {
    const explicit =
      bracketFeedbackPrefix.exec(remainder) ??
      plainFeedbackPrefix.exec(remainder);
    if (explicit) {
      remainder = remainder.slice(explicit[0].length);
      continue;
    }
    const prefix = bracketNamePrefix.exec(remainder);
    if (!prefix) break;
    const name = (prefix[1] ?? prefix[2])?.trim();
    if (
      !name ||
      (!options?.directory?.some(
        ({ account, realname }) =>
          account.trim() !== "" &&
          (account.trim() === name || realname.trim() === name),
      ) &&
        !options?.externalPrincipals?.some((principal) =>
          matchesExternalName(normalizeFeedbackMatchText(name), principal),
        ))
    )
      break;
    remainder = remainder.slice(prefix[0].length);
  }
  const clean = cleanNotificationLine(remainder);
  if (!clean) return;
  if (
    unsafeNotificationText(remainder, options?.isUnsafe) ||
    (clean !== remainder && unsafeNotificationText(clean, options?.isUnsafe))
  )
    return { text: "标题含敏感信息，请到工作台查看", redacted: true };
  const points = [...clean];
  return {
    text: points.length > 60 ? points.slice(0, 59).join("") + "…" : clean,
    redacted: false,
  };
}

function safeLabel(text: string | undefined, context: BugMessageContext) {
  if (!text?.trim()) return "";
  const clean = cleanNotificationLine(text);
  if (
    unsafeNotificationText(text.trim(), context.isUnsafe) ||
    (clean !== text && unsafeNotificationText(clean, context.isUnsafe))
  )
    return "";
  return clean;
}

/** 对消息的可变字段按完整码点和转义单元计算字节。 */
function markdownField(text: string, maxBytes: number): string {
  let result = "";
  let bytes = 0;
  for (const point of text) {
    const fragment = /[\\\x60*_[\]~]/u.test(point) ? "\\" + point : point;
    bytes += encoder.encode(fragment).length;
    if (bytes > maxBytes) break;
    result += fragment;
  }
  return result;
}

function bugMessageLines(bugId: number, context: BugMessageContext) {
  // 给产品和模块各预留固定上限，剩余空间优先给标题及版本行。
  const product = markdownField(safeLabel(context.productName, context), 480);
  const module = markdownField(safeLabel(context.moduleName, context), 480);
  const title = safeBugTitleForNotification(context.title, context);
  const issue = title
    ? title.redacted
      ? `> 问题：#${bugId}（${title.text}）`
      : `> 问题：#${bugId} ${markdownField(title.text, 240)}`
    : `> 编号：Bug #${bugId}`;
  return { product, lines: module ? [issue, `> 模块：${module}`] : [issue] };
}

export function buildBugAcceptedMessage(
  bugId: number,
  context: BugMessageContext = {},
): BugNotificationMessage {
  const { product, lines } = bugMessageLines(bugId, context);
  return {
    type: "markdown",
    content: [
      `**【Bug 已受理】${product || "反馈进度更新"}**`,
      ...lines,
      '> 状态：<font color="info">已受理</font>',
      "您反馈的问题已确认为 BUG，已受理。",
      '<font color="comment">后续处理进展可在禅道工作台查看。</font>',
    ].join("\n"),
  };
}

export function buildBugReleasedMessage(
  bugId: number,
  releaseName: string,
  context: BugMessageContext = {},
): BugNotificationMessage {
  const { product, lines } = bugMessageLines(bugId, context);
  const prefix = [
    `**【Bug 已发布】${product ? product + " · " : ""}请协助验收**`,
    ...lines,
    '> 版本：<font color="info">',
  ].join("\n");
  const suffix =
    '</font>\n<font color="comment">请协助验收；如仍有问题请按原渠道反馈。</font>';
  const release = markdownField(
    safeLabel(releaseName, context) || "版本名称请到工作台查看",
    maxMarkdownBytes - encoder.encode(prefix + suffix).length,
  );
  return {
    type: "markdown",
    content: prefix + release + suffix,
  };
}
