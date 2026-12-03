import { getBugDetail, listProductBugsForLifecycle } from "../api/bug.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import { listUsers } from "../api/org.ts";
import { getReleaseDetail, listProductReleases } from "../api/release.ts";
import type { Clock } from "../core/clock.ts";
import type { Bug, BugDetail } from "../core/dto/bug.ts";
import type { ReleaseDetail } from "../core/dto/release.ts";
import { BztError } from "../core/errors.ts";
import type { BugLifecycleNotifyConfig } from "../core/server-config.ts";
import {
  openBugLifecycleStore,
  type BugLifecycleTrack,
  type BugLifecycleTrackUpdate,
} from "../core/store/bug-lifecycle-store.ts";
import {
  buildBugAcceptedMessage,
  buildBugReleasedMessage,
  evaluateBugReleaseAcceptance,
  resolveBugFeedbackReporter,
  type BugReleaseAcceptance,
  type FeedbackDirectoryEntry,
} from "../domain/bug-feedback.ts";
import type {
  NotificationDeliveryResult,
  NotificationHub,
  NotificationRequest,
  RevalidateDelivery,
} from "./notification-hub.ts";

const defaultMaxPages = 50;
const defaultMaxDetails = 500;

export interface BugLifecycleScanBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
  readonly maxPages?: number;
  readonly maxDetails?: number;
}

export interface BugLifecycleGap {
  readonly source: string;
  readonly reason: string;
}

export interface BugLifecycleScanResult {
  readonly instanceId: string;
  readonly mode: "off" | "dry-run" | "send";
  readonly completeness: "complete" | "partial";
  readonly gaps: readonly BugLifecycleGap[];
  readonly baselineEstablished: boolean;
  readonly acceptedNotified: number;
  readonly releasedNotified: number;
  readonly undeliverable: number;
}

export interface BugLifecycleNotifierOptions {
  readonly instanceId: string;
  readonly client: ZentaoReadClient;
  readonly hub: NotificationHub;
  readonly dataDir: string;
  readonly config: BugLifecycleNotifyConfig;
  readonly clock: Clock;
  readonly maxPages?: number;
  readonly maxDetails?: number;
}

export interface BugLifecycleNotifier {
  scan(boundary?: BugLifecycleScanBoundary): Promise<BugLifecycleScanResult>;
  close(): void;
}

class ProductGap extends Error {
  public constructor(readonly gap: BugLifecycleGap) {
    super(gap.reason);
    this.name = "ProductGap";
  }
}

interface DirectoryState {
  loaded: boolean;
  entries?: readonly FeedbackDirectoryEntry[];
  problem?: string;
}

interface ScanContext {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
  readonly maxPages: number;
  readonly budget: { remaining: number };
  readonly directory: DirectoryState;
}

interface TerminalCancel {
  readonly bugId: number;
  readonly reason: string;
}

interface AcceptancePlan {
  readonly bug: Bug;
  readonly account: string;
  readonly revalidate: RevalidateDelivery;
}

interface ReleasePlan {
  readonly bugId: number;
  readonly account: string;
  readonly verdict: Extract<BugReleaseAcceptance, { eligible: true }>;
  readonly revalidate: RevalidateDelivery;
}

interface ProductOutcome {
  accepted: number;
  released: number;
  undeliverable: number;
}

function feedbackText(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text === undefined || text === "" ? null : text;
}

function describeFailure(action: string, error: unknown): string {
  return error instanceof BztError
    ? `${action}失败（${error.code}）。`
    : `${action}失败。`;
}

function resultUndeliverable(result: NotificationDeliveryResult): boolean {
  return result.state === "failed" || result.state === "cancelled";
}

