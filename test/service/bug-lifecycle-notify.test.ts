import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WecomApplicationChannel } from "../../src/api/wecom-application.ts";
import { createScopedCollectorClient } from "../../src/api/client.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { resolveBugFeedbackReporters } from "../../src/domain/bug-feedback.ts";
import {
  createRecipientAuthorization,
  externalFeedbackPrincipals,
  type RecipientAuthorizationDecision,
  type RecipientDeliveryInput,
} from "../../src/services/recipient-authorization.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
import { notificationBugDiagnostics } from "../../src/services/notification-admin-views.ts";
import type { BugLifecycleNotifyConfig } from "../../src/core/server-config.ts";
import {
  createBugLifecycleNotifier,
  type BugLifecycleNotifier,
  type BugLifecycleScanBoundary,
} from "../../src/services/bug-lifecycle-notify.ts";
import {
  createNotificationHub,
  type NotificationHub,
} from "../../src/services/notification-hub.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import { mockReadClient } from "../contract/read-fixture.ts";

interface FakeDetail {
  readonly product?: number;
  readonly module?: number;
  readonly title?: string;
  readonly status?: string;
  readonly resolution?: string;
  readonly resolvedBuild?: unknown;
  readonly feedbackBy?: string | null;
  readonly deleted?: boolean;
}

interface FakeBug {
  readonly id: number;
  readonly product: number;
  readonly status: string;
  readonly title: string;
  readonly module?: number;
  readonly feedbackBy?: string | null;
  readonly deleted?: boolean;
  readonly listBuild?: string;
  readonly openedDate?: string | null;
  readonly detail?: FakeDetail;
}

interface FakeRelease {
  readonly id: number;
  readonly name: string;
  readonly product: number;
  readonly status: string;
  readonly deleted?: boolean;
  readonly buildIds: readonly number[];
}

interface FakeUser {
  readonly account: string;
  readonly realname: string;
  readonly deleted?: boolean;
}

interface Faults {
  bugList?: number;
  bugDetail?: number;
  releases?: number;
  releaseDetail?: number;
  users?: number;
}

interface FakeState {
  omitBugDescription?: boolean;
  bugs: FakeBug[];
  details: FakeBug[];
  releases: FakeRelease[];
  users: FakeUser[];
  shownIds?: Set<number>;
  bugTotal?: number;
  releaseTotal?: number;
  productSwap?: boolean;
  faults: Faults;
  detailFaultIds?: Set<number>;
}

const dirs: string[] = [];
let active: Harness | undefined;

