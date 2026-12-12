import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { teamConfigSchema } from "../../src/core/config.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { instanceHashOf } from "../../src/core/store/location.ts";
import { createServerWorkbench } from "../../src/services/workbench.ts";
import { mockReadClient } from "../contract/read-fixture.ts";
import {
  assignment,
  assignmentPath,
  browser,
  confirmation,
  detail,
  filesBelow,
  login,
  operation,
  report,
  reportPath,
  storyPath,
  tokenPath,
  useServerFixture,
  viewerPath,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture();
const hour = 60 * 60 * 1000;
type Browser = ReturnType<typeof browser>;
type Reply = Awaited<ReturnType<Browser["send"]>>;

function expectReport(response: Reply, title: string) {
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    completeness: "complete",
    data: {
      items: expect.arrayContaining([
        expect.objectContaining({ id: 101, title }),
      ]),
    },
  });
}

function expectPermissionDenied(response: Reply) {
  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({ code: "PERMISSION_DENIED" });
}

async function prepare(client: Browser) {
  const response = await client.call(assignment);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ opId: expect.any(String) });
  return (response.body as { opId: string }).opId;
}

it("SRV-ISO-01 两实例同账号、同编号需求在 HTTP 和 SQLite 两侧都隔离", async () => {
  const server = await fixture.start();
  const a = browser(server);
  const b = browser(server);
  const [sessionA, sessionB] = await Promise.all([
    login(a, "instanceA"),
    login(b, "instanceB"),
  ]);
  expect(sessionA.body).toMatchObject({
    instanceId: "instanceA",
    account: "alice",
  });
  expect(sessionB.body).toMatchObject({
    instanceId: "instanceB",
    account: "alice",
  });
  const { instanceA, instanceB } = fixture.upstream().instances;

  const [reportA, reportB, detailA, detailB] = await Promise.all([
    a.call(report),
    b.call(report),
    a.call(detail),
    b.call(detail),
  ]);
  expectReport(reportA, instanceA.initialTitle);
  expectReport(reportB, instanceB.initialTitle);
  expect(detailA.status).toBe(200);
  expect(detailB.status).toBe(200);
  expect(JSON.stringify(detailA.body)).toContain(instanceA.initialTitle);
  expect(JSON.stringify(detailB.body)).toContain(instanceB.initialTitle);
  expect(JSON.stringify([reportA.body, detailA.body])).not.toContain(
    instanceB.initialTitle,
  );
  expect(JSON.stringify([reportB.body, detailB.body])).not.toContain(
    instanceA.initialTitle,
  );

  const paths = (await filesBelow(fixture.root())).filter(
    (path) => basename(path) === "state.db",
  );
  expect(paths).toHaveLength(2);
  const owners = paths.map((path) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const owner = db
        .prepare("SELECT instance_hash, account FROM store_meta")
        .get();
      const cache = db
        .prepare("SELECT key, instance_hash, account, value FROM cache_kv")
        .all() as {
        key: string;
        instance_hash: string;
        account: string;
        value: string;
      }[];
      expect(owner).toMatchObject({ account: "alice" });
      expect(
        cache.every(
          ({ instance_hash, account, key }) =>
            instance_hash === owner?.instance_hash &&
            account === "alice" &&
            key === "portal-link-route-v1",
        ),
      ).toBe(true);
      const cached = JSON.stringify(cache);
      expect(cached).not.toContain(instanceA.initialTitle);
      expect(cached).not.toContain(instanceB.initialTitle);
      return owner;
    } finally {
      db.close();
    }
  });
  expect(owners).toEqual(
    expect.arrayContaining(
      [instanceA, instanceB].map(({ baseUrl }) => ({
        instance_hash: instanceHashOf(baseUrl),
        account: "alice",
      })),
    ),
  );
});

it("SRV-ISO-03 角色撤销优先于读取未过期报表缓存", async () => {
  const client = browser(await fixture.start());
  await login(client);
  const upstream = fixture.upstream();
  expectReport(
    await client.call(report),
    upstream.instances.instanceA.initialTitle,
  );
  const before = upstream.requests.length;
  // 同一账号和同一缓存键，管理员撤销该工具所选职责。
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RM: ["bob"], RD: ["alice", "bob"] },
    }),
  );
  expectPermissionDenied(await client.call({ ...report, readMode: "cached" }));
  expectPermissionDenied(await client.call(report));
  expect(upstream.requests).toHaveLength(before);
});

