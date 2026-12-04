import { createHash } from "node:crypto";
import { getBugDetail, listProductBugsForLifecycle } from "../api/bug.ts";
import type { BugReadBoundary } from "../api/bug.ts";
import type { ZentaoReadClient } from "../api/client.ts";
import { listUsers } from "../api/org.ts";
import { getReleaseDetail, listProductReleases } from "../api/release.ts";
import { formatLocalDate } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv } from "../core/config.ts";
import type { BugDetail, BugLifecycleRow } from "../core/dto/bug.ts";
import type { ReleaseDetail } from "../core/dto/release.ts";
import { BztError } from "../core/errors.ts";
import type { BugLifecycleGapAudit } from "../core/notification-contract.ts";
import { sanitizeNotificationInlineText } from "../core/notification-privacy.ts";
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
  isFormallyPublishedRelease,
  resolveBugFeedbackReporter,
  type AcceptanceBug,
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
const maxDetailFailures = 3;

export interface BugLifecycleScanBoundary {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
  readonly maxPages?: number;
  readonly maxDetails?: number;
}

export interface BugLifecycleGap extends Readonly<BugLifecycleGapAudit> {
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
  readonly timezone?: string;
  readonly productNames?: Readonly<Record<string, string>>;
  readonly moduleNames?: Readonly<Record<string, string>>;
  readonly env?: ConfigEnv;
  readonly maxPages?: number;
  readonly maxDetails?: number;
  readonly recipientScope?: (
    account: string,
  ) => (BugReadBoundary & { readonly client: ZentaoReadClient }) | undefined;
}

export interface BugLifecycleNotifier {
  scan(boundary?: BugLifecycleScanBoundary): Promise<BugLifecycleScanResult>;
  flushPending(
    boundary?: BugLifecycleScanBoundary,
    gaps?: readonly BugLifecycleGap[],
  ): Promise<NotificationDeliveryResult[]>;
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
  problem?: BztError;
}

interface ScanContext {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
  readonly maxPages: number;
  readonly budget: { remaining: number };
  readonly directory: DirectoryState;
  readonly gaps: BugLifecycleGap[];
}

