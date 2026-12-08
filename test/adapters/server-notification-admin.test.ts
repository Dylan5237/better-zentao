import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { notificationAdminActions } from "../../src/services/notification-admin.ts";
import {
  browser,
  externalOrigin,
  login,
  useServerFixture,
} from "../helpers/server-fixture.ts";
import { fakeDeadlineApi, taskNow } from "../helpers/task-deadline-fixture.ts";

const fixture = useServerFixture();
const prefix = "/api/admin/notifications/";
const enabled = serverConfigSchema.shape.notify.parse({
  adminAccounts: ["alice"],
});
const adminGet = (client: ReturnType<typeof browser>) => ({
  Origin: externalOrigin,
  "Content-Type": "application/json",
  "X-Bzt-Csrf": client.csrf(),
});

function taskDirectory() {
  const initial = fixture.upstream().fetcher;
  const tasks = fakeDeadlineApi();
  vi.stubGlobal("fetch", ((url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === "/api.php/v1/departments")
      return Promise.resolve(Response.json([]));
    if (
      pathname === "/api.php/v2/executions" ||
      /^\/api\.php\/v1\/(?:tasks|executions)\//u.test(pathname)
    )
      return tasks.handler(url, init);
    return initial(url, init);
  }) satisfies typeof fetch);
  return tasks;
}

it("每条管理员路由要求会话、同源 JSON、CSRF 和当前实例管理员", async () => {
  const server = await fixture.start({
    notify: enabled,
    adminAccounts: ["bob"],
  });
  const other = browser(server);
  expect(
    (await other.send(prefix + "state", undefined, adminGet(other))).status,
  ).toBe(401);
  expect((await login(other, "instanceA", "bob")).body).not.toHaveProperty(
    "notificationAdmin",
  );
  for (const path of notificationAdminActions) {
    const response = await other.send(
      prefix + path,
      ["state", "catalog", "bugs"].includes(path) ? undefined : {},
      adminGet(other),
    );
    expect(response.status, path).toBe(403);
  }
  const admin = browser(server);
  expect((await login(admin)).body).toHaveProperty("notificationAdmin", true);
  for (const headers of [
    { ...adminGet(admin), Origin: "https://unknown.invalid" },
    { ...adminGet(admin), "Sec-Fetch-Site": "cross-site" },
    { ...adminGet(admin), "Content-Type": "text/plain" },
    { ...adminGet(admin), "X-Bzt-Csrf": "invalid" },
  ])
    expect(
      (await admin.send(prefix + "state", undefined, headers)).status,
    ).toBe(403);
  expect(
    (await admin.send(prefix + "state", undefined, adminGet(admin))).status,
  ).toBe(200);
  for (const asset of ["/notification-admin.js", "/notification-admin.css"]) {
    const response = await admin.send(asset);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect(response.headers.get("content-security-policy")).not.toContain(
      "unsafe-inline",
    );
    expect(JSON.stringify(response.body)).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML/u,
    );
  }
});