it("SRV-ISO-03 同账号第二会话提交写入后，迟到报表不恢复旧缓存", async () => {
  const server = await fixture.start({ readOnly: false });
  const reader = browser(server);
  const writer = browser(server);
  await Promise.all([login(reader), login(writer)]);
  const upstream = fixture.upstream();
  const { initialTitle, story } = upstream.instances.instanceA;
  expectReport(await reader.call(report), initialTitle);
  const opId = await prepare(writer);
  fixture.advance(3001);
  const slow = upstream.pauseNextDetail();
  const pending = reader.call({ ...report, readMode: "sync" });
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("慢报表提前结束，未进入假禅道暂停点。");
      }),
    ]);
    const result = await writer.call(confirmation(opId));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ opId, status: "confirmed" });
    expect(upstream.writes()).toEqual([
      expect.objectContaining({ account: "alice", path: assignmentPath }),
    ]);
    expect(story.assignedTo).toBe("bob");
    // 模拟写入完成后禅道的下一版对象。暂停中的响应仍持有旧副本。
    story.title = "fixture-story-after-write";
  } finally {
    slow.release();
    await pending;
  }
  const cached = await reader.call({ ...report, readMode: "cached" });
  expect(JSON.stringify(cached.body)).not.toContain(initialTitle);
  expectReport(await writer.call(report), story.title);
});

it("SRV-ISO-03 集中端报表与详情均向上游实时验证，不返回未校验旧报表", async () => {
  const client = browser(
    await fixture.start({ cache: { reportTtlSeconds: 2 } }),
  );
  await login(client);
  const upstream = fixture.upstream();
  const { initialTitle, story } = upstream.instances.instanceA;
  expectReport(await client.call(report), initialTitle);
  const initialDetail = await client.call(detail);
  expect(initialDetail.status).toBe(200);
  expect(JSON.stringify(initialDetail.body)).toContain(initialTitle);

  story.title = "fixture-upstream-changed-title";
  story.spec = `<h3>本次实现范围</h3><p>${story.title}</p>`;
  fixture.advance(1000);
  const cached = await client.call({ ...report, readMode: "cached" });
  expect(JSON.stringify(cached.body)).not.toContain(initialTitle);
  const reportReads = upstream.requests.filter(
    ({ path }) => path === reportPath,
  ).length;
  expectReport(await client.call(report), story.title);
  expect(
    upstream.requests.filter(({ path }) => path === reportPath).length,
  ).toBeGreaterThan(reportReads);
  const detailReads = upstream.requests.filter(
    ({ path }) => path === storyPath,
  ).length;
  const latest = await client.call(detail);
  expect(latest.status).toBe(200);
  expect(JSON.stringify(latest.body)).toContain(story.title);
  expect(
    upstream.requests.filter(({ path }) => path === storyPath),
  ).toHaveLength(detailReads + 1);
});

it("SRV-ISO-03 缓存已预热时上游 403 也淘汰旧报表，并阻止直接详情回退", async () => {
  const client = browser(await fixture.start());
  await login(client);
  const upstream = fixture.upstream();
  const { initialTitle } = upstream.instances.instanceA;
  expectReport(await client.call(report), initialTitle);
  expect((await client.call(detail)).status).toBe(200);
  upstream.fail("instanceA", "alice", reportPath, 403);
  upstream.fail("instanceA", "alice", storyPath, 403);
  const denied = await client.call({ ...report, readMode: "sync" });
  if (denied.status === 200) {
    // 聚合读取允许带权限缺口的部分结果。
    expect(denied.body).toMatchObject({
      completeness: "partial",
      gaps: expect.arrayContaining([expect.anything()]),
    });
  } else {
    expectPermissionDenied(denied);
  }
  expect(JSON.stringify(denied.body)).not.toContain(initialTitle);
  expect(
    JSON.stringify((await client.call({ ...report, readMode: "cached" })).body),
  ).not.toContain(initialTitle);
  const deniedDetail = await client.call(detail);
  expectPermissionDenied(deniedDetail);
  expect(JSON.stringify(deniedDetail.body)).not.toContain(initialTitle);
  expect((await client.send("/api/session")).status).toBe(200);
});

