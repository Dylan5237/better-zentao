import { createHash } from "node:crypto";
import { getBugDetail, listProductBugsForLifecycle } from "../api/bug.ts";
import type { BugReadBoundary } from "../api/bug.ts";
import {
  isScopedCollectorClient,
  type ZentaoReadClient,
} from "../api/client.ts";
import { listUsers } from "../api/org.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv } from "../core/config.ts";
import type { BugDetail, BugLifecycleRow } from "../core/dto/bug.ts";
import { BztError } from "../core/errors.ts";
import type { BugLifecycleGapAudit } from "../core/notification-contract.ts";
import { sanitizeNotificationInlineText } from "../core/notification-privacy.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import type { BugLifecycleNotifyConfig } from "../core/server-config.ts";
import {
  openBugLifecycleStore,
  type BugLaunchBoundary,
  type BugLifecycleTrack,
  type BugLifecycleTrackUpdate,
} from "../core/store/bug-lifecycle-store.ts";
import {
  buildBugAcceptedMessage,
  resolveBugFeedbackReporters,
  type ExternalFeedbackPrincipal,
} from "../domain/bug-feedback.ts";
import type {
  RecipientAuthorizationDecision,
  RecipientDeliveryInput,
  RecipientDirectoryEntry,
} from "./recipient-authorization.ts";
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
  readonly authorizeRecipient?: (
    input: RecipientDeliveryInput,
  ) => RecipientAuthorizationDecision | undefined;
  readonly managedAuthorization?: boolean;
  readonly externalPrincipals?: () => readonly ExternalFeedbackPrincipal[];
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
  entries?: readonly RecipientDirectoryEntry[];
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
  undeliverable: number;
}

function feedbackText(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text === undefined || text === "" ? null : text;
}

function isHistoricalBug(
  bug: Pick<BugLifecycleRow, "id" | "openedDate">,
  maxHistoricalBugId: number,
  baselineCompletedAt: number,
): boolean {
  return (
    bug.id <= maxHistoricalBugId ||
    (bug.openedDate != null && bug.openedDate <= baselineCompletedAt)
  );
}

function missingOpenedDate(bugId: number): BugLifecycleGap {
  return {
    source: `bug:${bugId}`,
    reasonCode: "schema_mismatch",
    reason: "Bug 缺少创建时间，暂不能确认属于上线后新增。",
  };
}