it("五维范围实时合并，跨范围时点冲突拒绝启用，修正后可保存并跨重启", async () => {
  fixture.advance(taskNow - Date.UTC(2026, 10, 26, 1));
  taskDirectory();
  const server = await fixture.start({ notify: enabled });
  const client = browser(server);
  await login(client);
  const rules = [
    { type: "product", productId: 29 },
    { type: "product_module", productId: 29, moduleId: 4 },
    { type: "project_or_execution", projectId: 107, executionId: 7 },
    { type: "employees", accounts: ["alice"] },
    { type: "team_or_department", teamKeys: ["fixture-team"], deptIds: [2] },
  ].map((scope, index) => ({
    id: "rule-" + index,
    instanceId: "instanceA",
    managerAccount: index < 3 ? "alice" : "bob",
    enabled: true,
    scope,
  }));
  expect(
    (await client.send(prefix + "manager-scopes", { rules })).body,
  ).toMatchObject({ saved: true });
  expect(
    (
      await client.send(prefix + "manager-scopes/preview", {
        product: 29,
        module: 4,
        project: 107,
        execution: 7,
        assignedTo: "alice",
        teamKeys: ["fixture-team"],
        deptIds: [2],
      })
    ).body,
  ).toMatchObject({
    managers: [
      {
        managerAccount: "alice",
        matchedRuleIds: ["rule-0", "rule-1", "rule-2"],
      },
      { managerAccount: "bob", matchedRuleIds: ["rule-3", "rule-4"] },
    ],
    unmatched: false,
  });
  const overrides = [29, 30].map((productId, index) => ({
    id: "product-" + productId,
    instanceId: "instanceA",
    scope: { type: "product", productId },
    policy: { digestRunAt: index === 0 ? "09:00" : "10:00" },
  }));
  expect(
    (
      await client.send(prefix + "policy", {
        policy: { enabled: true, scopedOverrides: overrides },
      })
    ).body,
  ).toMatchObject({ saved: false, conflicts: [{ field: "digestRunAt" }] });
  const fixed = overrides.map((row) => ({
    ...row,
    policy: { digestRunAt: "09:00" },
  }));
  expect(
    (
      await client.send(prefix + "policy/preview", {
        policy: { enabled: true, scopedOverrides: fixed },
      })
    ).body,
  ).toMatchObject({
    blocked: false,
    digest: expect.arrayContaining([
      expect.objectContaining({
        account: "alice",
        segments: { due_today: [31, 32], overdue: [], due_soon: [] },
        previewMessage: {
          type: "markdown",
          content: expect.stringContaining("今日到期 · #31"),
        },
      }),
    ]),
  });
  expect(
    (
      await client.send(prefix + "policy", {
        policy: { enabled: true, scopedOverrides: fixed },
      })
    ).body,
  ).toMatchObject({ saved: true });
  expect(
    (await client.send(prefix + "manager-scopes", { revokeRuleId: "rule-4" }))
      .status,
  ).toBe(200);
  await fixture.close(server);
  const reopened = browser(await fixture.start({ notify: enabled }));
  await login(reopened);
  expect(
    (await reopened.send(prefix + "state", undefined, adminGet(reopened))).body,
  ).toMatchObject({
    policy: { enabled: true },
    managerScopes: expect.arrayContaining([
      {
        id: "rule-4",
        enabled: false,
        instanceId: "instanceA",
        managerAccount: "bob",
        scope: {
          type: "team_or_department",
          teamKeys: ["fixture-team"],
          deptIds: [2],
        },
        revokedAt: expect.any(String),
        updatedAt: expect.any(String),
        updatedBy: "alice",
      },
    ]),
  });
});

it("空 OS 凭据不认证且健康存活，关闭真实通知仍能用独立账本模拟", async () => {
  const tasks = taskDirectory();
  await writeFile(
    join(fixture.root(), "collector-auth.json"),
    '{"instances":{}}',
    { mode: 0o600 },
  );
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RD: ["alice"] },
      products: { "29": { name: "离线产品", state: "runtime" } },
    }),
  );
  const server = await fixture.start(
    {
      notify: serverConfigSchema.shape.notify.parse({
        ...enabled,
        collectorAuth: {
          instances: { instanceA: { products: [29], projects: [107] } },
        },
      }),
    },
    undefined,
    undefined,
    { CREDENTIALS_DIRECTORY: fixture.root() },
  );
  const client = browser(server);
  expect((await client.send("/healthz")).status).toBe(200);
  expect(fixture.upstream().requests).toEqual([]);
  await login(client);
  const baseline = await client.send(
    prefix + "state",
    undefined,
    adminGet(client),
  );
  expect(baseline.body).toMatchObject({
    collector: { state: "unconfigured" },
    outbox: { simulated: 0 },
    bugLaunches: [],
  });
  const simulation = await client.send(prefix + "simulate", {});
  expect(simulation.status, JSON.stringify(simulation.body)).toBe(200);
  expect(simulation.body).toMatchObject({
    mode: "dry-run",
    reader: "admin_read_only",
    bugs: { baselineEstablished: true },
  });
  expect(
    (await client.send(prefix + "state", undefined, adminGet(client))).body,
  ).toMatchObject({ bugLaunches: [], outbox: { simulated: 0, accepted: 0 } });
  expect(tasks.puts).toEqual([]);
});