it.each(["cached", "default"])(
  "SRV-ISO-03 上游 ACL 撤销后直查 query_stories（%s）不返回旧报表",
  async (readMode) => {
    const client = browser(await fixture.start());
    await login(client);
    const upstream = fixture.upstream();
    const { initialTitle } = upstream.instances.instanceA;
    expectReport(await client.call(report), initialTitle);

    upstream.fail("instanceA", "alice", reportPath, 403);
    const result = await client.call({ ...report, readMode });

    expect.soft(JSON.stringify(result.body)).not.toContain(initialTitle);
    if (readMode === "default") expectPermissionDenied(result);
  },
);

it.each(["cached", "default"])(
  "SRV-ISO-03 上游单对象 401 后直查 query_stories（%s）不返回旧报表",
  async (readMode) => {
    const client = browser(await fixture.start());
    await login(client);
    const upstream = fixture.upstream();
    const { initialTitle } = upstream.instances.instanceA;
    expectReport(await client.call(report), initialTitle);

    upstream.fail("instanceA", "alice", reportPath, 401);
    const result = await client.call({ ...report, readMode });

    expect.soft(JSON.stringify(result.body)).not.toContain(initialTitle);
    if (readMode === "default") {
      expectPermissionDenied(result);
      expect((await client.send("/api/session")).status).toBe(200);
    }
  },
);

it("SRV-ISO-03 query_stories 在途时上游撤销 ACL，迟到报表不返回也不留给缓存读取", async () => {
  const server = await fixture.start();
  const client = browser(server);
  const observer = browser(server);
  await login(client);
  await login(observer);
  const upstream = fixture.upstream();
  const [clientToken, observerToken] = upstream.tokens();
  expect(observerToken).toBeTypeOf("string");
  expect(observerToken).not.toBe(clientToken);
  const { initialTitle } = upstream.instances.instanceA;
  const slow = upstream.pauseNextDetail();
  const pending = client.call(report);
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("在途报表提前结束，未进入假禅道暂停点。");
      }),
    ]);
    upstream.fail("instanceA", "alice", reportPath, 403);
    const before = upstream.requests.length;
    // 用本人第二个会话观察拒绝，避免在暂停请求持有的 Token 队列中等待。
    const observed = await observer.call({
      ...report,
      input: { product: "29", limit: 1 },
    });
    expect(JSON.stringify(observed.body)).not.toContain(initialTitle);
    expect(upstream.requests.slice(before)).toContainEqual(
      expect.objectContaining({
        account: "alice",
        path: reportPath,
        token: observerToken,
      }),
    );
  } finally {
    slow.release();
    await pending;
  }

  const lateReport = await pending;
  const cached = await client.call({ ...report, readMode: "cached" });
  expect.soft(JSON.stringify(lateReport.body)).not.toContain(initialTitle);
  expect(JSON.stringify(cached.body)).not.toContain(initialTitle);
});

it("SRV-ISO-03 详情返回 404 时聚合报表不回退列表行输出受影响需求", async () => {
  const client = browser(await fixture.start());
  await login(client);
  const upstream = fixture.upstream();
  const { initialTitle } = upstream.instances.instanceA;
  expectReport(await client.call(report), initialTitle);

  upstream.fail("instanceA", "alice", storyPath, 404);
  const blocked = await client.call(report);
  expect(blocked.status).toBe(400);
  expect(blocked.body).toMatchObject({ ok: false, code: "NOT_FOUND" });
  expect(JSON.stringify(blocked.body)).not.toContain(initialTitle);
});

it("SRV-OP-01 未执行预览绑定会话，已派发回执只对原主体跨重启可读", async () => {
  const server = await fixture.start({ readOnly: false });
  const owner = browser(server);
  const other = browser(server);
  const otherInstance = browser(server);
  const secondSession = browser(server);
  await Promise.all([
    login(owner),
    login(other, "instanceA", "bob"),
    login(otherInstance, "instanceB"),
    login(secondSession),
  ]);
  const opId = await prepare(owner);
  fixture.advance(3001);
  for (const client of [other, otherInstance]) {
    expectPermissionDenied(await client.call(operation(opId)));
    expectPermissionDenied(await client.call(confirmation(opId)));
  }
  expectPermissionDenied(await secondSession.call(confirmation(opId)));
  const upstream = fixture.upstream();
  expect(upstream.writes()).toEqual([]);

  const result = await owner.call(confirmation(opId));
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ opId, status: "confirmed" });
  expect(upstream.writes()).toHaveLength(1);
  for (const client of [other, otherInstance]) {
    expectPermissionDenied(await client.call(operation(opId)));
    expectPermissionDenied(await client.call(confirmation(opId)));
  }

  await fixture.close(server);
  const restarted = await fixture.start({ readOnly: false });
  const originalOwner = browser(restarted);
  await login(originalOwner);
  const receipt = await originalOwner.call(operation(opId));
  expect(receipt.status).toBe(200);
  expect(receipt.body).toMatchObject({ data: { opId, status: "confirmed" } });
  expect(upstream.writes()).toHaveLength(1);
});

