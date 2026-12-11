import { createHash } from "node:crypto";
import { z } from "zod";
import { BztError } from "../core/errors.ts";
import type { CacheRepository } from "../core/store/repositories.ts";
import { authRecheckGapCode } from "./read-gap.ts";
import {
  storyCachePrefixes,
  storyCacheState,
  type StoryCacheState,
} from "./story-cache.ts";

const ttlMs = 7 * 24 * 60 * 60 * 1000;
const checkIntervalMs = 5 * 60 * 1000;
const prefix = "portal-report-v1:";
const aclCachePrefixes = [prefix, ...storyCachePrefixes, "resolve_context:"];
const report = z.looseObject({
  ok: z.literal(true),
  completeness: z.enum(["complete", "partial"]),
});
const gapList = z.object({
  gaps: z.array(z.object({ reason: z.string() })).optional(),
});
const row = z.object({ savedAt: z.int(), report });
type Snapshot = z.infer<typeof row>;
const probeRow = z.object({
  checkedAt: z.int(),
  revision: z.string().optional(),
});
export type PortalReadMode = "default" | "sync" | "cached";

function stableJson(value: unknown) {
  return JSON.stringify(value, (_: string, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)),
        )
      : entry,
  );
}

const hash = (value: unknown) =>
  createHash("sha256").update(stableJson(value)).digest("hex");

function response(entry: Snapshot, fromCache: boolean, retained = false) {
  return {
    ...entry.report,
    snapshot: {
      savedAt: entry.savedAt,
      fromCache,
      ...(retained && { retained }),
    },
  };
}

function accessGapCode(
  gaps: readonly { reason: string }[],
): "AUTH_FAILED" | "PERMISSION_DENIED" | "NOT_FOUND" | undefined {
  if (gaps.some(({ reason }) => reason.includes("AUTH_FAILED"))) {
    return "AUTH_FAILED";
  }
  if (
    gaps.some(
      ({ reason }) =>
        reason.includes("PERMISSION_DENIED") ||
        reason.includes("没有该迭代的查看权限"),
    )
  ) {
    return "PERMISSION_DENIED";
  }
  if (gaps.some(({ reason }) => reason.includes("NOT_FOUND"))) {
    return "NOT_FOUND";
  }
  return undefined;
}

function isAccessDenial(error: unknown): boolean {
  return (
    error instanceof BztError &&
    (error.code === "AUTH_FAILED" ||
      error.code === "PERMISSION_DENIED" ||
      error.code === "NOT_FOUND")
  );
}

export interface PortalSnapshotOptions {
  readonly ttlMs?: number;
  readonly bypassTools?: ReadonlySet<string>;
  readonly disableReportCache?: boolean;
  readonly failClosedOnPartial?: boolean;
}