afterEach(() => {
  active?.close();
  active = undefined;
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function bug(
  id: number,
  status: string,
  feedbackBy: string | null,
  detail?: FakeDetail,
  extra: Partial<FakeBug> = {},
): FakeBug {
  return {
    id,
    product: 42,
    status,
    title: "示例标题",
    feedbackBy,
    detail,
    ...extra,
  };
}

function release(
  id: number,
  status: string,
  buildIds: readonly number[],
  extra: Partial<FakeRelease> = {},
): FakeRelease {
  return {
    id,
    name: "示例版本",
    product: 42,
    status,
    buildIds,
    ...extra,
  };
}

function failure(status: number): Response {
  return Response.json({ error: "fixture-failure" }, { status });
}

function releaseRow(row: FakeRelease, buildId: number | undefined) {
  return {
    id: row.id,
    name: row.name,
    product: row.product,
    date: "2026-11-30",
    releasedDate: "2026-11-30",
    status: row.status,
    deleted: row.deleted ?? false,
    build: buildId === undefined ? "" : { id: buildId, name: "示例文本" },
    builds: row.buildIds.map((id) => ({ id, name: "示例文本" })),
  };
}

function router(state: FakeState) {
  return (url: URL): Response => {
    const path = url.pathname.replace(/^\/zentao/u, "");
    if (path === "/api.php/v2/users") {
      if (state.faults.users !== undefined) return failure(state.faults.users);
      return Response.json(
        {
          total: state.users.length,
          users: state.users.map((user, index) => ({
            id: index + 1,
            account: user.account,
            realname: user.realname,
            dept: 0,
            role: "",
            pinyin: "",
            deleted: user.deleted ?? false,
          })),
        },
        { status: 200 },
      );
    }
    const bugList = /^\/api\.php\/v1\/products\/(\d+)\/bugs$/u.exec(path);
    if (bugList) {
      if (state.faults.bugList !== undefined)
        return failure(state.faults.bugList);
      const productId = Number(bugList[1]);
      const page = Number(url.searchParams.get("page") ?? 1);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const matched = state.productSwap
        ? state.bugs
        : state.bugs.filter((entry) => entry.product === productId);
      const visible =
        state.shownIds === undefined
          ? matched
          : matched.filter((entry) => state.shownIds?.has(entry.id));
      return Response.json(
        {
          page,
          limit,
          total: state.bugTotal ?? visible.length,
          bugs: visible
            .slice((page - 1) * limit, page * limit)
            .map((entry) => ({
              id: entry.id,
              product: entry.product,
              title: entry.title,
              module: entry.module,
              status: entry.status,
              severity: 3,
              feedbackBy: entry.feedbackBy,
              deleted: entry.deleted ?? false,
              resolvedBuild: entry.listBuild,
              openedDate:
                entry.openedDate === undefined
                  ? "2026-12-03 10:00:01"
                  : entry.openedDate,
            })),
        },
        { status: 200 },
      );
    }
    const bugDetail = /^\/api\.php\/v1\/bugs\/(\d+)$/u.exec(path);
    if (bugDetail) {
      const id = Number(bugDetail[1]);
      if (
        state.faults.bugDetail !== undefined ||
        state.detailFaultIds?.has(id) === true
      )
        return failure(state.faults.bugDetail ?? 403);
      const entry =
        state.bugs.find((candidate) => candidate.id === id) ??
        state.details.find((candidate) => candidate.id === id);
      if (entry === undefined) return failure(404);
      const detail = entry.detail ?? {};
      return Response.json(
        {
          id: entry.id,
          product: detail.product ?? entry.product,
          status: detail.status ?? entry.status,
          title: state.omitBugDescription
            ? undefined
            : (detail.title ?? entry.title),
          module: state.omitBugDescription
            ? null
            : (detail.module ?? entry.module),
          resolution: detail.resolution ?? "",
          openedDate: entry.openedDate,
          resolvedBuild: detail.resolvedBuild ?? null,
          feedbackBy:
            detail.feedbackBy === undefined
              ? (entry.feedbackBy ?? null)
              : detail.feedbackBy,
          deleted: detail.deleted ?? entry.deleted ?? false,
        },
        { status: 200 },
      );
    }
    const releaseList = /^\/api\.php\/v1\/products\/(\d+)\/releases$/u.exec(
      path,
    );
    if (releaseList) {
      if (state.faults.releases !== undefined)
        return failure(state.faults.releases);
      const productId = Number(releaseList[1]);
      const page = Number(url.searchParams.get("page") ?? 1);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const matched = state.releases.filter(
        (entry) => entry.product === productId,
      );
      const rows = matched.flatMap((entry) =>
        entry.buildIds.length === 0
          ? [releaseRow(entry, undefined)]
          : entry.buildIds.map((buildId) => releaseRow(entry, buildId)),
      );
      return Response.json(
        {
          page,
          limit,
          total: state.releaseTotal ?? matched.length,
          releases: rows.slice((page - 1) * limit, page * limit),
        },
        { status: 200 },
      );
    }
    const releaseDetail = /^\/api\.php\/v1\/releases\/(\d+)$/u.exec(path);
    if (releaseDetail) {
      if (state.faults.releaseDetail !== undefined)
        return failure(state.faults.releaseDetail);
      const id = Number(releaseDetail[1]);
      const entry = state.releases.find((candidate) => candidate.id === id);
      if (entry === undefined) return failure(404);
      return Response.json(releaseRow(entry, entry.buildIds[0]), {
        status: 200,
      });
    }
    return failure(404);
  };
}

interface MappingInput {
  readonly account: string;
  readonly wecomUserId: string;
  readonly status: "approved" | "pending" | "revoked";
}

interface SetupInput {
  readonly bugs?: readonly FakeBug[];
  readonly details?: readonly FakeBug[];
  readonly releases?: readonly FakeRelease[];
  readonly users?: readonly FakeUser[];
  readonly shownIds?: Set<number>;
  readonly bugTotal?: number;
  readonly releaseTotal?: number;
  readonly productSwap?: boolean;
  readonly faults?: Faults;
  readonly detailFaultIds?: Set<number>;
  readonly mappings?: readonly MappingInput[];
  readonly mode?: "off" | "dry-run" | "send";
  readonly products?: readonly number[];
  readonly productNames?: Readonly<Record<string, string>>;
  readonly moduleNames?: Readonly<Record<string, string>>;
  readonly send?: WecomApplicationChannel["send"];
  readonly authorizeRecipient?: (
    input: RecipientDeliveryInput,
  ) => RecipientAuthorizationDecision;
  readonly externalPrincipals?: Parameters<
    typeof createBugLifecycleNotifier
  >[0]["externalPrincipals"];
}

interface Harness {
  readonly state: FakeState;
  readonly dataDir: string;
  readonly send: ReturnType<typeof vi.fn<WecomApplicationChannel["send"]>>;
  readonly audit: string[];
  readonly fetch: ReturnType<typeof mockReadClient>["fetch"];
  readonly scan: (
    boundary?: BugLifecycleScanBoundary,
  ) => ReturnType<BugLifecycleNotifier["scan"]>;
  readonly flushPending: () => ReturnType<BugLifecycleNotifier["flushPending"]>;
  readonly restart: () => void;
  readonly setMappings: (mappings: readonly MappingInput[]) => void;
  readonly summary: () => ReturnType<NotificationHub["summary"]>;
  readonly advance: (ms: number) => void;
  readonly close: () => void;
}

const defaultMappings: readonly MappingInput[] = [
  { account: "alice", wecomUserId: "wx-alice", status: "approved" },
  { account: "bob", wecomUserId: "wx-bob", status: "approved" },
];
const defaultUsers: readonly FakeUser[] = [
  { account: "alice", realname: "爱丽丝" },
  { account: "bob", realname: "鲍勃" },
];

function setup(input: SetupInput = {}): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-bug-lifecycle-"));
  dirs.push(dataDir);
  const state: FakeState = {
    bugs: [...(input.bugs ?? [])],
    details: [...(input.details ?? [])],
    releases: [...(input.releases ?? [])],
    users: [...(input.users ?? defaultUsers)],
    faults: { ...(input.faults ?? {}) },
    shownIds: input.shownIds,
    bugTotal: input.bugTotal,
    releaseTotal: input.releaseTotal,
    productSwap: input.productSwap,
    detailFaultIds: input.detailFaultIds,
  };
  const { client, fetch } = mockReadClient(router(state));
  let now = Date.parse("2026-12-03T02:00:00Z");
  let hub: NotificationHub | undefined;
  let notifier: BugLifecycleNotifier | undefined;
  const audit: string[] = [];
  const send = vi.fn<WecomApplicationChannel["send"]>(
    input.send ?? (async () => ({ status: "accepted", retryable: false })),
  );
  const mode = input.mode ?? "send";
  let mappings = input.mappings ?? defaultMappings;
  const config: BugLifecycleNotifyConfig =
    mode === "off"
      ? { mode: "off" }
      : { mode, products: [...(input.products ?? [42])] };
  const open = () => {
    hub = createNotificationHub({
      dataDir,
      clock: () => now,
      timezone: "Asia/Shanghai",
      identityResolver: createWecomIdentityResolver(
        mappings.map(({ account, wecomUserId, status }) => ({
          instanceId: "primary",
          zentaoAccount: account,
          wecomUserId,
          status,
        })),
      ),
      channel: { send },
      logSink: (line) => audit.push(line),
      env: { BZT_WECOM_APP_SECRET: "fixture-app-secret" },
    });
    notifier = createBugLifecycleNotifier({
      instanceId: "primary",
      client: input.authorizeRecipient
        ? createScopedCollectorClient(client, {
            products: [42],
            projects: [],
            allowDirectory: true,
          })
        : client,
      hub,
      dataDir,
      config,
      clock: () => now,
      env: { BZT_WECOM_APP_SECRET: "fixture-app-secret" },
      productNames: input.productNames,
      moduleNames: input.moduleNames,
      authorizeRecipient: input.authorizeRecipient,
      externalPrincipals: input.externalPrincipals,
      ...(input.authorizeRecipient && {
        recipientScope: () => {
          throw new Error("禁止使用员工会话");
        },
      }),
    });
  };
  open();
  const harness: Harness = {
    state,
    dataDir,
    send,
    audit,
    fetch,
    scan: (boundary = {}) => {
      if (!notifier) throw new Error("notifier closed");
      return notifier.scan(boundary);
    },
    flushPending: () => {
      if (!notifier) throw new Error("notifier closed");
      return notifier.flushPending();
    },
    restart: () => {
      notifier?.close();
      hub?.close();
      open();
    },
    setMappings: (next) => {
      mappings = next;
    },
    summary: () => {
      if (!hub) throw new Error("hub closed");
      return hub.summary();
    },
    advance: (ms) => {
      now += ms;
    },
    close: () => {
      notifier?.close();
      hub?.close();
      notifier = undefined;
      hub = undefined;
    },
  };
  active = harness;
  return harness;
}

function enqueueBug(outbox: ReturnType<typeof openNotificationStore>) {
  return outbox.enqueue({
    dedupeKey: "fixture-bug-125",
    instanceId: "primary",
    recipientAccount: "alice",
    wecomUserId: "wx-alice",
    scenario: "bug_accepted",
    objectType: "bug",
    objectId: 125,
    eventVersion: "accepted",
    maxAttempts: 3,
    nextAttemptAt: 0,
    payload: {
      mode: "send",
      quietHoursPolicy: "immediate",
      message: { type: "markdown", content: "Bug #125" },
    },
  });
}

function trackRows(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, "bug-lifecycle.db"));
  try {
    return db
      .prepare(
        "SELECT bug_id AS bugId, accepted_notified AS accepted, released_notified AS released FROM bug_lifecycle_tracks ORDER BY bug_id",
      )
      .all();
  } finally {
    db.close();
  }
}