it("Gate A 禅道外部编辑能发生，确认时重新核对预览目标", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const opId = await prepare(client);
  const upstream = fixture.upstream();
  upstream.instances.instanceA.story.spec = "<p>假禅道原生页面提交的新正文</p>";
  fixture.advance(3001);

  const stale = await client.call(confirmation(opId));
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "PLAN_STALE" });
  expect(upstream.writes()).toEqual([]);
});

it("SRV-LIFE-01 8 小时空闲期限不被后台更新探测延长", async () => {
  const client = browser(await fixture.start());
  await login(client);
  fixture.advance(8 * hour - 1);
  const update = await client.send("/api/updates", { role: "RM" });
  expect(update.status).toBe(200);
  fixture.advance(1);
  const session = await client.send("/api/session");
  expect(session.status).toBe(401);
  expect(session.body).toMatchObject({ code: "AUTH_FAILED" });
});

it("SRV-LIFE-01 活跃会话到 24 小时绝对期限仍被撤销", async () => {
  const client = browser(await fixture.start());
  await login(client);
  for (const interval of [7 * hour, 7 * hour, 7 * hour, 3 * hour - 1]) {
    fixture.advance(interval);
    expect((await client.send("/api/session")).status).toBe(200);
  }
  fixture.advance(1);
  const expired = await client.send("/api/session");
  expect(expired.status).toBe(401);
  expect(expired.body).toMatchObject({ code: "AUTH_FAILED" });
});

it("SRV-LIFE-01 主动登出清 Cookie、丢弃在途旧结果，另一会话可继续", async () => {
  const server = await fixture.start();
  const alice = browser(server);
  const bob = browser(server);
  await Promise.all([login(alice), login(bob, "instanceA", "bob")]);
  const old = alice.cookie();
  const upstream = fixture.upstream();
  const slow = upstream.pauseNextDetail();
  const pending = alice.call(detail);
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("需求详情提前结束，未进入假禅道暂停点。");
      }),
    ]);
    const logout = await alice.send("/api/logout", {});
    expect(logout.status).toBe(200);
    const cleared = logout.headers.getSetCookie()[0];
    expect(cleared).toMatch(/^__Host-bzt_session=;/u);
    const expiry = cleared?.match(/;\s*Expires=([^;]+)/iu)?.[1];
    expect(
      /;\s*Max-Age=0(?:;|$)/iu.test(cleared ?? "") ||
        (expiry !== undefined && Date.parse(expiry) < Date.UTC(2026, 10, 26)),
    ).toBe(true);
    expect(alice.cookie()).toBeUndefined();
    expect(
      (await alice.send("/api/session", undefined, { Cookie: old })).status,
    ).toBe(401);
    const stillBob = await bob.send("/api/session");
    expect(stillBob.status).toBe(200);
    expect(stillBob.body).toMatchObject({ account: "bob" });
  } finally {
    slow.release();
    await pending;
  }
  const revoked = await pending;
  expect(revoked.status).toBe(401);
  expect(JSON.stringify(revoked.body)).not.toContain(
    upstream.instances.instanceA.initialTitle,
  );
});

it("SRV-LIFE-01 旧请求 401 不清除同一浏览器刚登录的新 Cookie", async () => {
  const server = await fixture.start();
  const client = browser(server);
  await login(client);
  const upstream = fixture.upstream();
  const slow = upstream.pauseNextDetail();
  const pending = client.call(detail);
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("旧请求提前结束，未进入假禅道暂停点。");
      }),
    ]);
    const relogin = await client.login();
    expect(relogin.status).toBe(200);
    expect(client.cookie()).toEqual(expect.any(String));
  } finally {
    slow.release();
  }
  const late = await pending;
  expect(late.status).toBe(401);
  expect(late.headers.getSetCookie()).toEqual([]);
  const session = await client.send("/api/session");
  expect(session.status).toBe(200);
});