export function createPortalSnapshots(
  cache: Pick<CacheRepository, "get" | "set" | "pruneExpired" | "trimPrefix"> &
    Partial<Pick<CacheRepository, "delete">>,
  clock: () => number,
  sampleActivity: () => Promise<unknown>,
  options: PortalSnapshotOptions = {},
) {
  const effectiveTtlMs = options.ttlMs ?? ttlMs;
  const bypassTools = options.bypassTools;
  const disableReportCache = options.disableReportCache === true;
  const failClosedOnPartial = options.failClosedOnPartial === true;
  const stories = storyCacheState(cache);
  const inFlight = new Map<string, Promise<unknown>>();
  let probe: Promise<z.infer<typeof probeRow>> | undefined;
  let generation = 0;
  let aclGeneration = 0;
  let cacheDisabled = false;

  function assertCurrentAcl(stamp: number) {
    if (aclGeneration !== stamp) {
      throw new BztError("PERMISSION_DENIED", "上游权限已变更，请重新读取。");
    }
  }

  function load<T>(key: string, schema: z.ZodType<T>): T | undefined {
    try {
      const raw = cache.get(key);
      return raw ? schema.parse(JSON.parse(raw)) : undefined;
    } catch {
      return undefined;
    }
  }

  function save(key: string, value: unknown) {
    if (cacheDisabled) return;
    try {
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json) <= 2 * 1024 * 1024)
        cache.set(key, json, effectiveTtlMs);
    } catch {
      // 本地缓存不可用时，仍可直接显示已取得的数据。
    }
  }

  function evict(key: string) {
    try {
      cache.delete?.(key);
    } catch {
      // O-11：淘汰失败时禁用报表缓存，后续读取直接走实时数据。
      cacheDisabled = true;
    }
  }
  try {
    cache.pruneExpired();
  } catch {
    // 快照不是登录的前置条件。
  }

  function invalidateAfterDenial() {
    try {
      invalidate();
    } catch {
      // 清理失败已触发实时读取，保留原来的上游拒绝。
    }
  }

  async function read(
    role: string,
    tool: string,
    input: unknown,
    mode: PortalReadMode,
    fetchReport: () => Promise<unknown>,
    configRevision = "",
  ) {
    if (
      disableReportCache ||
      cacheDisabled ||
      stories.disabled ||
      bypassTools?.has(tool)
    ) {
      if (mode === "cached") return { ok: false };
      const aclStamp = aclGeneration;
      let result: unknown;
      try {
        result = await fetchReport();
        const parsed = report.safeParse(result);
        if (parsed.success && parsed.data.completeness === "partial") {
          // 普通数据缺口只使报表失效，不阻断当前请求或并发读取。
          if (disableReportCache) {
            const gaps = gapList.safeParse(result).data?.gaps ?? [];
            const gapCode = accessGapCode(gaps);
            if (gapCode === "AUTH_FAILED") {
              throw new BztError("AUTH_FAILED", "无法确认当前禅道会话。");
            }
            if (gapCode === "PERMISSION_DENIED") {
              throw new BztError(
                "PERMISSION_DENIED",
                "当前账号无权查看所请求的禅道数据。",
              );
            }
            if (gapCode === "NOT_FOUND") {
              throw new BztError(
                "NOT_FOUND",
                "所请求的对象不存在或当前账号无权查看。",
              );
            }
            // 聚合读取可能将复核失败记为数据缺口。门户保留相同的可重试错误语义。
            for (const { reason } of gaps) {
              const code = authRecheckGapCode(reason);
              if (code) throw new BztError(code, reason);
            }
          }
          if (!stories.disabled) clearCache([prefix]);
        }
      } catch (error) {
        if (isAccessDenial(error)) invalidateAfterDenial();
        throw error;
      }
      assertCurrentAcl(aclStamp);
      return result;
    }
    const key = prefix + hash([configRevision, role, tool, input]);
    const loaded = load(key, row);
    const old =
      loaded && clock() - loaded.savedAt < effectiveTtlMs ? loaded : undefined;
    if (loaded && !old) evict(key);
    if (old && mode !== "sync") return response(old, true);
    if (mode === "cached") return { ok: false };
    const pending = inFlight.get(key);
    if (pending) return pending;
    const stamp = generation;
    const aclStamp = aclGeneration;
    const update = (async () => {
      try {
        const result = await fetchReport();
        if (stories.disabled) return result;
        const parsed = report.safeParse(result);
        if (!parsed.success) {
          return old ? response(old, true, true) : result;
        }
        if (
          old?.report.completeness === "complete" &&
          parsed.data.completeness === "partial"
        ) {
          if (failClosedOnPartial) {
            evict(key);
            return result;
          }
          return response(old, true, true);
        }
        const entry = { report: parsed.data, savedAt: clock() };
        if (generation === stamp) {
          save(key, entry);
          try {
            cache.trimPrefix(prefix, 128);
          } catch {
            // 过期记录仍会由缓存有效期清理。
          }
        }
        return response(entry, false);
      } catch (error) {
        if (isAccessDenial(error)) {
          invalidateAfterDenial();
          throw error;
        }
        if (error instanceof BztError && error.code === "INVALID_INPUT") {
          evict(key);
          throw error;
        }
        if (old && !stories.disabled) return response(old, true, true);
        throw error;
      }
    })().then((result) => {
      assertCurrentAcl(aclStamp);
      return result;
    });
    inFlight.set(key, update);
    try {
      return await update;
    } finally {
      if (inFlight.get(key) === update) inFlight.delete(key);
    }
  }

  async function check(
    role: string,
    acknowledge?: string,
    section = "workbench",
    sampleOverride?: () => Promise<unknown>,
  ) {
    const key = "portal-activity-v1";
    const baselineKey = "portal-activity-base-v1:" + role + ":" + section;
    const previous = load(key, probeRow);
    if (!previous || clock() - previous.checkedAt >= checkIntervalMs) {
      probe ??= (async () => {
        const checkedAt = clock();
        try {
          const sampler = sampleOverride ?? sampleActivity;
          const current = { checkedAt, revision: hash(await sampler()) };
          save(key, current);
          return current;
        } catch {
          const failure = { checkedAt };
          save(key, failure);
          return failure;
        }
      })().finally(() => {
        probe = undefined;
      });
    }
    const activity = (await probe) ?? previous;
    let baseline = load(baselineKey, z.string());
    const revision = activity?.revision;
    if (revision && (!baseline || acknowledge === revision)) {
      baseline = revision;
      save(baselineKey, baseline);
    }
    return {
      revision,
      changed: Boolean(revision && baseline !== revision),
      available: Boolean(revision),
    };
  }

  function clearCache(
    prefixes: readonly string[],
    affectedStories?: StoryCacheState,
  ) {
    generation++;
    inFlight.clear();
    for (const keyPrefix of prefixes) {
      try {
        cache.trimPrefix(keyPrefix, 0);
      } catch (error) {
        const errcode =
          error instanceof BztError ? error.details?.errcode : undefined;
        // O-11：无法清理时禁用报表缓存，避免旧键继续命中。
        cacheDisabled = true;
        // 权限清理可能在触及需求前就中断，跟踪查询也须切换为实时读取。
        if (affectedStories) affectedStories.disabled = true;
        // SQLite 扩展错误码的低字节是主码，BUSY (5) 与 LOCKED (6) 是临时锁争用。
        if (typeof errcode !== "number" || ![5, 6].includes(errcode & 0xff))
          throw error;
      }
    }
  }

  function invalidate() {
    aclGeneration++;
    stories.generation++;
    clearCache(aclCachePrefixes, stories);
  }

  function aclVersion() {
    return aclGeneration;
  }

  return {
    read,
    check,
    invalidate,
    aclVersion,
  };
}
