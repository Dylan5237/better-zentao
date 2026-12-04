import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WecomApplicationChannel } from "../../src/api/wecom-application.ts";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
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
          title: detail.title ?? entry.title,
          module: detail.module ?? entry.module,
          resolution: detail.resolution ?? "",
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
      client,
      hub,
      dataDir,
      config,
      clock: () => now,
      env: { BZT_WECOM_APP_SECRET: "fixture-app-secret" },
      productNames: input.productNames,
      moduleNames: input.moduleNames,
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
      { bugId: 9, accepted: 1, released: 0 },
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

  it("Bug 离开列表后仍读详情并在正式发布时通知", async () => {
    const fx = setup({ bugs: [bug(20, "active", "爱丽丝")] });
    await fx.scan();
    fx.state.bugs = [];
    fx.state.details = [
      bug(20, "resolved", "爱丽丝", {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      }),
    ];
    fx.state.releases = [release(601, "normal", [3001], { name: "版本甲" })];
    const scan = await fx.scan();
    expect(scan.completeness).toBe("complete");
    expect(scan.releasedNotified).toBe(1);
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toEqual({
      type: "markdown",
      content: expect.stringContaining(
        '> 版本：<font color="info">版本甲</font>',
      ),
    });
  });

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

  it("四道门全部成立后发发布通知", async () => {
    const fx = setup({ bugs: [bug(22, "active", "爱丽丝")] });
    await fx.scan();
    fx.state.bugs = [
      bug(22, "resolved", "爱丽丝", {
        status: "resolved",
        resolution: "fixed",
        resolvedBuild: { id: "3001", title: "构建" },
      }),
    ];
    fx.state.releases = [release(702, "normal", [3001], { name: "版本乙" })];
    const scan = await fx.scan();
    expect(scan.releasedNotified).toBe(1);
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toEqual({
      type: "markdown",
      content: expect.stringContaining(
        '> 版本：<font color="info">版本乙</font>',
      ),
    });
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

  it("映射批准后补发一次正式发布验收，省略过期受理和历史已发布事件", async () => {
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
      acceptedNotified: 0,
      releasedNotified: 1,
    });
    await fx.scan();
    expect(fx.send).toHaveBeenCalledTimes(1);
    expect(fx.send.mock.calls[0]?.[1]).toMatchObject({
      content: expect.stringMatching(
        /> 问题：#30 [^\n]+\n[\s\S]*请协助验收；如仍有问题请按原渠道反馈。<\/font>$/u,
      ),
    });
  });

  it.each([
    ["患者姓名：SYNTHETIC_RELEASE_MARKER", "版本名称请到工作台查看"],
    ["😀".repeat(520), "😀"],
  ] as const)(
    "不安全或超长版本名称清洗后仍只发送一次",
    async (name, expectedVersion) => {
      const fx = setup({ bugs: [bug(9, "active", "alice")] });
      await fx.scan();
      fx.state.bugs = [
        bug(9, "resolved", "alice", {
          resolution: "fixed",
          resolvedBuild: { id: "3001" },
        }),
      ];
      fx.state.releases = [release(703, "normal", [3001], { name })];
      expect(await fx.scan()).toMatchObject({
        completeness: "complete",
        releasedNotified: 1,
        undeliverable: 0,
      });
      expect(trackRows(fx.dataDir)).toMatchObject([{ bugId: 9, released: 1 }]);
      fx.restart();
      fx.advance(60_000);
      expect(await fx.scan()).toMatchObject({
        completeness: "complete",
        undeliverable: 0,
      });
      expect(fx.audit.map((line) => JSON.parse(line))).toEqual([
        {
          event: "notification",
          scenario: "bug_released",
          instanceId: "primary",
          objectType: "bug",
          objectId: 9,
          state: "accepted",
        },
      ]);
      expect(fx.send).toHaveBeenCalledTimes(1);
      const message = fx.send.mock.calls[0]?.[1];
      expect(message).toMatchObject({
        type: "markdown",
        content: expect.stringContaining(
          '> 版本：<font color="info">' + expectedVersion,
        ),
      });
      expect(JSON.stringify(message)).not.toContain(name);
      expect(fx.audit.join("\n")).not.toContain(name);
    },
  );

  it("详情读取失败时整轮保持 partial，修复后才发送", async () => {
    const fx = setup({
      bugs: [bug(9, "active", "爱丽丝"), bug(40, "active", "爱丽丝")],
    });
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
    expect(resumed.releasedNotified).toBe(1);
    expect(fx.send).toHaveBeenCalledTimes(1);
  });

  it("P1-1 持久化连续失败次数，成功清零，三次失败后停止读取", async () => {
    const fx = setup({ bugs: [bug(1, "active", "alice")] });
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

  it("P2-1 320 条轨道单事务建基线，稳定轮次零重写，发布与列表变化触发复核", async () => {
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
      expect(detailReads()).toBe(320);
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
      expect(detailReads()).toBe(1);
      expect(transactions()).toBe(1);
      fx.fetch.mockClear();
      writes.mockClear();
      fx.state.releases = [release(501, "normal", [9999])];
      expect(await fx.scan()).toMatchObject({ releasedNotified: 1 });
      expect(detailReads()).toBe(321);
      expect(transactions()).toBe(1);
      expect(fx.send).toHaveBeenCalledTimes(1);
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