it("SRV-ISO-03 / SRV-LIFE-02 单对象 401 经复核 Token 有效时拒绝该次读取，不撤销会话", async () => {
  const server = await fixture.start();
  const alice = browser(server);
  const bob = browser(server);
  await Promise.all([login(alice), login(bob, "instanceA", "bob")]);
  const upstream = fixture.upstream();
  const { initialTitle } = upstream.instances.instanceA;
  expectReport(await alice.call(report), initialTitle);
  upstream.fail("instanceA", "alice", reportPath, 401);
  const denied = await alice.call({ ...report, readMode: "sync" });
  expect(denied.status).not.toBe(401);
  if (denied.status === 200) {
    expect(denied.body).toMatchObject({ completeness: "partial" });
  } else {
    expectPermissionDenied(denied);
  }
  expect(JSON.stringify(denied.body)).not.toContain(initialTitle);
  expect((await alice.send("/api/session")).status).toBe(200);
  const stillBob = await bob.send("/api/session");
  expect(stillBob.status).toBe(200);
  expect(stillBob.body).toMatchObject({ account: "bob" });
  expect(
    upstream.requests.filter(({ path }) => path === tokenPath),
  ).toHaveLength(2);

  upstream.fail("instanceA", "alice", reportPath);
  expectReport(await alice.call(report), initialTitle);
  expect(
    upstream.requests.filter(({ path }) => path === tokenPath),
  ).toHaveLength(2);
});

it.each([
  [503, "ZENTAO_UNAVAILABLE"],
  [429, "ZENTAO_UNAVAILABLE"],
  ["network", "ZENTAO_UNAVAILABLE"],
  ["timeout", "ZENTAO_TIMEOUT"],
] as const)(
  "SRV-LIFE-02 /user 复核 %s 时拒绝当前读取但保留会话",
  async (fault, code) => {
    const client = browser(await fixture.start({}, "1000"));
    await login(client);
    const upstream = fixture.upstream();
    const { initialTitle, story } = upstream.instances.instanceA;
    expectReport(await client.call(report), initialTitle);
    expect((await client.call(detail)).status).toBe(200);

    upstream.fail("instanceA", "alice", storyPath, 401);
    // 先放行集中端的身份前置核验。对象返回 401 后的复核只发一次。
    upstream.fail("instanceA", "alice", viewerPath, fault, 1);
    const start = upstream.requests.length;
    const rejected = await client.call(detail);
    expect(
      upstream.requests
        .slice(start)
        .map(({ path }) => path)
        .filter((path) => path === viewerPath || path === storyPath),
    ).toEqual([viewerPath, storyPath, viewerPath]);
    expect(rejected.status).toBe(503);
    expect(rejected.body).toMatchObject({ code, retryable: true });
    expect(JSON.stringify(rejected.body)).not.toContain(initialTitle);
    expect((await client.send("/api/session")).status).toBe(200);

    upstream.fail("instanceA", "alice", storyPath);
    upstream.fail("instanceA", "alice", viewerPath);
    story.title = "fixture-story-after-probe-outage";
    expectReport(await client.call(report), story.title);
    expect(
      upstream.requests.filter(({ path }) => path === tokenPath),
    ).toHaveLength(1);
  },
);