it("收件确认与未知核对按状态入审计，并隔离员工的出箱汇总", async () => {
  taskDirectory();
  const server = await fixture.start({
    notify: serverConfigSchema.shape.notify.parse({
      ...enabled,
      enabled: true,
    }),
  });
  const store = openNotificationStore({
    dataDir: join(fixture.root(), "data"),
    clock: () => taskNow,
  });
  const add = (
    account: string,
    state: "accepted" | "unknown",
    objectId: number,
  ) => {
    const { row } = store.enqueue({
      dedupeKey: "review-" + objectId,
      instanceId: "instanceA",
      scenario: "bug_accepted",
      objectType: "bug",
      objectId,
      recipientAccount: account,
      wecomUserId: "wecom-" + account,
      eventVersion: "offline",
      maxAttempts: 3,
      nextAttemptAt: taskNow,
      payload: {
        mode: "send",
        quietHoursPolicy: "immediate",
        message: { type: "markdown", content: "不得出现在流水里的模板正文" },
      },
    });
    store.claimDue(taskNow, 1, { id: row.id });
    store.settleClaim(row.id, taskNow, state);
    return row.id;
  };
  let accepted: number;
  let unknown: number;
  try {
    accepted = add("alice", "accepted", 501);
    unknown = add("bob", "unknown", 502);
  } finally {
    store.close();
  }
  const admin = browser(server);
  await login(admin);
  expect(
    (await admin.send(prefix + "outbox", { limit: 1, state: "accepted" })).body,
  ).toMatchObject({
    total: 1,
    counts: { acceptedUnconfirmed: 1, acceptedConfirmed: 0 },
    items: [{ id: accepted, canConfirmReceipt: true, receiptConfirmed: false }],
  });
  expect(
    (
      await admin.send(prefix + "outbox/confirm-receipt", {
        outboxId: unknown,
        note: "本人核对",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await admin.send(prefix + "outbox/confirm-receipt", {
        outboxId: accepted,
        note: "2026-12-07 电话核对\r\n已收",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await admin.send(prefix + "outbox/acknowledge-unknown", {
        outboxId: unknown,
        note: "2026/12/07\n保持人工跟进",
      })
    ).status,
  ).toBe(200);
  const review = (await admin.send(prefix + "outbox", {})).body;
  expect(review).toMatchObject({
    counts: { acceptedUnconfirmed: 0, acceptedConfirmed: 1, unknown: 1 },
    items: [
      {
        id: unknown,
        state: "unknown",
        unknownAcked: true,
        canAckUnknown: false,
        canRemediate: false,
      },
      {
        id: accepted,
        receiptConfirmed: true,
        receiptConfirmedBy: "alice",
        canConfirmReceipt: false,
      },
    ],
  });
  expect(JSON.stringify(review)).not.toContain("不得出现在流水里的模板正文");
  expect(
    (await admin.send(prefix + "state", undefined, adminGet(admin))).body,
  ).toMatchObject({
    audit: expect.arrayContaining([
      expect.objectContaining({
        action: "receipt_confirm",
        targetKey: String(accepted),
      }),
      expect.objectContaining({
        action: "unknown_ack",
        targetKey: String(unknown),
      }),
    ]),
  });
  const employee = browser(server);
  await login(employee, "instanceA", "bob");
  const preview = (await employee.send("/api/notifications/preview")).body;
  expect(preview).not.toHaveProperty("collector");
  expect(preview).not.toHaveProperty("recentOutbox");
  expect(preview).toMatchObject({
    effectivePolicy: {
      digestRunAt: "09:00",
      grantStatus: "missing",
      conflicted: false,
    },
    personalSummary: {
      ownDeadlineChanges: [],
      personalOutboxCounts: { accepted: 0, unknown: 1 },
    },
    bugLifecycle: { items: [] },
  });
  expect(preview).not.toHaveProperty("bugLifecycle.productsPreview");
});