describe("Bug 生命周期通知服务", () => {
  it("R4-P1-4 postpones an existing Bug without creation time and excludes it when historical time is recovered", async () => {
    const fx = setup({ bugs: [bug(100, "active", null)] });
    await fx.scan();
    fx.state.bugs.push(bug(125, "active", null));
    await fx.scan();
    const tracks = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"));
    const outbox = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    try {
      // Simulate an upgraded track whose previous schema did not store opened_at.
      if (
        tracks
          .prepare(
            "SELECT 1 FROM pragma_table_info('bug_lifecycle_tracks') WHERE name='opened_at'",
          )
          .get()
      )
        tracks
          .prepare(
            "UPDATE bug_lifecycle_tracks SET opened_at=NULL WHERE bug_id=125",
          )
          .run();
      fx.state.bugs[1] = bug(125, "active", "alice", undefined, {
        openedDate: null,
      });
      const { row } = enqueueBug(outbox);
      expect(await fx.flushPending()).toMatchObject([
        { state: "pending", reasonCode: "revalidation_unavailable" },
      ]);
      expect(await fx.scan()).toMatchObject({
        completeness: "partial",
        gaps: [
          expect.objectContaining({
            source: "bug:125",
            reasonCode: "schema_mismatch",
          }),
        ],
        acceptedNotified: 0,
      });
      expect(outbox.findOutbox(row.id)?.state).toBe("pending");

      tracks
        .prepare(
          "UPDATE bug_lifecycle_tracks SET opened_at=(SELECT baseline_completed_at FROM bug_launch_boundaries) WHERE bug_id=125",
        )
        .run();
      expect(await fx.scan()).toMatchObject({
        completeness: "complete",
        acceptedNotified: 0,
      });
      expect(outbox.findOutbox(row.id)).toMatchObject({
        state: "cancelled",
        reasonCode: "bug_pre_launch",
      });
      expect(fx.send).not.toHaveBeenCalled();
    } finally {
      outbox.close();
      tracks.close();
    }
  });

  it("R4-P2-5 cancels only pending and sending reporter receipts and reflects cancellation in the admin view", async () => {
    const fx = setup({ bugs: [bug(125, "active", "alice")] });
    await fx.scan();
    const store = openBugLifecycleStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    const outbox = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    const grants = openRecipientGrantStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    const scopeKey = "primary:product:42";
    try {
      const { row } = enqueueBug(outbox);
      for (const [recipientAccount, state, outboxId] of [
        ["alice", "pending", row.id],
        ["bob", "sending", null],
        ["carol", "accepted", null],
        ["david", "unknown", null],
      ] as const)
        store.saveReporterNotification({
          scopeKey,
          bugId: 125,
          recipientAccount,
          eventType: "accepted",
          state,
          outboxId,
          releaseId: null,
        });
      // The boundary expands during a restore, leaving a previously live track to be excluded.
      const db = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"));
      try {
        db.exec(
          "UPDATE bug_lifecycle_tracks SET pre_launch_excluded=0 WHERE bug_id=125",
        );
      } finally {
        db.close();
      }
      await fx.scan();
      expect(outbox.findOutbox(row.id)?.state).toBe("cancelled");
      // A deferred result arriving from an in-flight check cannot reopen the cancelled receipt.
      store.updateReporterState(row.id, "pending");
      expect(
        store
          .listReporterNotifications(scopeKey)
          .map(({ recipientAccount, state }) => [recipientAccount, state])
          .sort(),
      ).toEqual([
        ["alice", "cancelled"],
        ["bob", "cancelled"],
        ["carol", "accepted"],
        ["david", "unknown"],
      ]);
      const { client } = mockReadClient(router(fx.state));
      const diagnostics = await notificationBugDiagnostics(
        {
          client,
          account: "alice",
          instanceId: "primary",
          team: teamConfigSchema.parse({}),
          timezone: "Asia/Shanghai",
          clock: () => 0,
          isAuthorized: () => true,
        },
        { mode: "send", products: [42] },
        [],
        grants,
        () => store.listReporterNotifications(scopeKey),
        () => store.get(scopeKey, 125)?.preLaunchExcluded,
      );
      expect(diagnostics.bugs).toEqual([
        expect.objectContaining({
          bugId: 125,
          feedbackByTokens: [
            expect.objectContaining({ deliveryState: "cancelled" }),
          ],
        }),
      ]);
    } finally {
      grants.close();
      outbox.close();
      store.close();
    }
  });

  it("纯企微反馈者被直接撤销授权后同步取消出箱与逐人回执，且不再进入后续已解析反馈人集合", async () => {
    const extAccount = "wecom:wx-ext";
    const outboxEarly = new Map<
      string,
      ReturnType<typeof openNotificationStore>
    >();
    const grantsEarly = new Map<
      string,
      ReturnType<typeof openRecipientGrantStore>
    >();
    const fx = setup({
      bugs: [],
      mappings: [
        { account: extAccount, wecomUserId: "wx-ext", status: "approved" },
      ],
      externalPrincipals: () =>
        externalFeedbackPrincipals(grantsEarly.get("main")!.list("primary")),
      authorizeRecipient: (input) =>
        createRecipientAuthorization({
          store: grantsEarly.get("main")!,
          cancelPending: outboxEarly.get("main")!.cancelPendingForRecipient,
        }).authorizeDelivery(input),
    });
    const store = openBugLifecycleStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    const outbox = openNotificationStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    const grants = openRecipientGrantStore({
      dataDir: fx.dataDir,
      clock: () => 0,
    });
    outboxEarly.set("main", outbox);
    grantsEarly.set("main", grants);
    const scopeKey = "primary:product:42";
    try {
      grants.confirmWecomOnly("primary", "admin", [
        {
          wecomUserId: "wx-ext",
          displayName: "外部张三",
          feedbackAliases: ["张外部"],
          bugNotifyAuthorized: true,
          bugMinimalDisclosureApproved: true,
          allowedProducts: [42],
        },
      ]);
      // 先建立历史基线
      await fx.scan();
      fx.advance(60_000);

      // 模拟此前已对 Bug #126 进入 pending 出箱与逐人回执，另有不可变终态记录
      const { row } = outbox.enqueue({
        dedupeKey: "fixture-bug-126-wecom-only",
        instanceId: "primary",
        recipientAccount: extAccount,
        wecomUserId: "wx-ext",
        scenario: "bug_accepted",
        objectType: "bug",
        objectId: 126,
        eventVersion: "accepted",
        maxAttempts: 3,
        nextAttemptAt: 0,
        payload: {
          mode: "send",
          quietHoursPolicy: "immediate",
          message: { type: "markdown", content: "Bug #126" },
        },
      });
      for (const [bugId, state, outboxId] of [
        [126, "pending", row.id],
        [124, "accepted", null],
        [125, "unknown", null],
      ] as const) {
        store.saveReporterNotification({
          scopeKey,
          bugId,
          recipientAccount: extAccount,
          eventType: "accepted",
          state,
          outboxId,
          releaseId: null,
        });
      }

      // 管理员直接撤销纯企微反馈者授权，即使未触发运行期回调，仅按出箱取消与撤权落库
      grants.revoke("primary", "admin", extAccount);
      outbox.cancelPendingForRecipient(
        "primary",
        extAccount,
        "mapping_revoked",
      );
      fx.setMappings([
        { account: extAccount, wecomUserId: "wx-ext", status: "revoked" },
      ]);

      // 验证被撤权主体立即离开外部反馈主体列表且无法进入后续 resolved 集合
      const principalsAfter = externalFeedbackPrincipals(
        grants.list("primary"),
      );
      expect(principalsAfter).toEqual([]);
      expect(
        resolveBugFeedbackReporters(
          "外部张三, 张外部",
          [],
          false,
          principalsAfter,
        ).resolved,
      ).toEqual([]);

      // 新旧 Bug 出现时重新扫描：既能通过出箱对账同步取消 Bug #126 逐人回执，也不向被撤权主体外发新通知
      fx.state.bugs.push(
        bug(126, "active", "外部张三"),
        bug(127, "active", "张外部"),
      );
      const result = await fx.scan();
      expect(result.acceptedNotified).toBe(0);
      expect(fx.send).not.toHaveBeenCalled();
      expect(outbox.findOutbox(row.id)).toMatchObject({
        state: "cancelled",
        reasonCode: "mapping_revoked",
      });
      expect(
        store
          .listReporterNotifications(scopeKey)
          .map(({ bugId, state }): [number, string] => [bugId, state])
          .sort(([a], [b]) => a - b),
      ).toEqual([
        [124, "accepted"],
        [125, "unknown"],
        [126, "cancelled"],
      ]);
    } finally {
      grants.close();
      outbox.close();
      store.close();
    }
  });

  it("首次完整基线只建立跟踪，不发历史通知", async () => {
    const fx = setup({
      bugs: [
        bug(9, "active", "爱丽丝"),
        bug(10, "resolved", "爱丽丝", {
          status: "resolved",
          resolution: "fixed",
          resolvedBuild: { id: "3001", title: "构建" },
        }),
      ],
      releases: [release(501, "normal", [3001])],
    });
    const first = await fx.scan();
    expect(first).toMatchObject({
      instanceId: "primary",
      mode: "send",
      completeness: "complete",
      baselineEstablished: true,
      acceptedNotified: 0,
      releasedNotified: 0,
      gaps: [],
    });
    expect(fx.send).not.toHaveBeenCalled();
    expect(fx.audit).toEqual([]);
    expect(trackRows(fx.dataDir)).toEqual([
      { bugId: 9, accepted: 1, released: 1 },
      { bugId: 10, accepted: 1, released: 1 },
    ]);
    const second = await fx.scan();
    expect(second).toMatchObject({
      completeness: "complete",
      baselineEstablished: false,
      acceptedNotified: 0,
      releasedNotified: 0,
    });
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("基线后新增 Bug 发受理通知，跨重启不再重复", async () => {
    const fx = setup({ bugs: [bug(9, "active", "爱丽丝")] });
    await fx.scan();
    fx.state.bugs.push(bug(11, "active", "爱丽丝"));
    const second = await fx.scan();
    expect(second.acceptedNotified).toBe(1);
    expect(second.undeliverable).toBe(0);
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[0]).toBe("wx-alice");
    expect(fx.send.mock.calls[0]?.[1]).toEqual({
      type: "markdown",
      content: expect.stringContaining("> 问题：#11 示例标题"),
    });
    expect(fx.summary().accepted).toBe(1);
    fx.restart();
    const third = await fx.scan();
    expect(third.acceptedNotified).toBe(0);
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(trackRows(fx.dataDir).map(({ bugId }) => bugId)).toContain(11);
  });

  it("历史 Bug 跨重启、补录、离开列表和补入旧编号均静默", async () => {
    const fx = setup({ bugs: [bug(20, "active", null)] });
    await fx.scan();
    fx.restart();
    fx.state.bugs = [
      bug(20, "resolved", "alice", {
        resolution: "fixed",
        resolvedBuild: { id: "3001" },
      }),
      bug(19, "active", "alice"),
      bug(90, "active", "alice", undefined, {
        openedDate: "2026-12-02 09:00:00",
      }),
    ];
    fx.state.releases = [release(601, "normal", [3001])];
    expect(await fx.scan()).toMatchObject({
      acceptedNotified: 0,
      releasedNotified: 0,
    });
    fx.state.bugs = [];
    fx.restart();
    expect(await fx.scan()).toMatchObject({
      completeness: "complete",
      acceptedNotified: 0,
    });
    expect(fx.send).not.toHaveBeenCalled();
    const db = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"), {
      readOnly: true,
    });
    try {
      expect(
        db
          .prepare(
            "SELECT max_historical_bug_id AS max FROM bug_launch_boundaries",
          )
          .get(),
      ).toEqual({ max: 20 });
      expect(
        db
          .prepare(
            "SELECT bug_id AS id FROM bug_lifecycle_tracks WHERE pre_launch_excluded = 1 ORDER BY id",
          )
          .all(),
      ).toEqual([{ id: 19 }, { id: 20 }, { id: 90 }]);
      expect(
        db.prepare("SELECT * FROM bug_reporter_notifications").all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it.each([
    ["编号", "扫描"],
    ["时间", "扫描"],
    ["编号", "派发复核"],
    ["时间", "派发复核"],
    ["账本时间", "派发复核"],
  ] as const)(
    "已有跟踪进入合并后的%s边界时由%s拦截",
    async (boundary, entry) => {
      const fx = setup({ bugs: [bug(100, "active", null)] });
      await fx.scan();
      fx.state.bugs.push(bug(125, "active", null));
      await fx.scan();
      const tracks = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"));
      try {
        expect(
          tracks
            .prepare(
              "SELECT pre_launch_excluded FROM bug_lifecycle_tracks WHERE bug_id = 125",
            )
            .get(),
        ).toEqual({ pre_launch_excluded: 0 });
        tracks
          .prepare(
            boundary === "编号"
              ? "UPDATE bug_launch_boundaries SET max_historical_bug_id = 140"
              : "UPDATE bug_launch_boundaries SET baseline_completed_at = baseline_completed_at + 1000",
          )
          .run();
        const outbox = openNotificationStore({
          dataDir: fx.dataDir,
          clock: () => 0,
        });
        try {
          const { row } = outbox.enqueue({
            dedupeKey: "historic-bug-125",
            instanceId: "primary",
            recipientAccount: "alice",
            wecomUserId: "wx-alice",
            scenario: "bug_accepted",
            objectType: "bug",
            objectId: 125,
            eventVersion: "accepted",
            maxAttempts: 3,
            nextAttemptAt: 0,
            payload: {
              mode: "send",
              quietHoursPolicy: "immediate",
              message: { type: "markdown", content: "Bug #125" },
            },
          });
          fx.state.bugs[1] = bug(125, "active", "alice", undefined, {
            openedDate: boundary === "账本时间" ? null : "2026-12-03 10:00:01",
          });
          if (entry === "扫描") {
            expect((await fx.scan()).acceptedNotified).toBe(0);
            expect(
              tracks
                .prepare(
                  "SELECT pre_launch_excluded, accepted_notified, released_notified, feedback_by FROM bug_lifecycle_tracks WHERE bug_id = 125",
                )
                .get(),
            ).toEqual({
              pre_launch_excluded: 1,
              accepted_notified: 1,
              released_notified: 1,
              feedback_by: null,
            });
          } else {
            expect(await fx.flushPending()).toMatchObject([
              { state: "cancelled", reasonCode: "bug_pre_launch" },
            ]);
          }
          expect(outbox.findOutbox(row.id)).toMatchObject({
            state: "cancelled",
            reasonCode: "bug_pre_launch",
          });
          expect(fx.send).not.toHaveBeenCalled();
        } finally {
          outbox.close();
        }
      } finally {
        tracks.close();
      }
    },
  );

  it.each([
    ["未修复", { status: "resolved", resolution: "wontfix" }, []],
    [
      "构建缺失",
      { status: "resolved", resolution: "fixed", resolvedBuild: null },
      [],
    ],
    [
      "发布缺构建",
      {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      },
      [release(701, "normal", [3002])],
    ],
    [
      "发布已终止",
      {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      },
      [release(701, "terminate", [3001])],
    ],
    [
      "发布仍待发布",
      {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      },
      [release(701, "wait", [3001])],
    ],
  ])("%s 时只更新跟踪，不发发布通知", async (_label, detail, releases) => {
    const fx = setup({ bugs: [bug(21, "active", "爱丽丝")] });
    await fx.scan();
    fx.state.bugs = [bug(21, "resolved", "爱丽丝", detail)];
    fx.state.releases = releases;
    const scan = await fx.scan();
    expect(scan.completeness).toBe("complete");
    expect(scan.releasedNotified).toBe(0);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("候选四道门全部成立也只向上线后新增 Bug 发受理", async () => {
    const fx = setup();
    await fx.scan();
    fx.state.bugs.push(
      bug(22, "resolved", "alice", {
        resolution: "fixed",
        resolvedBuild: { id: "3001" },
      }),
    );
    fx.state.releases = [release(702, "normal", [3001], { name: "版本乙" })];
    expect(await fx.scan()).toMatchObject({
      acceptedNotified: 1,
      releasedNotified: 0,
    });
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
      content: expect.stringContaining("您反馈的问题已确认为 BUG，已受理。"),
    });
    expect(
      fx.fetch.mock.calls.some(([url]) => String(url).includes("/releases")),
    ).toBe(false);
  });

  it("反馈人失败企微可见性时不回落群消息，只记录不可投递", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝")],
      users: [{ account: "carol", realname: "卡罗尔" }],
      mappings: [
        { account: "carol", wecomUserId: "wx-carol", status: "approved" },
      ],
      send: async (wecomUserId) =>
        wecomUserId === "wx-carol"
          ? { status: "failed", reasonCode: "not_visible", retryable: false }
          : { status: "accepted", retryable: false },
    });
    await fx.scan();
    fx.state.bugs.push(bug(30, "active", "卡罗尔"));
    const scan = await fx.scan();
    expect(scan.acceptedNotified).toBe(1);
    expect(scan.undeliverable).toBe(1);
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[0]).toBe("wx-carol");
  });

  it("反馈人没有已审批映射时不消费受理，也不重复审计", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝")],
      users: [{ account: "dave", realname: "戴夫" }],
      mappings: [],
    });
    await fx.scan();
    fx.state.bugs.push(bug(31, "active", "戴夫"));
    const scan = await fx.scan();
    expect(scan.acceptedNotified).toBe(0);
    expect(scan.undeliverable).toBe(1);
    expect(fx.send).not.toHaveBeenCalled();
    const auditCount = fx.audit.length;
    await fx.scan();
    expect(fx.audit).toHaveLength(auditCount);
  });

  it("新 Bug 补录反馈人后只补发一次受理，历史基线零重放", async () => {
    const fx = setup({ bugs: [bug(9, "active", null)] });
    await fx.scan();
    fx.state.bugs.push(bug(30, "active", null));
    expect(await fx.scan()).toMatchObject({ acceptedNotified: 0 });
    expect(trackRows(fx.dataDir)).toMatchObject([
      { bugId: 9, accepted: 1 },
      { bugId: 30, accepted: 0 },
    ]);
    fx.state.bugs = [bug(9, "active", "alice"), bug(30, "active", "alice")];
    expect(await fx.scan()).toMatchObject({ acceptedNotified: 1 });
    await fx.scan();
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
      content: expect.stringContaining("> 问题：#30 示例标题"),
    });
  });

  it("映射批准后补发一次受理，D1 发布仍关闭", async () => {
    const fixed = (id: number) =>
      bug(
        id,
        "resolved",
        "alice",
        { resolution: "fixed", resolvedBuild: { id: "3001" } },
        { listBuild: "构建" },
      );
    const fx = setup({
      bugs: [fixed(9)],
      releases: [release(703, "normal", [3001])],
      mappings: [
        { account: "alice", wecomUserId: "wx-alice", status: "pending" },
      ],
    });
    await fx.scan();
    fx.state.bugs.push(fixed(30));
    await fx.scan();
    await fx.scan();
    expect(trackRows(fx.dataDir)).toMatchObject([
      { bugId: 9, accepted: 1, released: 1 },
      { bugId: 30, accepted: 0, released: 0 },
    ]);
    expect(fx.send).not.toHaveBeenCalled();
    fx.setMappings(defaultMappings);
    fx.restart();
    expect(await fx.scan()).toMatchObject({
      acceptedNotified: 1,
      releasedNotified: 0,
    });
    await fx.scan();
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
      content: expect.stringContaining("> 问题：#30 示例标题"),
    });
  });

  it("详情读取失败时整轮保持 partial，修复后才发送", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝")],
    });
    await fx.scan();
    fx.state.bugs.push(bug(40, "active", null));
    await fx.scan();
    fx.state.bugs = [bug(9, "active", "爱丽丝")];
    fx.state.details = [
      bug(40, "resolved", "爱丽丝", {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      }),
    ];
    fx.state.releases = [release(703, "normal", [3001])];
    fx.state.faults.bugDetail = 403;
    const paused = await fx.scan();
    expect(paused.completeness).toBe("partial");
    expect(paused.gaps.length).toBeGreaterThan(0);
    expect(paused.releasedNotified).toBe(0);
    expect(fx.send).not.toHaveBeenCalled();
    delete fx.state.faults.bugDetail;
    const resumed = await fx.scan();
    expect(resumed.completeness).toBe("complete");
    expect(resumed.acceptedNotified).toBe(1);
    expect(resumed.releasedNotified).toBe(0);
    expect(fx.send).toHaveBeenCalledTimes(1);
  });

  it("P1-1 持久化连续失败次数，成功清零，三次失败后停止读取", async () => {
    const fx = setup();
    await fx.scan();
    fx.state.bugs = [bug(1, "active", "alice")];
    await fx.scan();
    fx.state.bugs = [];
    fx.state.details = [bug(1, "resolved", "alice")];
    fx.state.detailFaultIds = new Set([1]);
    const read = () => {
      const db = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            "SELECT detail_fail_count AS failures, terminal_closed AS closed, terminal_reason AS reason FROM bug_lifecycle_tracks WHERE bug_id = 1",
          )
          .get();
      } finally {
        db.close();
      }
    };
    for (let failures = 1; failures <= 2; failures++) {
      expect(await fx.scan()).toMatchObject({
        completeness: "partial",
        gaps: [{ source: "bug:1" }],
      });
      expect(read()).toEqual({ failures, closed: 0, reason: null });
      fx.restart();
    }
    fx.state.detailFaultIds.clear();
    expect(await fx.scan()).toMatchObject({ completeness: "complete" });
    expect(read()).toEqual({ failures: 0, closed: 0, reason: null });
    fx.state.detailFaultIds.add(1);
    for (let round = 0; round < 3; round++)
      expect(await fx.scan()).toMatchObject({ completeness: "partial" });
    expect(read()).toEqual({
      failures: 3,
      closed: 1,
      reason: "bug_detail_unreadable",
    });
    fx.fetch.mockClear();
    expect(await fx.scan()).toMatchObject({ completeness: "complete" });
    expect(
      fx.fetch.mock.calls.some(([url]) => String(url).endsWith("/bugs/1")),
    ).toBe(false);
  });

  it("P2-1 320 条历史轨道单事务建基线，状态与发布变化均不重新读取或推送", async () => {
    const entries = Array.from({ length: 320 }, (_, i) =>
      bug(
        i + 1,
        "resolved",
        "alice",
        {
          resolution: "fixed",
          resolvedBuild: { id: String(3001 + i) },
        },
        { listBuild: `构建-${i}` },
      ),
    );
    const fx = setup({ bugs: entries });
    const writes = vi.spyOn(DatabaseSync.prototype, "exec");
    const detailReads = () =>
      fx.fetch.mock.calls.filter(([url]) => /\/bugs\/\d+$/u.test(String(url)))
        .length;
    const transactions = () =>
      writes.mock.calls.filter(([sql]) => sql === "BEGIN IMMEDIATE").length;
    try {
      expect(await fx.scan()).toMatchObject({
        baselineEstablished: true,
        completeness: "complete",
      });
      expect(detailReads()).toBe(0);
      expect(transactions()).toBe(1);
      fx.restart();
      fx.fetch.mockClear();
      writes.mockClear();
      fx.advance(1000);
      await fx.scan();
      expect(detailReads()).toBe(0);
      expect(transactions()).toBe(0);
      const first = entries[0];
      if (!first) throw new Error("missing scale fixture row");
      fx.state.bugs[0] = {
        ...first,
        listBuild: "替换构建",
        detail: { resolution: "fixed", resolvedBuild: { id: "9999" } },
      };
      await fx.scan();
      expect(detailReads()).toBe(0);
      expect(transactions()).toBe(0);
      fx.state.releases = [release(501, "normal", [9999])];
      expect(await fx.scan()).toMatchObject({ releasedNotified: 0 });
      expect(detailReads()).toBe(0);
      expect(transactions()).toBe(0);
      expect(fx.send).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
    }
  });

  it("列表截断时不建立基线、不发送，恢复完整后才建立", async () => {
    const fx = setup({ bugs: [bug(9, "active", "爱丽丝")], bugTotal: 2 });
    const paused = await fx.scan();
    expect(paused.completeness).toBe("partial");
    expect(paused.baselineEstablished).toBe(false);
    expect(fx.send).not.toHaveBeenCalled();
    delete fx.state.bugTotal;
    const baseline = await fx.scan();
    expect(baseline.completeness).toBe("complete");
    expect(baseline.baselineEstablished).toBe(true);
  });

  it("产品被静默换成其他产品时按不完整处理", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝", undefined, { product: 43 })],
      productSwap: true,
    });
    const scan = await fx.scan();
    expect(scan.completeness).toBe("partial");
    expect(scan.baselineEstablished).toBe(false);
    expect(scan.gaps).toEqual([
      {
        source: "bugs:42",
        reasonCode: "product_mismatch",
        reason: "Bug 列表包含其他产品的记录，按不完整处理。",
      },
    ]);
    expect(fx.send).not.toHaveBeenCalled();
  });
});