it("SRV-LIFE-02 复核 /user 也 401 时撤销受影响会话，不自动重登", async () => {
  const server = await fixture.start();
  const alice = browser(server);
  const bob = browser(server);
  await Promise.all([login(alice), login(bob, "instanceA", "bob")]);
  const upstream = fixture.upstream();
  const { initialTitle, story } = upstream.instances.instanceA;
  expectReport(await alice.call(report), initialTitle);
  upstream.fail("instanceA", "alice", reportPath, 401);
  upstream.fail("instanceA", "alice", viewerPath, 401, 1);
  const start = upstream.requests.length;
  const expired = await alice.call({ ...report, readMode: "sync" });
  expect(
    upstream.requests
      .slice(start)
      .map(({ path }) => path)
      .filter((path) => path === viewerPath || path === reportPath),
  ).toEqual([viewerPath, reportPath, viewerPath]);
  expect(expired.status).toBe(401);
  expect(expired.body).toMatchObject({ code: "AUTH_FAILED" });
  expect(JSON.stringify(expired.body)).not.toContain(initialTitle);
  expect((await alice.send("/api/session")).status).toBe(401);
  expect((await alice.call(report)).status).toBe(401);
  const stillBob = await bob.send("/api/session");
  expect(stillBob.status).toBe(200);
  expect(stillBob.body).toMatchObject({ account: "bob" });
  expect(
    upstream.requests.filter(({ path }) => path === tokenPath),
  ).toHaveLength(2);

  upstream.fail("instanceA", "alice", reportPath);
  upstream.fail("instanceA", "alice", viewerPath);
  story.title = "fixture-story-after-reauth";
  await login(alice);
  expectReport(await alice.call(report), story.title);
  expect(
    upstream.requests.filter(({ path }) => path === tokenPath),
  ).toHaveLength(3);
});

it("SRV-LIFE-03 重启释放数据目录锁，旧 Cookie 一律失效", async () => {
  const first = await fixture.start();
  const clients = [browser(first), browser(first)];
  await Promise.all([
    login(clients[0]!),
    login(clients[1]!, "instanceA", "bob"),
  ]);
  const oldCookies = clients.map((client) => client.cookie());
  expect(oldCookies.every(Boolean)).toBe(true);
  await expect(fixture.start()).rejects.toThrow();
  await fixture.close(first);

  const fresh = browser(await fixture.start());
  for (const Cookie of oldCookies) {
    const session = await fresh.send("/api/session", undefined, { Cookie });
    expect(session.status).toBe(401);
    expect(session.body).toMatchObject({ code: "AUTH_FAILED" });
  }
  const session = await login(fresh);
  expect(session.body).toMatchObject({
    account: "alice",
    instanceId: "instanceA",
  });
});

it("Gate C P1-1 退出发生在确认预检期间时中止派发，不向禅道发送写入", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const opId = await prepare(client);
  fixture.advance(3001);
  const upstream = fixture.upstream();
  const slow = upstream.pauseNextDetail();
  const pending = client.call(confirmation(opId));
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("确认预检未命中暂停点。");
      }),
    ]);
    const loggedOut = await client.send("/api/logout", {});
    expect(loggedOut.status).toBe(200);
  } finally {
    slow.release();
  }
  const result = await pending;
  expect(result.status).toBe(401);
  expect(upstream.writes()).toEqual([]);
});

it("Gate C P1-3 详情返回 403/404 时失效缓存，且缩短 TTL 后旧快照立即失效", async () => {
  const first = await fixture.start();
  const client = browser(first);
  await login(client);
  const upstream = fixture.upstream();
  const { initialTitle } = upstream.instances.instanceA;
  expectReport(await client.call(report), initialTitle);
  upstream.fail("instanceA", "alice", storyPath, 403);
  expectPermissionDenied(await client.call(detail));
  const cachedAfter403 = await client.call({ ...report, readMode: "cached" });
  expect(JSON.stringify(cachedAfter403.body)).not.toContain(initialTitle);

  upstream.fail("instanceA", "alice", storyPath);
  expectReport(await client.call(report), initialTitle);
  upstream.fail("instanceA", "alice", storyPath, 404);
  const notFound = await client.call(detail);
  expect(notFound.status).toBe(400);
  expect(notFound.body).toMatchObject({
    ok: false,
    code: "NOT_FOUND",
  });
  const cachedAfter404 = await client.call({ ...report, readMode: "cached" });
  expect(JSON.stringify(cachedAfter404.body)).not.toContain(initialTitle);

  upstream.fail("instanceA", "alice", storyPath);
  expectReport(await client.call(report), initialTitle);
  await fixture.close(first);

  fixture.advance(61_000);
  const tightened = browser(
    await fixture.start({
      cache: { reportTtlSeconds: 60 },
    }),
  );
  await login(tightened);
  upstream.fail("instanceA", "alice", reportPath, 403);
  const stale = await tightened.call({ ...report, readMode: "cached" });
  expect(JSON.stringify(stale.body)).not.toContain(initialTitle);
});