interface TerminalCancel {
  readonly bugId: number;
  readonly reason: string;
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

function readGap(
  source: string,
  action: string,
  error: unknown,
): BugLifecycleGap {
  const code = error instanceof BztError ? error.code : undefined;
  const reasonCode =
    code === "NOT_FOUND"
      ? "not_found"
      : code === "PERMISSION_DENIED" || code === "AUTH_FAILED"
        ? "permission_denied"
        : code === "ZENTAO_SCHEMA_MISMATCH"
          ? "schema_mismatch"
          : code === "ZENTAO_TIMEOUT"
            ? "read_timeout"
            : "read_failed";
  return {
    source,
    reasonCode,
    reason: code ? `${action}失败（${code}）。` : `${action}失败。`,
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function listFingerprint(row: BugLifecycleRow | undefined): string | null {
  if (row?.resolvedBuild === undefined) return null;
  return fingerprint([
    row.status,
    row.resolvedBuild,
    row.resolvedDate,
    row.closedDate,
    row.lastEditedDate,
  ]);
}

function resultUndeliverable(result: NotificationDeliveryResult): boolean {
  return result.state === "failed" || result.state === "cancelled";
}

function consumed(result: NotificationDeliveryResult): boolean {
  const { reasonCode, state, outboxId } = result;
  if (
    reasonCode === "mapping_missing" ||
    reasonCode === "mapping_pending" ||
    reasonCode === "aborted"
  )
    return false;
  // 通知中台对调用方合并两种确定性拒绝为 invalid_request，审计保留具体原因码。
  return (
    outboxId !== undefined ||
    state === "cancelled" ||
    (state === "failed" &&
      (reasonCode === "unsafe_content" ||
        reasonCode === "invalid_fields" ||
        reasonCode === "invalid_request"))
  );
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

  function releaseAcceptance(
    bug: AcceptanceBug,
    releases: readonly ReleaseDetail[],
  ) {
    return evaluateBugReleaseAcceptance(
      bug,
      releases,
      formatLocalDate(clock(), options.timezone ?? "Asia/Shanghai"),
    );
  }

  function releaseFingerprint(releases: readonly ReleaseDetail[]): string {
    const today = formatLocalDate(clock(), options.timezone ?? "Asia/Shanghai");
    // 适配器已按发布 ID 及构建 ID 排序。实际发布日期到达时也视为发布清单变化。
    return fingerprint(
      releases
        .filter((release) => isFormallyPublishedRelease(release, today))
        .map(({ id, buildIds }) => [id, buildIds]),
    );
  }

  function ensureReadable(context: ScanContext): void {
    context.signal?.throwIfAborted();
    if (closed)
      throw new BztError("INVALID_INPUT", "Bug 生命周期通知器已关闭。");
    if (context.isAuthorized?.() === false)
      throw new BztError("AUTH_FAILED", "当前会话无权继续读取。");
    if (context.roundDeadline !== undefined && clock() >= context.roundDeadline)
      throw new BztError("ZENTAO_TIMEOUT", "本轮读取已达到截止时间。");
  }

  async function readDetail(
    context: ScanContext,
    productId: number,
    bugId: number,
  ): Promise<BugDetail> {
    context.budget.remaining -= 1;
    ensureReadable(context);
    const detail = await getBugDetail(client, bugId, {
      signal: context.signal,
      isAuthorized: context.isAuthorized,
      roundDeadline: context.roundDeadline,
    });
    if (detail.id !== bugId || detail.product !== productId)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "Bug 详情编号或产品与请求不一致。",
      );
    return detail;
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
          reasonCode: "page_truncated",
          reason: "发布列表分页未读完整。",
        });
      return result.items;
    } catch (error) {
      if (error instanceof ProductGap) throw error;
      throw new ProductGap(
        readGap(`releases:${productId}`, "读取产品发布列表", error),
      );
    }
  }

  async function directoryEntries(
    context: ScanContext,
  ): Promise<readonly FeedbackDirectoryEntry[]> {
    const state = context.directory;
    if (state.loaded) {
      if (state.entries !== undefined) return state.entries;
      throw (
        state.problem ?? new BztError("ZENTAO_UNAVAILABLE", "用户目录不可用。")
      );
    }
    state.loaded = true;
    ensureReadable(context);
    try {
      const result = await listUsers(client, {
        signal: context.signal,
        isAuthorized: context.isAuthorized,
        roundDeadline: context.roundDeadline,
      });
      if (result.truncated)
        throw new BztError("ZENTAO_SCHEMA_MISMATCH", "用户目录分页未读完整。");
      state.entries = result.items
        .filter(({ account, deleted }) => account.trim() !== "" && !deleted)
        .map(({ account, realname }) => ({ account, realname }));
      return state.entries;
    } catch (error) {
      state.problem =
        error instanceof BztError
          ? error
          : new BztError("ZENTAO_UNAVAILABLE", "用户目录不可用。");
      throw state.problem;
    }
  }

  function revalidateDelivery(
    context: ScanContext,
    expectedProduct?: number,
  ): RevalidateDelivery {
    return async (record, deliverySignal) => {
      ensureReadable(context);
      const recipient = options.recipientScope
        ? options.recipientScope(record.recipientAccount)
        : { client, isAuthorized: context.isAuthorized };
      if (!recipient)
        throw new BztError("AUTH_FAILED", "等待反馈人的有效会话复核。");
      const signal = recipient.signal
        ? AbortSignal.any([deliverySignal, recipient.signal])
        : deliverySignal;
      try {
        const detail = await getBugDetail(recipient.client, record.objectId, {
          signal,
          isAuthorized: recipient.isAuthorized,
          roundDeadline: context.roundDeadline,
        });
        if (
          detail.id !== record.objectId ||
          config.mode === "off" ||
          !config.products.includes(detail.product) ||
          (expectedProduct !== undefined && detail.product !== expectedProduct)
        )
          return { valid: false, reasonCode: "bug_product_mismatch" };
        if (detail.deleted) return { valid: false, reasonCode: "bug_deleted" };
        const reporter = resolveBugFeedbackReporter(
          detail.feedbackBy,
          await directoryEntries(context),
        );
        signal.throwIfAborted();
        if (
          reporter.status !== "resolved" ||
          reporter.account !== record.recipientAccount
        )
          return { valid: false, reasonCode: "bug_reporter_changed" };
        if (record.scenario === "bug_accepted")
          return detail.status === "closed" && detail.resolution !== "fixed"
            ? { valid: false, reasonCode: "bug_closed" }
            : { valid: true };

        const version = /^released:build=([1-9]\d*):rel=([1-9]\d*)$/u.exec(
          record.eventVersion,
        );
        const releaseId = Number(version?.[2]);
        if (
          !Number.isSafeInteger(releaseId) ||
          detail.resolvedBuildId !== Number(version?.[1])
        )
          return { valid: false, reasonCode: "bug_release_changed" };
        const release = await getReleaseDetail(client, releaseId, {
          signal,
          isAuthorized: context.isAuthorized,
          roundDeadline: context.roundDeadline,
        });
        if (release.id !== releaseId)
          return { valid: false, reasonCode: "release_gone" };
        const checked = releaseAcceptance(detail, [release]);
        return checked.eligible
          ? { valid: true }
          : { valid: false, reasonCode: checked.reason };
      } catch (error) {
        if (error instanceof BztError && error.code === "NOT_FOUND")
          return { valid: false, reasonCode: "bug_or_release_not_found" };
        throw error;
      }
    };
  }

  async function seedBaseline(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly BugLifecycleRow[],
  ): Promise<boolean> {
    const candidates = items.filter(
      (bug) =>
        !bug.deleted && (bug.status === "resolved" || bug.status === "closed"),
    );
    if (candidates.length > context.budget.remaining) {
      context.gaps.push({
        source: `bugs:${productId}`,
        reasonCode: "detail_budget",
        reason: "详情读取达到本轮上限，暂不建立基线。",
      });
      return false;
    }
    const initialGapCount = context.gaps.length;
    const details = new Map<number, BugDetail>();
    for (const bug of candidates) {
      try {
        details.set(bug.id, await readDetail(context, productId, bug.id));
      } catch (error) {
        ensureReadable(context);
        context.gaps.push(readGap(`bug:${bug.id}`, "读取 Bug 详情", error));
      }
    }
    if (context.gaps.length !== initialGapCount) return false;
    const needsReleases = [...details.values()].some(
      (detail) =>
        detail.resolution === "fixed" &&
        typeof detail.resolvedBuildId === "number",
    );
    const releases = needsReleases
      ? await loadReleases(context, productId)
      : [];
    const published = needsReleases ? releaseFingerprint(releases) : null;
    // 基线只记录历史，不发通知：全部 Bug 标记受理已消费；只有基线时已正式
    // 发布或已终态的才标记发布已消费，仍在等待发布的保留为 0，供后续发布事件使用。
    const updates: BugLifecycleTrackUpdate[] = [];
    for (const bug of items) {
      const detail = details.get(bug.id);
      const verdict = detail ? releaseAcceptance(detail, releases) : undefined;
      const terminal =
        bug.deleted === true ||
        (detail !== undefined &&
          (detail.deleted ||
            (detail.status === "closed" && detail.resolution !== "fixed")));
      updates.push({
        scopeKey,
        bugId: bug.id,
        productId,
        feedbackBy: null,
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
        terminalReason:
          bug.deleted || detail?.deleted
            ? "bug_deleted"
            : terminal
              ? "bug_closed"
              : null,
        listFingerprint: listFingerprint(bug),
        releaseFingerprint: detail?.resolution === "fixed" ? published : null,
      });
    }
    ensureReadable(context);
    store.upsertTracks(updates, scopeKey);
    return true;
  }

  async function scanEstablished(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly BugLifecycleRow[],
    mode: "dry-run" | "send",
  ): Promise<ProductOutcome> {
    const tracks = new Map<number, BugLifecycleTrack>(
      store.list(scopeKey).map((track) => [track.bugId, track]),
    );
    const listedById = new Map(items.map((bug) => [bug.id, bug]));
    const detailDisplay = new Map<
      number,
      Pick<BugDetail, "title" | "module">
    >();
    const updates = new Map<number, BugLifecycleTrackUpdate>();
    for (const track of tracks.values())
      updates.set(track.bugId, {
        scopeKey,
        bugId: track.bugId,
        productId,
        feedbackBy: null,
        status: track.status,
        resolution: track.resolution,
        resolvedBuildId: track.resolvedBuildId,
        acceptedNotified: track.acceptedNotified,
        releasedNotified: track.releasedNotified,
        releaseId: track.releaseId,
        terminalClosed: track.terminalClosed,
        detailFailCount: track.detailFailCount,
        terminalReason: track.terminalReason,
        listFingerprint: track.listFingerprint,
        releaseFingerprint: track.releaseFingerprint,
      });

    const terminalCancels: TerminalCancel[] = [];
    function closeTrack(
      update: BugLifecycleTrackUpdate,
      reason: NonNullable<BugLifecycleTrackUpdate["terminalReason"]>,
    ) {
      update.terminalClosed = true;
      update.terminalReason = reason;
      update.releasedNotified = true;
      terminalCancels.push({ bugId: update.bugId, reason });
    }

    for (const bug of items) {
      const update = updates.get(bug.id);
      if (update === undefined) {
        updates.set(bug.id, {
          scopeKey,
          productId,
          bugId: bug.id,
          status: bug.status,
          feedbackBy: feedbackText(bug.feedbackBy),
          resolution: null,
          resolvedBuildId: null,
          acceptedNotified: bug.deleted === true,
          releasedNotified: bug.deleted === true,
          releaseId: null,
          terminalClosed: bug.deleted === true,
          terminalReason: bug.deleted ? "bug_deleted" : null,
          listFingerprint: listFingerprint(bug),
        });
        continue;
      }
      if (update.terminalClosed) continue;
      if (bug.deleted === true) {
        closeTrack(update, "bug_deleted");
        continue;
      }
      const feedback = feedbackText(bug.feedbackBy);
      if (feedback !== null) update.feedbackBy = feedback;
    }

    const releaseCandidates = new Map<
      number,
      Extract<BugReleaseAcceptance, { eligible: true }>
    >();
    let releases: readonly ReleaseDetail[] | undefined;
    let published: string | undefined;
    function considerRelease(
      update: BugLifecycleTrackUpdate,
      releaseList: readonly ReleaseDetail[],
    ) {
      const verdict = releaseAcceptance(
        {
          product: update.productId,
          status: update.status,
          resolution: update.resolution ?? "",
          resolvedBuildId: update.resolvedBuildId,
          deleted: false,
        },
        releaseList,
      );
      if (verdict.eligible) releaseCandidates.set(update.bugId, verdict);
    }
    const detailTargets = [...updates.values()].filter((update) => {
      if (update.terminalClosed || update.releasedNotified) return false;
      const listed = listedById.get(update.bugId);
      return (
        !listed ||
        (update.detailFailCount ?? 0) > 0 ||
        (!update.acceptedNotified && listed.feedbackBy === undefined) ||
        listed.status === "resolved" ||
        listed.status === "closed" ||
        update.resolution === "fixed" ||
        listed.status !== update.status ||
        listFingerprint(listed) !== update.listFingerprint
      );
    });
    if (
      detailTargets.some(({ releaseFingerprint }) => releaseFingerprint != null)
    ) {
      releases = await loadReleases(context, productId);
      published = releaseFingerprint(releases);
    }
    const waitingForDetail = new Set(detailTargets.map(({ bugId }) => bugId));
    for (const update of detailTargets) {
      const { bugId } = update;
      const listedBug = listedById.get(bugId);
      const listed = listFingerprint(listedBug);
      if (
        update.detailFailCount === 0 &&
        listed !== null &&
        listed === update.listFingerprint &&
        listedBug?.feedbackBy !== undefined &&
        releases !== undefined &&
        published !== undefined &&
        published === update.releaseFingerprint
      ) {
        waitingForDetail.delete(bugId);
        considerRelease(update, releases);
        continue;
      }
      if (context.budget.remaining <= 0) {
        context.gaps.push({
          source: `bugs:${productId}`,
          reasonCode: "detail_budget",
          reason: "详情读取达到本轮上限，剩余记录待后续复核。",
        });
        break;
      }
      let detail: BugDetail;
      try {
        detail = await readDetail(context, productId, bugId);
      } catch (error) {
        ensureReadable(context);
        const gap = readGap(`bug:${bugId}`, "读取 Bug 详情", error);
        context.gaps.push(gap);
        update.detailFailCount = (update.detailFailCount ?? 0) + 1;
        if (gap.reasonCode === "not_found") closeTrack(update, "bug_not_found");
        else if (update.detailFailCount >= maxDetailFailures)
          closeTrack(update, "bug_detail_unreadable");
        continue;
      }
      waitingForDetail.delete(bugId);
      update.detailFailCount = 0;
      update.listFingerprint = listed;
      if (detail.deleted) {
        closeTrack(update, "bug_deleted");
        continue;
      }
      detailDisplay.set(bugId, { title: detail.title, module: detail.module });
      update.status = detail.status;
      update.feedbackBy = feedbackText(detail.feedbackBy);
      update.resolution = detail.resolution === "" ? null : detail.resolution;
      update.resolvedBuildId = detail.resolvedBuildId;
      if (detail.status === "closed" && detail.resolution !== "fixed") {
        closeTrack(update, "bug_closed");
        continue;
      }
      if (
        detail.resolution !== "fixed" ||
        typeof detail.resolvedBuildId !== "number"
      ) {
        update.releaseFingerprint = null;
        continue;
      }
      releases ??= await loadReleases(context, productId);
      published ??= releaseFingerprint(releases);
      update.releaseFingerprint = published;
      considerRelease(update, releases);
    }

    const pending = [...updates.values()].filter(
      (update) =>
        !update.terminalClosed &&
        !waitingForDetail.has(update.bugId) &&
        update.feedbackBy !== null &&
        (!update.acceptedNotified || releaseCandidates.has(update.bugId)),
    );
    const entries = pending.length > 0 ? await directoryEntries(context) : [];
    const productName = options.productNames?.[String(productId)];
    const isUnsafe = (text: string) =>
      sanitizeNotificationInlineText(text, 120, options.env) === undefined;
    let accepted = 0;
    let released = 0;
    let undeliverable = 0;
    ensureReadable(context);
    for (const cancel of terminalCancels)
      hub.cancelPendingForObject(
        instanceId,
        "bug",
        cancel.bugId,
        cancel.reason,
      );
    for (const update of pending) {
      const reporter = resolveBugFeedbackReporter(update.feedbackBy, entries);
      if (reporter.status !== "resolved") continue;
      const recipientAccount = reporter.account;
      // 每轮直接查映射，避免重复生成同一条拒绝审计。
      const mapping = hub.mappingStatus(instanceId, recipientAccount);
      if (mapping === "missing" || mapping === "pending") {
        undeliverable += 1;
        continue;
      }
      const bugId = update.bugId;
      const verdict = releaseCandidates.get(bugId);
      const detail = detailDisplay.get(bugId);
      const listed = listedById.get(bugId);
      const moduleId = detail?.module ?? listed?.module;
      const messageContext = {
        productName,
        moduleName:
          moduleId == null
            ? undefined
            : options.moduleNames?.[`${productId}:${moduleId}`],
        title: detail?.title ?? listed?.title,
        directory: entries,
        isUnsafe,
      };
      // 正式发布已经可以验收时，跳过尚未发出的旧受理事件。
      const eventVersion = verdict
        ? `released:build=${verdict.resolvedBuildId}:rel=${verdict.releaseId}`
        : "accepted";
      const result = await notify(
        {
          scenario: verdict ? "bug_released" : "bug_accepted",
          instanceId,
          recipientAccount,
          objectType: "bug",
          objectId: bugId,
          eventVersion,
          dedupeKey: `${instanceId}:bug:${bugId}:${recipientAccount}:${eventVersion}`,
          message: verdict
            ? buildBugReleasedMessage(
                bugId,
                verdict.releaseName,
                messageContext,
              )
            : buildBugAcceptedMessage(bugId, messageContext),
          mode,
        },
        revalidateDelivery(context, productId),
        context,
      );
      if (resultUndeliverable(result)) undeliverable += 1;
      if (!consumed(result)) continue;
      update.acceptedNotified = true;
      if (verdict) {
        update.releasedNotified = true;
        update.releaseId = verdict.releaseId;
        released += 1;
      } else {
        accepted += 1;
      }
    }
    ensureReadable(context);
    // feedbackBy 仅在本轮内存中使用。
    const changed: BugLifecycleTrackUpdate[] = [];
    for (const update of updates.values()) {
      const row = { ...update, feedbackBy: null };
      const previous: Readonly<Record<string, unknown>> | undefined =
        tracks.get(row.bugId);
      // 跟踪字段都是标量，比较时只取业务实际写入的字段。
      if (
        previous &&
        Object.entries<unknown>(row).every(
          ([field, value]) => previous[field] === value,
        )
      )
        continue;
      changed.push(row);
    }
    store.upsertTracks(changed);
    return { accepted, released, undeliverable };
  }

  function notify(
    request: NotificationRequest,
    revalidate: RevalidateDelivery,
    context: ScanContext,
  ): Promise<NotificationDeliveryResult> {
    ensureReadable(context);
    return hub.enqueueAndDeliver(request, {
      signal: context.signal,
      revalidate,
    });
  }

  function scanContext(
    boundary: BugLifecycleScanBoundary,
    gaps: BugLifecycleGap[] = [],
  ): ScanContext {
    const { roundDeadline, isAuthorized } = boundary;
    if (roundDeadline !== undefined && !Number.isSafeInteger(roundDeadline))
      throw new BztError("INVALID_INPUT", "Bug 生命周期轮次截止时间不合法。");
    const limit =
      roundDeadline === undefined ? undefined : roundDeadline - clock();
    const timer =
      limit === undefined
        ? undefined
        : limit <= 0
          ? AbortSignal.abort()
          : AbortSignal.timeout(Math.min(limit, 2_147_483_647));
    return {
      signal:
        timer && boundary.signal
          ? AbortSignal.any([timer, boundary.signal])
          : (timer ?? boundary.signal),
      isAuthorized,
      roundDeadline,
      maxPages: boundary.maxPages ?? maxPagesOption,
      budget: { remaining: boundary.maxDetails ?? maxDetailsOption },
      directory: { loaded: false },
      gaps,
    };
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
      const context = scanContext(boundary, gaps);
      let baselineEstablished = false;
      let acceptedNotified = 0;
      let releasedNotified = 0;
      let undeliverable = 0;
      for (const productId of config.products) {
        try {
          ensureReadable(context);
          const listed = await listProductBugsForLifecycle(client, productId, {
            maxPages: context.maxPages,
            signal: context.signal,
            isAuthorized: context.isAuthorized,
            roundDeadline: context.roundDeadline,
          });
          ensureReadable(context);
          if (listed.truncated)
            throw new ProductGap({
              source: `bugs:${productId}`,
              reasonCode: "page_truncated",
              reason: "Bug 列表分页未读完整。",
            });
          if (listed.productMismatch)
            throw new ProductGap({
              source: `bugs:${productId}`,
              reasonCode: "product_mismatch",
              reason: "Bug 列表包含其他产品的记录，按不完整处理。",
            });
          const scopeKey = scopeOf(productId);
          if (!store.hasBaseline(scopeKey)) {
            const seeded = await seedBaseline(
              context,
              scopeKey,
              productId,
              listed.items,
            );
            baselineEstablished ||= seeded;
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
          if (context.signal?.aborted || closed) {
            gaps.push({
              source: "bugs",
              reasonCode: "round_aborted",
              reason: "本轮读取已中止。",
            });
            break;
          }
          if (error instanceof ProductGap) {
            gaps.push(error.gap);
            continue;
          }
          if (error instanceof BztError) {
            gaps.push(
              readGap(`product:${productId}`, "读取产品 Bug 生命周期", error),
            );
            continue;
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

    async flushPending(boundary = {}, gaps = []) {
      if (closed || config.mode === "off") return [];
      const context = scanContext(boundary);
      if (context.signal?.aborted || context.isAuthorized?.() === false)
        return [];
      const blocked = new Set(
        gaps
          .filter(({ source }) => source.startsWith("bug:"))
          .map(({ source }) => Number(source.slice(4))),
      );
      const revalidate = revalidateDelivery(context);
      return hub.flushPending({
        instanceId,
        mode: config.mode,
        scenarios: ["bug_accepted", "bug_released"],
        signal: context.signal,
        revalidate(record, signal) {
          if (blocked.has(record.objectId))
            throw new BztError(
              "ZENTAO_UNAVAILABLE",
              "等待当前 Bug 详情读取恢复。",
            );
          return revalidate(record, signal);
        },
      });
    },

    close(): void {
      if (closed) return;
      closed = true;
      store.close();
    },
  };
}