export function createBugLifecycleNotifier(
  options: BugLifecycleNotifierOptions,
): BugLifecycleNotifier {
  const { instanceId, client, hub, clock, config } = options;
  const store = openBugLifecycleStore({ dataDir: options.dataDir, clock });
  const maxPagesOption = options.maxPages ?? defaultMaxPages;
  const maxDetailsOption = options.maxDetails ?? defaultMaxDetails;
  let closed = false;

  function scopeOf(productId: number): string {
    return `${instanceId}:product:${productId}`;
  }

  function ensureReadable(context: ScanContext): void {
    context.signal?.throwIfAborted();
    if (context.isAuthorized?.() === false)
      throw new BztError("AUTH_FAILED", "当前会话无权继续读取。");
    if (context.roundDeadline !== undefined && clock() >= context.roundDeadline)
      throw new BztError("ZENTAO_TIMEOUT", "本轮读取已达到截止时间。");
  }

  async function readDetail(
    context: ScanContext,
    bugId: number,
  ): Promise<BugDetail> {
    if (context.budget.remaining <= 0)
      throw new ProductGap({
        source: "bugs",
        reason: "详情读取达到本轮上限。",
      });
    context.budget.remaining -= 1;
    ensureReadable(context);
    return getBugDetail(client, bugId, {
      signal: context.signal,
      isAuthorized: context.isAuthorized,
      roundDeadline: context.roundDeadline,
    });
  }

  async function loadReleases(
    context: ScanContext,
    productId: number,
  ): Promise<readonly ReleaseDetail[]> {
    ensureReadable(context);
    try {
      const result = await listProductReleases(client, productId, {
        maxPages: context.maxPages,
        signal: context.signal,
        isAuthorized: context.isAuthorized,
        roundDeadline: context.roundDeadline,
      });
      if (result.truncated)
        throw new ProductGap({
          source: `releases:${productId}`,
          reason: "发布列表分页未读完整。",
        });
      return result.items;
    } catch (error) {
      if (error instanceof ProductGap) throw error;
      throw new ProductGap({
        source: `releases:${productId}`,
        reason: describeFailure("读取产品发布列表", error),
      });
    }
  }

  async function directoryEntries(
    context: ScanContext,
  ): Promise<readonly FeedbackDirectoryEntry[]> {
    const state = context.directory;
    if (state.loaded) {
      if (state.entries !== undefined) return state.entries;
      throw new ProductGap({
        source: "users",
        reason: state.problem ?? "用户目录不可用。",
      });
    }
    state.loaded = true;
    ensureReadable(context);
    try {
      const result = await listUsers(client);
      if (result.truncated)
        throw new ProductGap({
          source: "users",
          reason: "用户目录分页未读完整。",
        });
      state.entries = result.items
        .filter(({ account, deleted }) => account.trim() !== "" && !deleted)
        .map(({ account, realname }) => ({ account, realname }));
      return state.entries;
    } catch (error) {
      if (error instanceof ProductGap) {
        state.problem = error.gap.reason;
        throw error;
      }
      state.problem = describeFailure("读取用户目录", error);
      throw new ProductGap({ source: "users", reason: state.problem });
    }
  }

  function acceptancePlan(
    context: ScanContext,
    productId: number,
    bug: Bug,
    account: string,
  ): AcceptancePlan {
    const revalidate: RevalidateDelivery = async (record, deliverySignal) => {
      try {
        const detail = await getBugDetail(client, bug.id, {
          signal: deliverySignal,
          isAuthorized: context.isAuthorized,
          roundDeadline: context.roundDeadline,
        });
        if (detail.product !== productId)
          return { valid: false, reasonCode: "bug_product_mismatch" };
        if (detail.deleted) return { valid: false, reasonCode: "bug_deleted" };
        return { valid: true };
      } catch (error) {
        if (error instanceof BztError && error.code === "NOT_FOUND")
          return { valid: false, reasonCode: "bug_not_found" };
        throw error;
      }
    };
    return { bug, account, revalidate };
  }

  function releasePlan(
    context: ScanContext,
    bugId: number,
    account: string,
    verdict: Extract<BugReleaseAcceptance, { eligible: true }>,
  ): ReleasePlan {
    const revalidate: RevalidateDelivery = async (record, deliverySignal) => {
      try {
        const [detail, release] = await Promise.all([
          getBugDetail(client, bugId, {
            signal: deliverySignal,
            isAuthorized: context.isAuthorized,
            roundDeadline: context.roundDeadline,
          }),
          getReleaseDetail(client, verdict.releaseId, {
            signal: deliverySignal,
            isAuthorized: context.isAuthorized,
            roundDeadline: context.roundDeadline,
          }),
        ]);
        if (detail.deleted) return { valid: false, reasonCode: "bug_deleted" };
        if (release.deleted || release.id !== verdict.releaseId)
          return { valid: false, reasonCode: "release_gone" };
        const checked = evaluateBugReleaseAcceptance(detail, [release]);
        return checked.eligible
          ? { valid: true }
          : { valid: false, reasonCode: checked.reason };
      } catch (error) {
        if (error instanceof BztError && error.code === "NOT_FOUND")
          return { valid: false, reasonCode: "bug_or_release_not_found" };
        throw error;
      }
    };
    return { bugId, account, verdict, revalidate };
  }

  async function seedBaseline(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly Bug[],
  ): Promise<void> {
    const candidates = items.filter(
      (bug) => bug.status === "resolved" || bug.status === "closed",
    );
    if (candidates.length > context.budget.remaining)
      throw new ProductGap({
        source: `bugs:${productId}`,
        reason: "详情读取达到本轮上限，暂不建立基线。",
      });
    const details = new Map<number, BugDetail>();
    for (const bug of candidates) {
      try {
        details.set(bug.id, await readDetail(context, bug.id));
      } catch (error) {
        if (error instanceof ProductGap) throw error;
        throw new ProductGap({
          source: `bug:${bug.id}`,
          reason: describeFailure("读取 Bug 详情", error),
        });
      }
    }
    const needsReleases = [...details.values()].some(
      (detail) =>
        detail.resolution === "fixed" &&
        typeof detail.resolvedBuildId === "number",
    );
    const releases = needsReleases
      ? await loadReleases(context, productId)
      : [];
    // 基线只记录历史，不发通知：全部 Bug 标记受理已消费；只有基线时已正式
    // 发布或已终态的才标记发布已消费，仍在等待发布的保留为 0，供后续发布事件使用。
    const updates: BugLifecycleTrackUpdate[] = [];
    for (const bug of items) {
      const detail = details.get(bug.id);
      const verdict = detail
        ? evaluateBugReleaseAcceptance(detail, releases)
        : undefined;
      const terminal =
        bug.deleted === true ||
        (detail !== undefined &&
          (detail.deleted ||
            (detail.status === "closed" && detail.resolution !== "fixed")));
      updates.push({
        scopeKey,
        bugId: bug.id,
        productId,
        feedbackBy:
          feedbackText(detail?.feedbackBy) ?? feedbackText(bug.feedbackBy),
        status: detail?.status ?? bug.status,
        resolution:
          detail !== undefined && detail.resolution !== ""
            ? detail.resolution
            : null,
        resolvedBuildId: detail?.resolvedBuildId ?? null,
        acceptedNotified: true,
        releasedNotified: terminal || (verdict?.eligible ?? false),
        releaseId: verdict?.eligible === true ? verdict.releaseId : null,
        terminalClosed: terminal,
      });
    }
    for (const update of updates) store.upsert(update);
    store.markBaseline(scopeKey);
  }

  async function scanEstablished(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly Bug[],
    mode: "dry-run" | "send",
  ): Promise<ProductOutcome> {
    const tracks = new Map<number, BugLifecycleTrack>(
      store.list(scopeKey).map((track) => [track.bugId, track]),
    );
    const listedById = new Map<number, Bug>(items.map((bug) => [bug.id, bug]));
    const updates = new Map<number, BugLifecycleTrackUpdate>();
    for (const track of tracks.values())
      updates.set(track.bugId, {
        scopeKey,
        bugId: track.bugId,
        productId,
        feedbackBy: track.feedbackBy,
        status: track.status,
        resolution: track.resolution,
        resolvedBuildId: track.resolvedBuildId,
        acceptedNotified: track.acceptedNotified,
        releasedNotified: track.releasedNotified,
        releaseId: track.releaseId,
        terminalClosed: track.terminalClosed,
      });

    const terminalCancels: TerminalCancel[] = [];
    const newBugs: Bug[] = [];
    for (const bug of items) {
      const update = updates.get(bug.id);
      if (update === undefined) {
        if (bug.deleted !== true) newBugs.push(bug);
        continue;
      }
      if (bug.deleted === true) {
        update.terminalClosed = true;
        update.releasedNotified = true;
        terminalCancels.push({ bugId: bug.id, reason: "bug_deleted" });
        continue;
      }
      update.status = bug.status;
      const feedback = feedbackText(bug.feedbackBy);
      if (feedback !== null) update.feedbackBy = feedback;
    }

    const detailTargets: number[] = [];
    for (const track of tracks.values()) {
      const update = updates.get(track.bugId);
      if (update === undefined) continue;
      if (update.terminalClosed || update.releasedNotified) continue;
      const listed = listedById.get(track.bugId);
      if (listed?.deleted === true) continue;
      if (
        listed === undefined ||
        update.status === "resolved" ||
        update.status === "closed" ||
        update.resolution === "fixed"
      )
        detailTargets.push(track.bugId);
    }
    if (detailTargets.length > context.budget.remaining)
      throw new ProductGap({
        source: `bugs:${productId}`,
        reason: "详情读取达到本轮上限，暂不处理发布验收。",
      });
    const details = new Map<number, BugDetail>();
    for (const bugId of detailTargets) {
      try {
        details.set(bugId, await readDetail(context, bugId));
      } catch (error) {
        if (error instanceof ProductGap) throw error;
        throw new ProductGap({
          source: `bug:${bugId}`,
          reason: describeFailure("读取 Bug 详情", error),
        });
      }
    }

    const releaseCandidates: {
      bugId: number;
      verdict: Extract<BugReleaseAcceptance, { eligible: true }>;
    }[] = [];
    let releases: readonly ReleaseDetail[] | undefined;
    for (const [bugId, detail] of details) {
      const update = updates.get(bugId);
      if (update === undefined) continue;
      if (detail.deleted) {
        update.terminalClosed = true;
        update.releasedNotified = true;
        terminalCancels.push({ bugId, reason: "bug_deleted" });
        continue;
      }
      update.status = detail.status;
      update.feedbackBy = feedbackText(detail.feedbackBy) ?? update.feedbackBy;
      update.resolution = detail.resolution === "" ? null : detail.resolution;
      update.resolvedBuildId = detail.resolvedBuildId;
      if (detail.status === "closed" && detail.resolution !== "fixed") {
        update.terminalClosed = true;
        update.releasedNotified = true;
        terminalCancels.push({ bugId, reason: "bug_closed" });
        continue;
      }
      if (
        detail.resolution !== "fixed" ||
        typeof detail.resolvedBuildId !== "number"
      )
        continue;
      releases ??= await loadReleases(context, productId);
      const verdict = evaluateBugReleaseAcceptance(detail, releases);
      if (verdict.eligible) releaseCandidates.push({ bugId, verdict });
    }

    const deletedNewBugs = items.filter(
      (bug) => !tracks.has(bug.id) && bug.deleted === true,
    );
    for (const bug of newBugs)
      updates.set(bug.id, {
        scopeKey,
        bugId: bug.id,
        productId,
        feedbackBy: feedbackText(bug.feedbackBy),
        status: bug.status,
        resolution: null,
        resolvedBuildId: null,
        acceptedNotified: true,
        releasedNotified: false,
        releaseId: null,
        terminalClosed: false,
      });
    for (const bug of deletedNewBugs)
      updates.set(bug.id, {
        scopeKey,
        bugId: bug.id,
        productId,
        feedbackBy: feedbackText(bug.feedbackBy),
        status: bug.status,
        resolution: null,
        resolvedBuildId: null,
        acceptedNotified: true,
        releasedNotified: true,
        releaseId: null,
        terminalClosed: true,
      });

    const acceptanceReporterText = new Map<number, string>();
    for (const bug of newBugs) {
      const text = feedbackText(bug.feedbackBy);
      if (text !== null) acceptanceReporterText.set(bug.id, text);
    }
    const releaseReporterText = new Map<number, string>();
    for (const candidate of releaseCandidates) {
      const update = updates.get(candidate.bugId);
      if (update === undefined) continue;
      update.releasedNotified = true;
      update.releaseId = candidate.verdict.releaseId;
      const text = feedbackText(update.feedbackBy);
      if (text !== null) releaseReporterText.set(candidate.bugId, text);
    }
    const needsDirectory =
      acceptanceReporterText.size > 0 || releaseReporterText.size > 0;
    const entries = needsDirectory
      ? await directoryEntries(context)
      : ([] satisfies readonly FeedbackDirectoryEntry[]);

    const acceptancePlans: AcceptancePlan[] = [];
    for (const bug of newBugs) {
      const text = acceptanceReporterText.get(bug.id);
      if (text === undefined) continue;
      const reporter = resolveBugFeedbackReporter(text, entries);
      if (reporter.status !== "resolved") continue;
      acceptancePlans.push(
        acceptancePlan(context, productId, bug, reporter.account),
      );
    }

    let accepted = 0;
    let released = 0;
    let undeliverable = 0;
    for (const cancel of terminalCancels)
      hub.cancelPendingForObject(
        instanceId,
        "bug",
        cancel.bugId,
        cancel.reason,
      );
    for (const plan of acceptancePlans) {
      const result = await notify(
        {
          scenario: "bug_accepted",
          instanceId,
          recipientAccount: plan.account,
          objectType: "bug",
          objectId: plan.bug.id,
          eventVersion: "accepted",
          dedupeKey: `${instanceId}:bug:${plan.bug.id}:${plan.account}:accepted`,
          message: buildBugAcceptedMessage(plan.bug.id),
          mode,
        },
        plan.revalidate,
        context,
      );
      accepted += 1;
      if (resultUndeliverable(result)) undeliverable += 1;
    }
    for (const candidate of releaseCandidates) {
      const update = updates.get(candidate.bugId);
      const text =
        update === undefined ? null : feedbackText(update.feedbackBy);
      if (text === null) continue;
      const reporter = resolveBugFeedbackReporter(text, entries);
      if (reporter.status !== "resolved") continue;
      const plan = releasePlan(
        context,
        candidate.bugId,
        reporter.account,
        candidate.verdict,
      );
      const result = await notify(
        {
          scenario: "bug_released",
          instanceId,
          recipientAccount: plan.account,
          objectType: "bug",
          objectId: plan.bugId,
          eventVersion: `released:build=${plan.verdict.resolvedBuildId}:rel=${plan.verdict.releaseId}`,
          dedupeKey: `${instanceId}:bug:${plan.bugId}:${plan.account}:released:build=${plan.verdict.resolvedBuildId}:rel=${plan.verdict.releaseId}`,
          message: buildBugReleasedMessage(
            plan.bugId,
            plan.verdict.releaseName,
          ),
          mode,
        },
        plan.revalidate,
        context,
      );
      released += 1;
      if (resultUndeliverable(result)) undeliverable += 1;
    }
    for (const update of updates.values()) store.upsert(update);
    return { accepted, released, undeliverable };
  }

  function notify(
    request: NotificationRequest,
    revalidate: RevalidateDelivery,
    context: ScanContext,
  ): Promise<NotificationDeliveryResult> {
    return hub.enqueueAndDeliver(request, {
      signal: context.signal,
      revalidate,
    });
  }

  return {
    async scan(
      boundary: BugLifecycleScanBoundary = {},
    ): Promise<BugLifecycleScanResult> {
      if (closed)
        throw new BztError("INVALID_INPUT", "Bug 生命周期通知器已关闭。");
      if (config.mode === "off")
        return {
          instanceId,
          mode: "off",
          completeness: "complete",
          gaps: [],
          baselineEstablished: false,
          acceptedNotified: 0,
          releasedNotified: 0,
          undeliverable: 0,
        };
      const mode = config.mode;
      const gaps: BugLifecycleGap[] = [];
      const context: ScanContext = {
        signal: boundary.signal,
        isAuthorized: boundary.isAuthorized,
        roundDeadline: boundary.roundDeadline,
        maxPages: boundary.maxPages ?? maxPagesOption,
        budget: { remaining: boundary.maxDetails ?? maxDetailsOption },
        directory: { loaded: false },
      };
      let baselineEstablished = false;
      let acceptedNotified = 0;
      let releasedNotified = 0;
      let undeliverable = 0;
      for (const productId of config.products) {
        try {
          const listed = await listProductBugsForLifecycle(client, productId, {
            maxPages: context.maxPages,
            signal: context.signal,
            isAuthorized: context.isAuthorized,
            roundDeadline: context.roundDeadline,
          });
          if (listed.truncated)
            throw new ProductGap({
              source: `bugs:${productId}`,
              reason: "Bug 列表分页未读完整。",
            });
          if (listed.productMismatch)
            throw new ProductGap({
              source: `bugs:${productId}`,
              reason: "Bug 列表包含其他产品的记录，按不完整处理。",
            });
          const scopeKey = scopeOf(productId);
          if (!store.hasBaseline(scopeKey)) {
            await seedBaseline(context, scopeKey, productId, listed.items);
            baselineEstablished = true;
          } else {
            const outcome = await scanEstablished(
              context,
              scopeKey,
              productId,
              listed.items,
              mode,
            );
            acceptedNotified += outcome.accepted;
            releasedNotified += outcome.released;
            undeliverable += outcome.undeliverable;
          }
        } catch (error) {
          if (error instanceof ProductGap) {
            gaps.push(error.gap);
            continue;
          }
          if (error instanceof BztError) {
            gaps.push({
              source: `product:${productId}`,
              reason: describeFailure("读取产品 Bug 生命周期", error),
            });
            continue;
          }
          if (boundary.signal?.aborted) {
            gaps.push({ source: "bugs", reason: "本轮读取已中止。" });
            break;
          }
          throw error;
        }
      }
      return {
        instanceId,
        mode,
        completeness: gaps.length === 0 ? "complete" : "partial",
        gaps,
        baselineEstablished,
        acceptedNotified,
        releasedNotified,
        undeliverable,
      };
    },

    close(): void {
      if (closed) return;
      closed = true;
      store.close();
    },
  };
}