it("Gate C P1-4 配置版本变更作废旧预览，撤权后即使新角色共享同一工具也不可读原回执", async () => {
  const file = fixture.teamPath("instanceA");
  await writeFile(
    file,
    JSON.stringify({
      roles: {
        RM: ["alice", "bob"],
        DM: ["alice", "bob"],
        RD: ["alice", "bob"],
      },
    }),
  );
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const opId = await prepare(client);
  fixture.advance(3001);

  await writeFile(
    file,
    JSON.stringify({
      roles: {
        RM: ["alice", "bob"],
        DM: ["alice", "bob"],
        RD: ["alice", "bob"],
      },
      timeState: { dueSoonWorkdays: 4 },
    }),
  );
  expectPermissionDenied(await client.call(confirmation(opId)));
  expect(fixture.upstream().writes()).toEqual([]);

  const opId2 = await prepare(client);
  fixture.advance(3001);
  expect((await client.call(confirmation(opId2))).status).toBe(200);

  // 推进时钟 200 年后重登，原发起角色仍可读持久化回执（归属记录不早于回执过期）
  fixture.advance(200 * 365 * 24 * 60 * 60_000);
  await login(client);
  expect((await client.call(operation(opId2))).status).toBe(200);
  expectPermissionDenied(
    await client.call({
      role: "DM",
      tool: "get_operation",
      input: { opId: opId2 },
    }),
  );

  await writeFile(
    file,
    JSON.stringify({
      roles: { RM: ["bob"], DM: ["alice", "bob"], RD: ["alice", "bob"] },
    }),
  );
  expectPermissionDenied(await client.call(operation(opId2)));
  expectPermissionDenied(
    await client.call({
      role: "DM",
      tool: "get_operation",
      input: { opId: opId2 },
    }),
  );
  expectPermissionDenied(
    await client.call({
      role: "RD",
      tool: "get_operation",
      input: { opId: opId2 },
    }),
  );
});

it("O-11 createServerWorkbench 默认实时读取目录并绕过既有陈旧 cache_kv，且不回写缓存", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bzt-o11-server-wb-"));
  const baseUrl = "https://zentao.o11.fixture/";
  const clock = () => Date.UTC(2026, 10, 30, 17);
  const config = teamConfigSchema.parse({
    timezone: "Asia/Shanghai",
    teams: { be: { name: "后端", lead: "alice", members: ["alice"] } },
    roles: { RD: ["alice"] },
  });
  let productName = "旧缓存产品";
  const { client } = mockReadClient((url) => {
    const path = url.pathname.replace(/^\/zentao/u, "");
    if (path === "/api.php/v1/user") {
      return Response.json({
        profile: {
          id: 1,
          account: "alice",
          realname: "人员甲",
          dept: 0,
          role: "dev",
        },
      });
    }
    if (path === "/api.php/v2/users") {
      return Response.json({
        users: [
          {
            id: 1,
            account: "alice",
            realname: "人员甲",
            dept: 0,
            role: "dev",
            deleted: false,
          },
        ],
        total: 1,
      });
    }
    if (path === "/api.php/v1/products") {
      return Response.json({
        products: [
          { id: 42, name: productName, status: "normal", deleted: false },
        ],
      });
    }
    if (path === "/api.php/v1/products/42") {
      return Response.json({
        id: 42,
        moduleOptionMenu: [{ id: 0, name: "/" }],
      });
    }
    return new Response(null, { status: 404 });
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    clock,
    dbPath: join(dir, "state.db"),
  });
  try {
    const cachedWb = createServerWorkbench({
      client,
      viewer: undefined,
      config,
      stateDir: dir,
      clock,
      baseUrl,
      store,
      env: {},
      freshReads: false,
    });
    await expect(
      cachedWb.directory.resolveContext({ product: "42" }),
    ).resolves.toMatchObject({
      data: { product: { id: 42, name: "旧缓存产品" } },
    });

    productName = "上游最新产品";
    const serverWb = createServerWorkbench({
      client,
      viewer: undefined,
      config,
      stateDir: dir,
      clock,
      baseUrl,
      store,
      env: {},
    });
    await expect(
      serverWb.directory.resolveContext({ product: "42" }),
    ).resolves.toMatchObject({
      data: { product: { id: 42, name: "上游最新产品" } },
    });

    const db = new DatabaseSync(join(dir, "state.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT value FROM cache_kv").all();
      expect(JSON.stringify(rows)).toContain("旧缓存产品");
      expect(JSON.stringify(rows)).not.toContain("上游最新产品");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