describe("隐私与模式边界", () => {
  it("M1-B requires a live complete ZenTao directory alongside the external registry", async () => {
    const principal = {
      principalKey: "wecom:wx-external",
      displayName: "外部反馈者",
      aliases: ["外部代号"],
    };
    const mappings = [
      {
        account: principal.principalKey,
        wecomUserId: "wx-external",
        status: "approved" as const,
      },
    ];
    const unmanaged = setup({
      mappings,
      externalPrincipals: () => [principal],
    });
    await unmanaged.scan();
    unmanaged.state.bugs.push(bug(1, "active", "外部代号"));
    expect(await unmanaged.scan()).toMatchObject({ acceptedNotified: 0 });
    expect(unmanaged.send).not.toHaveBeenCalled();
    unmanaged.close();

    const managed = setup({
      mappings,
      externalPrincipals: () => [principal],
      authorizeRecipient: () => ({ valid: true, wecomUserId: "wx-external" }),
    });
    await managed.scan();
    managed.state.bugs.push(bug(1, "active", "外部代号"));
    managed.state.faults.users = 503;
    expect(await managed.scan()).toMatchObject({
      completeness: "partial",
      acceptedNotified: 0,
    });
    expect(managed.send).not.toHaveBeenCalled();
    delete managed.state.faults.users;
    expect(await managed.scan()).toMatchObject({
      completeness: "complete",
      acceptedNotified: 1,
    });
    expect(managed.send).toHaveBeenCalledTimes(1);
  });

  it("零员工会话按授权独立处理多人反馈、补批和撤销", async () => {
    let authorization:
      ReturnType<typeof createRecipientAuthorization> | undefined;
    const directory = defaultUsers.map((entry) => ({
      ...entry,
      deleted: false,
    }));
    const candidates = defaultUsers.map(({ account, realname }) => ({
      account,
      realname,
      userId: "wx-" + account,
    }));
    const fx = setup({
      productNames: { "42": "离线内部产品" },
      authorizeRecipient(input) {
        if (!authorization) throw new Error("missing authorization fixture");
        return authorization.authorizeDelivery(input);
      },
    });
    const grants = openRecipientGrantStore({
      dataDir: fx.dataDir,
      clock: () => 100,
    });
    try {
      authorization = createRecipientAuthorization({
        store: grants,
        cancelPending: vi.fn(),
      });
      const approve = (account: string, allowedProducts: number[]) =>
        authorization?.confirmRecipientGrants(
          "primary",
          "admin",
          [
            {
              account,
              wecomUserId: "wx-" + account,
              allowedProducts,
              taskNotifyAuthorized: false,
              managerNotifyAuthorized: false,
              bugNotifyAuthorized: true,
              bugMinimalDisclosureApproved: true,
            },
          ],
          directory,
          candidates,
        );
      approve("alice", [42]);
      approve("bob", [43]);
      await fx.scan();
      fx.state.bugs.push(
        bug(12, "active", "爱丽丝 / bob、alice；待确认", undefined, {
          title: "离线内部标题",
        }),
      );
      expect(await fx.scan()).toMatchObject({
        acceptedNotified: 1,
        undeliverable: 2,
      });
      expect(fx.send.mock.calls.map(([id]) => id)).toEqual(["wx-alice"]);
      expect(JSON.stringify(fx.send.mock.calls)).toContain(
        "> 问题：#12 离线内部标题",
      );
      expect(JSON.stringify(fx.send.mock.calls)).toContain(
        "【Bug 已受理】离线内部产品",
      );
      expect(JSON.stringify(fx.send.mock.calls)).not.toMatch(/待确认|爱丽丝/u);
      approve("bob", [42]);
      fx.restart();
      expect(await fx.scan()).toMatchObject({ acceptedNotified: 1 });
      expect(fx.send.mock.calls.map(([id]) => id)).toEqual([
        "wx-alice",
        "wx-bob",
      ]);
      await authorization.revokeRecipientGrant("primary", "admin", "bob");
      fx.state.bugs.push(bug(13, "active", "alice;bob"));
      expect(await fx.scan()).toMatchObject({
        acceptedNotified: 1,
        undeliverable: 2,
      });
      expect(fx.send.mock.calls.map(([id]) => id)).toEqual([
        "wx-alice",
        "wx-bob",
        "wx-alice",
      ]);
      const db = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"), {
        readOnly: true,
      });
      try {
        expect(
          db
            .prepare(
              "SELECT bug_id AS id, recipient_account AS account FROM bug_reporter_notifications ORDER BY id, account",
            )
            .all(),
        ).toEqual([
          { id: 12, account: "alice" },
          { id: 12, account: "bob" },
          { id: 13, account: "alice" },
        ]);
      } finally {
        db.close();
      }
    } finally {
      grants.close();
    }
  });

  it("uses only the latest Bug description for managed acceptance delivery", async () => {
    const fx = setup({
      moduleNames: { "42:7": "已移除模块" },
      authorizeRecipient: () => {
        fx.state.omitBugDescription = true;
        return { valid: true, wecomUserId: "wx-alice" };
      },
    });
    await fx.scan();
    fx.state.bugs.push(
      bug(
        53,
        "active",
        null,
        {
          title: "已移除详情标题",
          module: 7,
          feedbackBy: "alice",
        },
        { title: "已移除列表标题", module: 7, feedbackBy: undefined },
      ),
    );
    await expect(fx.scan()).resolves.toMatchObject({ acceptedNotified: 1 });
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(
      fx.fetch.mock.calls.filter(([url]) => String(url).endsWith("/bugs/53")),
    ).toHaveLength(2);
    const message = fx.send.mock.calls[0]?.[1];
    expect(message).toMatchObject({
      type: "markdown",
      content: expect.stringContaining("#53"),
    });
    expect(JSON.stringify(message)).not.toContain("已移除");
  });

  it("安全标题和配置名称只进入已清洗文案，患者资料与环境凭据降级", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝")],
      productNames: { "42": "离线报表" },
      moduleNames: { "42:7": "列表配置", "42:8": "详情配置" },
    });
    await fx.scan();
    fx.state.bugs.push({
      id: 50,
      product: 42,
      status: "active",
      title: "患者姓名：张三，诊断结果：示例",
      feedbackBy: "爱丽丝",
    });
    fx.state.bugs.push(
      bug(52, "active", "爱丽丝", undefined, {
        title: "【爱丽丝】导出显示 fixture-app-secret",
      }),
      bug(53, "active", "爱丽丝", undefined, {
        title: "【报表中心】列表导出失败",
        module: 7,
      }),
      bug(
        54,
        "active",
        null,
        { title: "【爱丽丝】详情加载失败", module: 8, feedbackBy: "alice" },
        { title: "列表标题", module: 7, feedbackBy: undefined },
      ),
    );
    // 明确省略列表反馈人，促使扫描从详情读取标题和模块。
    const scan = await fx.scan();
    expect(scan.acceptedNotified).toBe(4);
    const calls = fx.send.mock.calls;
    expect(calls.map(([, message]) => message)).toEqual([
      expect.objectContaining({
        type: "markdown",
        content: expect.stringContaining(
          "> 问题：#50（标题含敏感信息，请到工作台查看）",
        ),
      }),
      expect.objectContaining({
        type: "markdown",
        content: expect.stringContaining(
          "> 问题：#52（标题含敏感信息，请到工作台查看）",
        ),
      }),
      expect.objectContaining({
        type: "markdown",
        content: expect.stringContaining(
          "**【Bug 已受理】离线报表**\n> 问题：#53 【报表中心】列表导出失败\n> 模块：列表配置",
        ),
      }),
      expect.objectContaining({
        type: "markdown",
        content: expect.stringContaining(
          "> 问题：#54 详情加载失败\n> 模块：详情配置",
        ),
      }),
    ]);
    expect(JSON.stringify(calls)).not.toContain("患者");
    expect(JSON.stringify(calls)).not.toContain("张三");
    assertNoSensitiveData(calls, ["张三", "爱丽丝", "fixture-app-secret"]);
    assertNoSensitiveData(fx.audit, ["张三", "爱丽丝", "fixture-app-secret"]);
    const db = new DatabaseSync(join(fx.dataDir, "bug-lifecycle.db"), {
      readOnly: true,
    });
    try {
      const columns = db
        .prepare("PRAGMA table_info(bug_lifecycle_tracks)")
        .all();
      expect(columns.map(({ name }) => name)).not.toContain("title");
      expect(columns.map(({ name }) => name)).not.toContain("module");
      const rows = db.prepare("SELECT * FROM bug_lifecycle_tracks").all();
      expect(JSON.stringify(rows)).not.toMatch(
        /列表导出失败|详情加载失败|爱丽丝|fixture-app-secret/u,
      );
    } finally {
      db.close();
    }
  });

  it("历史标题提示不触发通知", async () => {
    const fx = setup({ bugs: [bug(9, "active", "爱丽丝")] });
    await fx.scan();
    fx.state.bugs.push({
      id: 51,
      product: 42,
      status: "active",
      title: "【反馈人：张三】导出失败",
      feedbackBy: null,
    });
    const scan = await fx.scan();
    expect(scan.acceptedNotified).toBe(0);
    expect(fx.send).not.toHaveBeenCalled();
  });

  it("dry-run 只模拟投递，不调用企微通道", async () => {
    const fx = setup({ bugs: [bug(9, "active", "爱丽丝")], mode: "dry-run" });
    await fx.scan();
    fx.state.bugs.push(bug(60, "active", "爱丽丝"));
    const scan = await fx.scan();
    expect(scan.acceptedNotified).toBe(1);
    expect(fx.send).not.toHaveBeenCalled();
    expect(fx.summary().simulated).toBe(1);
  });

  it("关闭模式不读取禅道也不建立基线", async () => {
    const fx = setup({ mode: "off" });
    const scan = await fx.scan();
    expect(scan).toMatchObject({
      mode: "off",
      completeness: "complete",
      baselineEstablished: false,
      acceptedNotified: 0,
    });
    expect(fx.fetch).not.toHaveBeenCalled();
  });
});