function readGap(
  source: string,
  action: string,
  error: unknown,
): BugLifecycleGap {
  const code = error instanceof BztError ? error.code : undefined;
  const reasonCode =
    error instanceof BztError &&
    error.details?.reasonCode === "bug_product_mismatch"
      ? "bug_product_mismatch"
      : code === "NOT_FOUND"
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
  if (isScopedCollectorClient(client) && !options.authorizeRecipient)
    throw new BztError(
      "PERMISSION_DENIED",
      "后台采集通知必须配置独立接收授权。",
    );
  const store = openBugLifecycleStore({ dataDir: options.dataDir, clock });
  const maxPagesOption = options.maxPages ?? defaultMaxPages;
  const maxDetailsOption = options.maxDetails ?? defaultMaxDetails;
  let closed = false;

  function scopeOf(productId: number): string {
    return `${instanceId}:product:${productId}${config.mode === "dry-run" ? ":dry-run" : ""}`;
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
        { reasonCode: "bug_product_mismatch" },
      );
    return detail;
  }

  async function directoryEntries(
    context: ScanContext,
    state = context.directory,
    signal = context.signal,
  ): Promise<readonly RecipientDirectoryEntry[]> {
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
        signal,
        isAuthorized: context.isAuthorized,
        roundDeadline: context.roundDeadline,
      });
      if (result.truncated)
        throw new BztError("ZENTAO_SCHEMA_MISMATCH", "用户目录分页未读完整。");
      state.entries = result.items
        .filter(
          ({ account, deleted, enabled }) =>
            account.trim() !== "" &&
            !isWecomOnlyPrincipalKey(account) &&
            !deleted &&
            enabled !== false,
        )
        .map(({ account, realname }) => ({
          account,
          realname,
          deleted: false,
        }));
      return state.entries;
    } catch (error) {
      state.problem =
        error instanceof BztError
          ? error
          : new BztError("ZENTAO_UNAVAILABLE", "用户目录不可用。");
      throw state.problem;
    }
  }

  const managedAuthorization =
    options.managedAuthorization ?? Boolean(options.authorizeRecipient);
  const externalPrincipals = (): readonly ExternalFeedbackPrincipal[] =>
    managedAuthorization ? (options.externalPrincipals?.() ?? []) : [];
  const eventVersion = managedAuthorization ? "accepted:minimal" : "accepted";

  function checkRecipient(
    recipientAccount: string,
    productId: number,
    directoryEntry: RecipientDirectoryEntry | undefined,
  ): { valid: true } | { valid: false; reasonCode: string } {
    if (
      isWecomOnlyPrincipalKey(recipientAccount) &&
      (!managedAuthorization || !options.authorizeRecipient)
    )
      return { valid: false, reasonCode: "recipient_scenario_denied" };
    if (!options.authorizeRecipient) return { valid: true };
    const verdict = options.authorizeRecipient({
      instanceId,
      recipientAccount,
      scenario: "bug_accepted",
      productId,
      directoryEntry,
    });
    if (!verdict)
      return managedAuthorization
        ? { valid: false, reasonCode: "recipient_not_approved" }
        : { valid: true };
    if (!verdict.valid) return verdict;
    return hub.mappingMatches(instanceId, recipientAccount, verdict.wecomUserId)
      ? { valid: true }
      : { valid: false, reasonCode: "mapping_changed" };
  }

  function revalidateDelivery(
    context: ScanContext,
    expectedProduct?: number,
    listed?: BugLifecycleRow,
  ): RevalidateDelivery {
    return async (record, deliverySignal) => {
      ensureReadable(context);
      const productMismatch = () => {
        const source = `bug:${record.objectId}` as const;
        if (
          !context.gaps.some(
            (gap) =>
              gap.source === source &&
              gap.reasonCode === "bug_product_mismatch",
          )
        )
          context.gaps.push({
            source,
            reasonCode: "bug_product_mismatch",
            reason: "Bug 详情产品归属不一致。",
          });
        return { valid: false as const, reasonCode: "bug_product_mismatch" };
      };
      // D1 的发布事实仍未确认，旧版本排队的发布消息也不可继续投递。
      if (record.scenario !== "bug_accepted")
        return { valid: false, reasonCode: "bug_release_disabled" };
      if (record.eventVersion !== eventVersion)
        return { valid: false, reasonCode: "bug_delivery_policy_changed" };
      if (
        !managedAuthorization &&
        isWecomOnlyPrincipalKey(record.recipientAccount)
      )
        return { valid: false, reasonCode: "recipient_scenario_denied" };
      const recipient =
        !managedAuthorization && options.recipientScope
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
          return productMismatch();
        const scopeKey = scopeOf(detail.product);
        const boundary = store.getLaunchBoundary(scopeKey);
        const track = store.get(scopeKey, detail.id);
        const effectiveOpenedDate =
          detail.openedDate ?? listed?.openedDate ?? track?.openedAt;
        if (
          boundary?.baselineCompletedAt == null ||
          boundary.maxHistoricalBugId == null ||
          track?.preLaunchExcluded ||
          isHistoricalBug(
            { id: detail.id, openedDate: effectiveOpenedDate },
            boundary.maxHistoricalBugId,
            boundary.baselineCompletedAt,
          )
        )
          return { valid: false, reasonCode: "bug_pre_launch" };
        if (detail.deleted) return { valid: false, reasonCode: "bug_deleted" };
        if (effectiveOpenedDate == null)
          throw new ProductGap(missingOpenedDate(detail.id));
        if (!track) return { valid: false, reasonCode: "bug_pre_launch" };
        const entries = await (
          managedAuthorization
            ? directoryEntries(context, { loaded: false }, signal)
            : directoryEntries(context)
        ).catch((error: unknown) => {
          const gap = readGap(
            `bug:${record.objectId}`,
            "复核反馈人目录",
            error,
          );
          if (
            !context.gaps.some(
              (existing) =>
                existing.source === gap.source &&
                existing.reasonCode === gap.reasonCode,
            )
          )
            context.gaps.push(gap);
          throw new ProductGap(gap);
        });
        const external = externalPrincipals();
        const { resolved } = resolveBugFeedbackReporters(
          detail.feedbackBy,
          entries,
          false,
          external,
        );
        signal.throwIfAborted();
        ensureReadable(context);
        if (
          !resolved.some(({ account }) => account === record.recipientAccount)
        )
          return { valid: false, reasonCode: "bug_reporter_changed" };
        if (detail.status === "closed" && detail.resolution !== "fixed")
          return { valid: false, reasonCode: "bug_closed" };
        const decision = checkRecipient(
          record.recipientAccount,
          detail.product,
          entries.find(({ account }) => account === record.recipientAccount),
        );
        if (!decision.valid) return decision;
        const moduleId = detail.module;
        return {
          valid: true,
          message: buildBugAcceptedMessage(detail.id, {
            productName: options.productNames?.[String(detail.product)],
            moduleName:
              moduleId == null
                ? undefined
                : options.moduleNames?.[`${detail.product}:${moduleId}`],
            title: detail.title,
            directory: entries,
            externalPrincipals: external,
            isUnsafe: (text) =>
              sanitizeNotificationInlineText(text, 120, options.env) ===
              undefined,
          }),
        };
      } catch (error) {
        if (
          error instanceof BztError &&
          error.details?.reasonCode === "bug_product_mismatch"
        )
          return productMismatch();
        if (error instanceof BztError && error.code === "NOT_FOUND")
          return { valid: false, reasonCode: "bug_or_release_not_found" };
        throw error;
      }
    };
  }

  function seedBaseline(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly BugLifecycleRow[],
  ): void {
    ensureReadable(context);
    store.upsertTracks(
      items.map((bug) => ({
        scopeKey,
        bugId: bug.id,
        productId,
        openedAt: bug.openedDate,
        feedbackBy: null,
        status: bug.status,
        resolution: null,
        resolvedBuildId: null,
        acceptedNotified: true,
        releasedNotified: true,
        releaseId: null,
        terminalClosed: bug.deleted === true,
        terminalReason: bug.deleted ? "bug_deleted" : null,
        listFingerprint: listFingerprint(bug),
        preLaunchExcluded: true,
      })),
      scopeKey,
      true,
    );
  }

  const retryableCancellations = new Set([
    "mapping_revoked",
    "mapping_missing",
    "mapping_changed",
    "recipient_inactive",
    "recipient_not_approved",
    "recipient_product_denied",
    "recipient_scenario_denied",
    "bug_reporter_changed",
  ]);

  async function scanEstablished(
    context: ScanContext,
    scopeKey: string,
    productId: number,
    items: readonly BugLifecycleRow[],
    mode: "dry-run" | "send",
    launch: BugLaunchBoundary,
  ): Promise<ProductOutcome> {
    const maximum = launch.maxHistoricalBugId;
    const completedAt = launch.baselineCompletedAt;
    if (completedAt === null || maximum === null)
      throw new BztError("INVALID_INPUT", "Bug 发送需要完整的上线基线。");
    const tracks = new Map<number, BugLifecycleTrack>(
      store.list(scopeKey).map((track) => [track.bugId, track]),
    );
    const listedById = new Map(items.map((bug) => [bug.id, bug]));
    const updates = new Map<number, BugLifecycleTrackUpdate>();
    const pendingCancels: TerminalCancel[] = [];
    function excludeHistorical(update: BugLifecycleTrackUpdate) {
      update.preLaunchExcluded = true;
      update.acceptedNotified = true;
      update.releasedNotified = true;
      update.feedbackBy = null;
      pendingCancels.push({ bugId: update.bugId, reason: "bug_pre_launch" });
    }
    for (const track of tracks.values()) {
      if (track.preLaunchExcluded) continue;
      const listed = listedById.get(track.bugId);
      const openedAt = listed?.openedDate ?? track.openedAt;
      const historical = isHistoricalBug(
        { id: track.bugId, openedDate: openedAt },
        maximum,
        completedAt,
      );
      if (track.terminalClosed && !historical) continue;
      const update: BugLifecycleTrackUpdate = {
        scopeKey,
        bugId: track.bugId,
        productId,
        openedAt,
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
        preLaunchExcluded: track.preLaunchExcluded,
      };
      if (
        track.bugId <= maximum ||
        (historical && (!listed || track.terminalClosed))
      )
        excludeHistorical(update);
      updates.set(track.bugId, update);
    }

    function closeTrack(
      update: BugLifecycleTrackUpdate,
      reason: NonNullable<BugLifecycleTrackUpdate["terminalReason"]>,
    ): void {
      update.terminalClosed = true;
      update.terminalReason = reason;
      pendingCancels.push({ bugId: update.bugId, reason });
    }

    for (const bug of items) {
      const existing = tracks.get(bug.id);
      if (existing?.preLaunchExcluded || existing?.terminalClosed) continue;
      let update = updates.get(bug.id);
      if (update?.preLaunchExcluded) continue;
      if (!update) {
        const historical = bug.id <= maximum;
        update = {
          scopeKey,
          productId,
          bugId: bug.id,
          openedAt: bug.openedDate,
          status: bug.status,
          feedbackBy: null,
          resolution: null,
          resolvedBuildId: null,
          acceptedNotified: historical,
          releasedNotified: historical,
          releaseId: null,
          terminalClosed: bug.deleted === true,
          terminalReason: bug.deleted ? "bug_deleted" : null,
          detailFailCount: 0,
          listFingerprint: listFingerprint(bug),
          releaseFingerprint: null,
          preLaunchExcluded: historical,
        };
        updates.set(bug.id, update);
        if (historical) {
          excludeHistorical(update);
          continue;
        }
      }
      if (bug.deleted) {
        closeTrack(update, "bug_deleted");
        continue;
      }
      update.feedbackBy = feedbackText(bug.feedbackBy);
    }

    const detailTargets = [...updates.values()].filter((update) => {
      if (update.terminalClosed || update.preLaunchExcluded) return false;
      const listed = listedById.get(update.bugId);
      return (
        !listed ||
        update.openedAt == null ||
        (update.detailFailCount ?? 0) > 0 ||
        listed.feedbackBy === undefined ||
        listed.status !== update.status ||
        listFingerprint(listed) !== update.listFingerprint
      );
    });
    const awaitingDetail = new Set(detailTargets.map(({ bugId }) => bugId));
    for (const update of detailTargets) {
      const { bugId } = update;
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
      awaitingDetail.delete(bugId);
      update.detailFailCount = 0;
      const listed = listedById.get(bugId);
      update.listFingerprint = listFingerprint(listed);
      update.openedAt =
        detail.openedDate ??
        listed?.openedDate ??
        tracks.get(bugId)?.openedAt ??
        null;
      if (
        isHistoricalBug(
          { id: bugId, openedDate: update.openedAt },
          maximum,
          completedAt,
        )
      ) {
        excludeHistorical(update);
        continue;
      }
      if (detail.deleted) {
        closeTrack(update, "bug_deleted");
        continue;
      }
      update.status = detail.status;
      update.feedbackBy = feedbackText(detail.feedbackBy);
      update.resolution = detail.resolution || null;
      update.resolvedBuildId = detail.resolvedBuildId;
      if (detail.status === "closed" && detail.resolution !== "fixed")
        closeTrack(update, "bug_closed");
    }

    for (const update of updates.values()) {
      if (update.preLaunchExcluded) continue;
      if (
        isHistoricalBug(
          { id: update.bugId, openedDate: update.openedAt },
          maximum,
          completedAt,
        )
      ) {
        excludeHistorical(update);
      } else if (
        !update.terminalClosed &&
        !awaitingDetail.has(update.bugId) &&
        update.openedAt == null
      ) {
        context.gaps.push(missingOpenedDate(update.bugId));
      }
    }

    const changed = [...updates.values()]
      .map((row) => ({ ...row, feedbackBy: null }))
      .filter((row) => {
        const previous: Readonly<Record<string, unknown>> | undefined =
          tracks.get(row.bugId);
        return (
          !previous ||
          Object.entries<unknown>(row).some(
            ([field, value]) => previous[field] !== value,
          )
        );
      });
    ensureReadable(context);
    // 上线分类先持久化，再派发。每次派发前重新读取分类。
    store.upsertTracks(changed);
    for (const { bugId, reason } of pendingCancels) {
      hub.cancelPendingForObject(instanceId, "bug", bugId, reason);
      store.cancelPendingReporterNotifications(
        `${instanceId}:product:${productId}`,
        bugId,
      );
    }

    const pending = [...updates.values()].filter(
      (row) =>
        !row.preLaunchExcluded &&
        !row.terminalClosed &&
        row.openedAt != null &&
        !awaitingDetail.has(row.bugId) &&
        row.feedbackBy !== null,
    );
    const entries = pending.length > 0 ? await directoryEntries(context) : [];
    const external = pending.length > 0 ? externalPrincipals() : [];
    const recipients = new Map(entries.map((entry) => [entry.account, entry]));
    for (const prior of store
      .listReporterNotifications(scopeKey)
      .filter(
        ({ eventType, outboxId, state }) =>
          eventType === "accepted" &&
          outboxId !== null &&
          (state === "pending" || state === "sending"),
      )) {
      if (prior.outboxId === null) continue;
      const delivery = hub.deliveryResult(prior.outboxId);
      if (delivery && delivery.state !== prior.state)
        store.updateReporterState(prior.outboxId, delivery.state);
    }
    const priorEvents = new Map(
      store
        .listReporterNotifications(scopeKey)
        .filter(({ eventType }) => eventType === "accepted")
        .map((row) => [`${row.bugId}:${row.recipientAccount}`, row]),
    );
    let accepted = 0;
    let undeliverable = 0;
    const acceptedTracks: BugLifecycleTrackUpdate[] = [];
    for (const update of pending) {
      const bugId = update.bugId;
      const { resolved, unresolved } = resolveBugFeedbackReporters(
        update.feedbackBy,
        entries,
        false,
        external,
      );
      undeliverable += unresolved.length;
      let acceptedThisBug = false;
      for (const { account: recipientAccount } of resolved) {
        const prior = priorEvents.get(`${bugId}:${recipientAccount}`);
        let retryId: number | null = null;
        if (prior) {
          if (prior.outboxId === null) continue;
          const delivery = hub.deliveryResult(prior.outboxId);
          if (delivery && delivery.state !== prior.state)
            store.saveReporterNotification({
              scopeKey,
              bugId,
              recipientAccount,
              eventType: "accepted",
              state: delivery.state,
              outboxId: prior.outboxId,
              releaseId: null,
            });
          if (
            delivery?.state !== "cancelled" ||
            !retryableCancellations.has(delivery.reasonCode ?? "")
          )
            continue;
          retryId = prior.outboxId;
        }
        const mapping = hub.mappingStatus(instanceId, recipientAccount);
        const authorized = checkRecipient(
          recipientAccount,
          productId,
          recipients.get(recipientAccount),
        );
        if (
          !authorized.valid ||
          mapping === "missing" ||
          mapping === "pending" ||
          mapping === "revoked" ||
          mapping === "ambiguous"
        ) {
          undeliverable++;
          continue;
        }
        const result = await notify(
          {
            scenario: "bug_accepted",
            instanceId,
            recipientAccount,
            objectType: "bug",
            objectId: bugId,
            eventVersion,
            dedupeKey: `${instanceId}:bug:${mode}:${bugId}:${recipientAccount}:${eventVersion}${retryId === null ? "" : ":" + retryId}`,
            // 标题只在权限复核后渲染。出箱从不保存题目。
            message: buildBugAcceptedMessage(bugId),
            mode,
          },
          revalidateDelivery(context, productId, listedById.get(bugId)),
          context,
        );
        if (resultUndeliverable(result)) undeliverable++;
        if (!consumed(result)) continue;
        store.saveReporterNotification({
          scopeKey,
          bugId,
          recipientAccount,
          eventType: "accepted",
          state: result.state,
          outboxId: result.outboxId ?? null,
          releaseId: null,
        });
        acceptedThisBug = true;
        accepted++;
      }
      if (acceptedThisBug && !update.acceptedNotified)
        acceptedTracks.push({
          ...update,
          acceptedNotified: true,
          feedbackBy: null,
        });
    }
    ensureReadable(context);
    store.upsertTracks(acceptedTracks);
    return { accepted, undeliverable };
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
      let undeliverable = 0;
      for (const productId of config.products) {
        try {
          ensureReadable(context);
          const scopeKey = scopeOf(productId);
          const launch = store.beginLaunch(scopeKey);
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
          if (launch.baselineCompletedAt === null) {
            seedBaseline(context, scopeKey, productId, listed.items);
            baselineEstablished = true;
          } else {
            const outcome = await scanEstablished(
              context,
              scopeKey,
              productId,
              listed.items,
              mode,
              launch,
            );
            acceptedNotified += outcome.accepted;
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
        releasedNotified: 0,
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
      const results = await hub.flushPending({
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
      if (!closed) {
        for (const result of results)
          if (result.outboxId !== undefined)
            store.updateReporterState(result.outboxId, result.state);
      }
      return results;
    },

    close(): void {
      if (closed) return;
      closed = true;
      store.close();
    },
  };
}
