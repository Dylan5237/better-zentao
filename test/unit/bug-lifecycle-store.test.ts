import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { BztError } from "../../src/core/errors.ts";
import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function open() {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-bug-lifecycle-"));
  dirs.push(dataDir);
  return {
    dataDir,
    store: openBugLifecycleStore({ dataDir, clock: () => 1000 }),
  };
}

it("按实例产品作用域保存、覆盖并持久化 Bug 生命周期", () => {
  const { dataDir, store } = open();
  const scopeKey = "primary:product:42";
  store.upsert({
    scopeKey,
    bugId: 7001,
    openedAt: 1764723600000,
    productId: 42,
    feedbackBy: "张三",
    status: "active",
    resolution: null,
    resolvedBuildId: null,
    acceptedNotified: true,
    releasedNotified: false,
    releaseId: null,
    terminalClosed: false,
  });
  store.upsert({
    scopeKey,
    bugId: 7001,
    productId: 42,
    feedbackBy: "张三",
    openedAt: null,
    status: "resolved",
    resolution: "fixed",
    resolvedBuildId: 3001,
    acceptedNotified: true,
    releasedNotified: true,
    releaseId: 501,
    terminalClosed: false,
  });
  store.upsert({
    scopeKey,
    bugId: 7002,
    productId: 42,
    feedbackBy: null,
    status: "closed",
    resolution: "wontfix",
    resolvedBuildId: "trunk",
    acceptedNotified: true,
    releasedNotified: true,
    releaseId: null,
    terminalClosed: true,
  });
  expect(store.get(scopeKey, 7001)).toMatchObject({
    status: "resolved",
    resolution: "fixed",
    resolvedBuildId: 3001,
    releasedNotified: true,
    releaseId: 501,
  });
  expect(store.list(scopeKey).map(({ bugId }) => bugId)).toEqual([7001, 7002]);
  expect(store.list("primary:product:43")).toEqual([]);
  expect(store.hasBaseline(scopeKey)).toBe(false);
  store.markBaseline(scopeKey);
  expect(store.hasBaseline(scopeKey)).toBe(true);
  store.close();
  const reopened = openBugLifecycleStore({
    dataDir,
    clock: () => 2000,
  });
  expect(reopened.get(scopeKey, 7001)?.openedAt).toBe(1764723600000);
  expect(reopened.get(scopeKey, 7002)).toMatchObject({
    resolvedBuildId: "trunk",
    terminalClosed: true,
  });
  expect(reopened.hasBaseline(scopeKey)).toBe(true);
  reopened.close();
});

it("拒绝非法作用域与字段，关闭后读取给出明确错误", () => {
  const { store } = open();
  expect(() => store.list("bad\nscope")).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
  expect(() =>
    store.upsert({
      scopeKey: "primary:product:42",
      bugId: 0,
      productId: 42,
      feedbackBy: null,
      status: "active",
      resolution: null,
      resolvedBuildId: null,
      acceptedNotified: false,
      releasedNotified: false,
      releaseId: null,
      terminalClosed: false,
    }),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  store.close();
  expect(() => store.list("primary:product:42")).toThrow(BztError);
});

it("P1-1 旧跟踪库原地迁移，P2-1 批量中途失败时整批回滚", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-bug-legacy-"));
  dirs.push(dataDir);
  const db = new DatabaseSync(join(dataDir, "bug-lifecycle.db"));
  db.exec(`CREATE TABLE bug_lifecycle_tracks (
    scope_key TEXT NOT NULL, bug_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
    feedback_by TEXT, status TEXT NOT NULL, resolution TEXT, resolved_build_id TEXT,
    accepted_notified INTEGER NOT NULL, released_notified INTEGER NOT NULL, release_id INTEGER,
    terminal_closed INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope_key, bug_id)
  ) STRICT;
  INSERT INTO bug_lifecycle_tracks VALUES ('primary:product:42', 1, 42, NULL, 'active', NULL, NULL, 1, 0, NULL, 0, 1000);
  CREATE TRIGGER reject_second_insert BEFORE INSERT ON bug_lifecycle_tracks WHEN NEW.bug_id = 3
  BEGIN SELECT RAISE(ABORT, 'offline fixture'); END;`);
  db.close();
  const store = openBugLifecycleStore({ dataDir, clock: () => 2000 });
  const scopeKey = "primary:product:42";
  const pending = {
    scopeKey,
    productId: 42,
    feedbackBy: null,
    status: "active",
    resolution: null,
    resolvedBuildId: null,
    acceptedNotified: true,
    releasedNotified: false,
    releaseId: null,
    terminalClosed: false,
  };
  try {
    expect(store.get(scopeKey, 1)).toMatchObject({
      detailFailCount: 0,
      terminalReason: null,
      updatedAt: 1000,
    });
    expect(() =>
      store.upsertTracks([
        { ...pending, bugId: 2 },
        { ...pending, bugId: 3 },
      ]),
    ).toThrow(BztError);
    expect(store.list(scopeKey).map(({ bugId }) => bugId)).toEqual([1]);
  } finally {
    store.close();
  }
});
