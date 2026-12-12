import { openBugLifecycleStore } from "../../src/core/store/bug-lifecycle-store.ts";
import { openNotificationStore } from "../../src/core/store/notification-store.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { resolveBugFeedbackReporters } from "../../src/domain/bug-feedback.ts";
import { externalFeedbackPrincipals } from "../../src/services/recipient-authorization.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { notificationAdminActions } from "../../src/services/notification-admin.ts";
import {
  browser,
  externalOrigin,
  login,
  password,
  useServerFixture,
} from "../helpers/server-fixture.ts";
import {
  changeRequest,
  deadlineAction,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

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

function taskDirectory(departmentStatus = 200, userStatus = 200) {
  const initial = fixture.upstream().fetcher;
  const tasks = fakeDeadlineApi();
  const readDepartments = vi.fn(() =>
    Promise.resolve(Response.json([], { status: departmentStatus })),
  );
  vi.stubGlobal("fetch", ((url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === "/api.php/v1/departments") return readDepartments();
    if (pathname === "/api.php/v2/users" && userStatus !== 200)
      return Promise.resolve(Response.json({}, { status: userStatus }));
    if (
      pathname === "/api.php/v2/executions" ||
      pathname === "/api.php/v2/task/view" ||
      /^\/api\.php\/v1\/(?:tasks|executions)\//u.test(pathname)
    )
      return tasks.handler(url, init);
    return initial(url, init);
  }) satisfies typeof fetch);
  return { ...tasks, readDepartments };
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
  expect(
    (await admin.send(prefix + "recipients/wecom-only/confirm", {})).body,
  ).toMatchObject({
    code: "RULE_VIOLATION",
    details: { reasonCode: "managed_collector_required" },
  });
  expect(
    (
      await admin.send(prefix + "deadline-review/resolve", {
        requestId: "zentao-action:instanceA:999",
        resolution: "confirm_native",
      })
    ).body,
  ).toMatchObject({ code: "RULE_VIOLATION" });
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

it("管理员在统一人员档案中维护角色与别名，过期修订号拒绝覆盖", async () => {
  const server = await fixture.start({
    notify: enabled,
    adminAccounts: ["alice"],
    peopleAdminAccounts: ["alice"],
  });
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({ roles: { FB: ["alice"] }, aliases: {} }, null, 2) + "\n",
  );
  const admin = browser(server);
  await login(admin);
  const view = await admin.send(
    prefix + "people/roles",
    { account: "alice" },
    adminGet(admin),
  );
  expect(view.status).toBe(200);
  expect(view.body).toMatchObject({
    account: "alice",
    roles: ["FB"],
    aliases: [],
    revision: expect.any(String),
    choices: expect.any(Array),
  });
  const revision = z.object({ revision: z.string() }).parse(view.body).revision;
  const saved = await admin.send(
    prefix + "people/roles/save",
    {
      account: "alice",
      roles: ["RD"],
      aliases: ["小艾"],
      revision,
    },
    adminGet(admin),
  );
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({
    account: "alice",
    roles: ["RD"],
    aliases: ["小艾"],
  });
  const team = JSON.parse(
    await readFile(fixture.teamPath("instanceA"), "utf8"),
  );
  expect(team.roles.RD).toContain("alice");
  expect(team.roles.FB).toBeUndefined();
  expect(team.aliases.小艾).toBe("alice");
  const stale = await admin.send(
    prefix + "people/roles/save",
    {
      account: "alice",
      roles: ["QA"],
      aliases: [],
      revision,
    },
    adminGet(admin),
  );
  expect(stale.body).toMatchObject({ code: "PLAN_STALE" });
});

it("通知管理员不等于人员管理员，人员维护需要独立授权", async () => {
  const server = await fixture.start({
    notify: enabled,
    adminAccounts: ["alice"],
    peopleAdminAccounts: [],
  });
  const admin = browser(server);
  await login(admin);
  const state = await admin.send(prefix + "state", undefined, adminGet(admin));
  expect(state.body).toMatchObject({ canManagePeople: false });
  expect(
    (
      await admin.send(
        prefix + "people/roles",
        { account: "alice" },
        adminGet(admin),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await admin.send(
        prefix + "people/roles/save",
        { account: "alice", roles: [], aliases: [], revision: "x" },
        adminGet(admin),
      )
    ).status,
  ).toBe(403);
});

it("人员管理员移除职责后，目标账号下一次会话不再拥有该职责", async () => {
  const server = await fixture.start({
    notify: enabled,
    adminAccounts: ["alice"],
    peopleAdminAccounts: ["alice"],
  });
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify(
      { roles: { FB: ["alice"], RD: ["bob"] }, aliases: {} },
      null,
      2,
    ) + "\n",
  );
  const admin = browser(server);
  await login(admin);
  const bob = browser(server);
  await login(bob, "instanceA", "bob");
  const rolesOf = (body: unknown) =>
    z
      .object({ roles: z.array(z.object({ id: z.string() })) })
      .parse(body)
      .roles.map(({ id }) => id);
  const before = await bob.send("/api/session");
  expect(rolesOf(before.body)).toContain("RD");
  const view = await admin.send(
    prefix + "people/roles",
    { account: "bob" },
    adminGet(admin),
  );
  const revision = z.object({ revision: z.string() }).parse(view.body).revision;
  const saved = await admin.send(
    prefix + "people/roles/save",
    { account: "bob", roles: [], aliases: [], revision },
    adminGet(admin),
  );
  expect(saved.status).toBe(200);
  const after = await bob.send("/api/session");
  expect(rolesOf(after.body)).not.toContain("RD");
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
    completeness: "complete",
    gaps: [],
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

it.each([true, false])(
  "shows the department directory gap when previewing a real task (department rule: %s)",
  async (departmentRule) => {
    taskDirectory(500);
    const client = browser(await fixture.start({ notify: enabled }));
    await login(client);
    const rules = [
      {
        id: "manager-rule",
        instanceId: "instanceA",
        managerAccount: "bob",
        enabled: true,
        scope: departmentRule
          ? { type: "team_or_department", deptIds: [2] }
          : { type: "product", productId: 29 },
      },
    ];
    expect(
      (await client.send(prefix + "manager-scopes", { rules })).status,
    ).toBe(200);
    expect(
      (await client.send(prefix + "manager-scopes/preview", { taskId: 31 }))
        .body,
    ).toMatchObject({
      completeness: "partial",
      gaps: [expect.stringContaining("部门目录")],
      managers: departmentRule
        ? []
        : [{ managerAccount: "bob", matchedRuleIds: ["manager-rule"] }],
    });
  },
);

it.each(["dry-run", "send"] as const)(
  "checks %s mode before reading the directory and reads it once per admin operation",
  async (mode) => {
    const tasks = taskDirectory(200, mode === "dry-run" ? 500 : 200);
    const fetchTasks = globalThis.fetch;
    const send = vi.fn(() => Response.json({ errcode: 0, msgid: "offline" }));
    vi.stubGlobal("fetch", ((input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== "qyapi.weixin.qq.com")
        return fetchTasks(input, init);
      const endpoint = url.pathname;
      const payload =
        endpoint === "/cgi-bin/gettoken"
          ? { access_token: "offline-token", expires_in: 7200 }
          : endpoint === "/cgi-bin/agent/get"
            ? { agentid: 100, close: 0 }
            : { userid: "wx-bob", status: 1 };
      return Promise.resolve(
        endpoint === "/cgi-bin/message/send"
          ? send()
          : Response.json({ errcode: 0, ...payload }),
      );
    }) satisfies typeof fetch);
    const client = browser(
      await fixture.start(
        {
          readOnly: false,
          notify: serverConfigSchema.shape.notify.parse({
            ...enabled,
            enabled: true,
            taskDeadlineNotify: { mode },
            wecomApp: { corpId: "fixture-corp", agentId: 100 },
            identities: [
              {
                instanceId: "instanceA",
                zentaoAccount: "bob",
                wecomUserId: "wx-bob",
                status: "approved",
              },
            ],
          }),
          taskDeadlineAdjust: {
            enabled: true,
            allowedAccounts: ["alice"],
            authorizedManagers: [
              {
                instanceId: "instanceA",
                managerAccount: "bob",
                products: [29],
              },
            ],
          },
        },
        undefined,
        undefined,
        { BZT_WECOM_APP_SECRET: "offline-app-secret" },
      ),
    );
    await login(client);
    expect(
      (
        await client.send(prefix + "manager-scopes", {
          rules: [
            {
              id: "dept",
              instanceId: "instanceA",
              managerAccount: "bob",
              enabled: true,
              scope: { type: "team_or_department", deptIds: [2] },
            },
            {
              id: "product",
              instanceId: "instanceA",
              managerAccount: "bob",
              enabled: true,
              scope: { type: "product", productId: 29 },
            },
          ],
        })
      ).status,
    ).toBe(200);
    const task = tasks.tasks.get(31)!;
    const { expectedOldDeadline: oldDeadline, newDeadline } = changeRequest;
    task.deadline = newDeadline;
    task.actions.push(deadlineAction(501, oldDeadline, newDeadline));
    const nativeRequest = "zentao-action:instanceA:501";
    const ledger = openNotificationStore({
      dataDir: join(fixture.root(), "data"),
      clock: () => taskNow,
    });
    try {
      const base = {
        instanceId: "instanceA",
        taskId: 31,
        operatorAccount: "alice",
        managerAccount: "__unrouted__",
        oldDeadline,
        newDeadline,
        reason: "离线改期",
        changedAt: taskNow,
        writeState: "confirmed",
        notifyState: "skipped",
      } as const;
      ledger.recordDeadlineChange({
        ...base,
        requestId: changeRequest.requestId,
      });
      ledger.recordDeadlineChange({
        ...base,
        requestId: nativeRequest,
        source: "zentao_native",
        zentaoActionId: 501,
        actionLinkState: "needs_review",
      });
    } finally {
      ledger.close();
    }

    for (const [path, request] of [
      ["deadline-remediate", { requestId: changeRequest.requestId }],
      [
        "deadline-review/resolve",
        { requestId: nativeRequest, resolution: "confirm_native" },
      ],
    ] as const) {
      tasks.readDepartments.mockClear();
      const response = await client.send(prefix + path, request);
      if (mode === "dry-run") {
        expect(response.body).toMatchObject({ code: "RULE_VIOLATION" });
        expect(tasks.readDepartments).not.toHaveBeenCalled();
      } else {
        expect(response.status, path).toBe(200);
        expect(response.body).toMatchObject({
          writeState: "confirmed",
          notifyState: "accepted",
        });
        expect(tasks.readDepartments).toHaveBeenCalledTimes(1);
      }
    }
    expect(send).toHaveBeenCalledTimes(mode === "send" ? 2 : 0);
  },
);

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

it("returns 401 AUTH_FAILED when upstream rejects session during admin catalog", async () => {
  const upstream = fixture.upstream();
  const baseFetch = upstream.fetcher.getMockImplementation()!;
  upstream.fetcher.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api.php/v1/departments") {
      return Response.json([]);
    }
    if (url.pathname === "/api.php/v1/projects") {
      return Response.json({ projects: [], total: 0 });
    }
    if (url.pathname === "/api.php/v2/executions") {
      return Response.json({ executions: [], total: 0 });
    }
    return baseFetch(input, init);
  });

  const server = await fixture.start({
    notify: serverConfigSchema.shape.notify.parse({
      enabled: true,
      adminAccounts: ["alice"],
      timezone: "Asia/Shanghai",
      taskDeadlineNotify: { mode: "dry-run" },
    }),
  });
  const client = browser(server);
  await login(client, "instanceA", "alice");
  upstream.fail("instanceA", "alice", "/api.php/v1/products", 401);
  upstream.fail("instanceA", "alice", "/api.php/v1/user", 401);

  const catalog = await client.send(
    prefix + "catalog",
    undefined,
    adminGet(client),
  );
  expect(catalog.status).toBe(401);
  expect(catalog.body).toMatchObject({ ok: false, code: "AUTH_FAILED" });

  const after = await client.send(
    prefix + "catalog",
    undefined,
    adminGet(client),
  );
  expect(after.status).toBe(401);
});

it("reuses collector evidence for admin catalog and keeps serialized collector concurrency across policy preview and simulate", async () => {
  await writeFile(
    join(fixture.root(), "collector-auth.json"),
    JSON.stringify({
      instances: {
        instanceA: {
          account: "collector",
          password,
        },
      },
    }),
    { mode: 0o600 },
  );

  const collectorToken = "synthetic-collector-token-admin";
  const aliceExecutionQueries: string[] = [];
  let collectorTaskInFlight = 0;
  let collectorTaskMaxInFlight = 0;

  const upstream = fixture.upstream();
  const baseFetch = upstream.fetcher.getMockImplementation()!;
  upstream.fetcher.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const token = new Headers(init?.headers).get("Token");
    const isCollector = token === collectorToken;

    if (url.pathname === "/api.php/v1/tokens" && init?.method === "POST") {
      const credentials = JSON.parse(String(init.body)) as {
        account?: string;
        password?: string;
      };
      if (
        credentials.account === "collector" &&
        credentials.password === password
      ) {
        return Response.json({ token: collectorToken }, { status: 201 });
      }
    }
    if (isCollector && url.pathname === "/api.php/v1/user") {
      return Response.json({
        profile: {
          id: 9,
          account: "collector",
          realname: "Collector",
          role: "qa",
          dept: 1,
          deleted: false,
        },
      });
    }
    if (isCollector && url.pathname === "/api.php/v2/users") {
      return Response.json({
        users: upstream.instances.instanceA.people,
        total: 2,
      });
    }
    if (isCollector && url.pathname === "/api.php/v1/products") {
      return Response.json({
        products: [
          {
            id: 29,
            name: "fixture-product-instanceA",
            status: "normal",
            deleted: false,
          },
        ],
        total: 1,
      });
    }
    if (url.pathname === "/api.php/v1/departments") {
      return Response.json([]);
    }
    if (url.pathname === "/api.php/v1/projects") {
      return Response.json({
        projects: [{ id: 107, name: "P107", status: "doing" }],
        total: 1,
      });
    }
    if (url.pathname === "/api.php/v1/products/29") {
      return Response.json({
        id: 29,
        moduleOptionMenu: [{ id: 0, name: "/" }],
      });
    }
    if (url.pathname === "/api.php/v1/products/29/releases") {
      return Response.json({ releases: [], total: 0 });
    }
    if (url.pathname === "/api.php/v2/executions") {
      if (!isCollector) aliceExecutionQueries.push(url.pathname);
      return Response.json({
        executions: [
          {
            id: 201,
            project: 107,
            name: "E201",
            type: "sprint",
            status: "doing",
            begin: "2026-11-01",
            end: "2026-11-30",
          },
          {
            id: 202,
            project: 107,
            name: "E202",
            type: "sprint",
            status: "doing",
            begin: "2026-11-01",
            end: "2026-11-30",
          },
        ],
        total: 2,
      });
    }
    if (
      url.pathname === "/api.php/v1/executions/201/tasks" ||
      url.pathname === "/api.php/v1/executions/202/tasks"
    ) {
      if (!isCollector) {
        aliceExecutionQueries.push(url.pathname);
      } else {
        collectorTaskInFlight++;
        collectorTaskMaxInFlight = Math.max(
          collectorTaskMaxInFlight,
          collectorTaskInFlight,
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        collectorTaskInFlight--;
      }
      if (url.pathname.endsWith("/201/tasks")) {
        return Response.json({
          tasks: [
            {
              id: 301,
              execution: 201,
              project: 107,
              product: 29,
              story: 0,
              parent: 0,
              isParent: false,
              name: "T301",
              type: "devel",
              mode: "",
              status: "doing",
              assignedTo: "bob",
              deadline: "2026-11-26",
              estStarted: "2026-11-20",
              estimate: 3,
              consumed: 1,
              left: 2,
              deleted: false,
            },
          ],
          total: 1,
        });
      }
      return Response.json({ tasks: [], total: 0 });
    }
    if (url.pathname === "/api.php/v1/tasks/301") {
      return Response.json({
        id: 301,
        execution: 201,
        project: 107,
        product: 29,
        story: 0,
        parent: 0,
        isParent: false,
        name: "T301",
        type: "devel",
        mode: "",
        status: "doing",
        assignedTo: "bob",
        deadline: "2026-11-26",
        estStarted: "2026-11-20",
        estimate: 3,
        consumed: 1,
        left: 2,
        deleted: false,
      });
    }
    if (url.pathname === "/api.php/v1/products/29/bugs") {
      return Response.json({
        bugs: [
          {
            id: 501,
            product: 29,
            project: 100,
            title: "跨项目Bug-501",
            status: "active",
            severity: 2,
            openedBy: "bob",
            deleted: false,
          },
        ],
        total: 1,
      });
    }
    if (url.pathname === "/api.php/v1/bugs/501") {
      return Response.json({
        id: 501,
        product: 29,
        project: 100,
        title: "跨项目Bug-501",
        status: "active",
        resolution: "",
        resolvedBuild: "",
        feedbackBy: "",
        resolvedBy: "",
        closedBy: "",
        lastEditedDate: "2026-11-26 09:00:00",
        deleted: false,
      });
    }
    return baseFetch(input, init);
  });

  const server = await fixture.start(
    {
      http: {
        perInstanceConcurrency: 8,
        perUserConcurrency: 1,
        authReserve: 2,
        tokensPerSession: 1,
      },
      notify: serverConfigSchema.shape.notify.parse({
        enabled: true,
        adminAccounts: ["alice"],
        timezone: "Asia/Shanghai",
        taskDeadlineNotify: {
          mode: "dry-run",
          maxConcurrency: 1,
          roundBudgetMs: 120_000,
        },
        bugLifecycleNotify: {
          mode: "dry-run",
          products: [29],
        },
        collectorAuth: {
          enabled: true,
          provider: "os_credential_file",
          instances: {
            instanceA: {
              products: [29],
              projects: [107],
            },
          },
        },
      }),
    },
    undefined,
    undefined,
    { CREDENTIALS_DIRECTORY: fixture.root() },
  );

  const client = browser(server);
  await login(client, "instanceA", "alice");

  const state = await client.send(
    prefix + "state",
    undefined,
    adminGet(client),
  );
  expect(state.status).toBe(200);
  const preview = await client.send(prefix + "policy/preview", {
    policy: {
      ...(state.body as { policy: Record<string, unknown> }).policy,
      enabled: true,
    },
  });
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ incomplete: false });
  expect(collectorTaskMaxInFlight).toBe(1);

  aliceExecutionQueries.length = 0;
  const catalog = await client.send(
    prefix + "catalog",
    undefined,
    adminGet(client),
  );
  expect(catalog.status).toBe(200);
  const catalogBody = catalog.body as {
    gaps: unknown[];
    sampleTasks: Array<{ id: number }>;
  };
  expect(catalogBody.gaps).toEqual([]);
  expect(catalogBody.sampleTasks.map((task) => task.id)).toEqual([301]);
  expect(aliceExecutionQueries).toEqual([]);

  collectorTaskMaxInFlight = 0;
  const simulate = await client.send(prefix + "simulate", {});
  expect(simulate.status).toBe(200);
  expect(simulate.body).toMatchObject({
    completeness: "complete",
    bugs: { completeness: "complete", gaps: [] },
  });
  expect(collectorTaskMaxInFlight).toBe(1);
});

it("试点范围配置可读写、按规范归一化并跨重启落账，接收确认独立持久化与撤销改期权限", async () => {
  taskDirectory();
  const server = await fixture.start({ notify: enabled });
  const client = browser(server);
  await login(client, "instanceA", "alice");

  const initial = await client.send(
    prefix + "state",
    undefined,
    adminGet(client),
  );
  expect(initial.status).toBe(200);
  expect(initial.body).toMatchObject({
    pilotScope: {
      enabled: false,
      accounts: [],
      products: [],
      includeParentTasks: false,
    },
  });

  expect(
    (
      await client.send(prefix + "pilot-scope", {
        pilotScope: {
          enabled: true,
          accounts: ["alice"],
          products: [29],
          includeParentTasks: true,
          unexpected: true,
        },
      })
    ).status,
  ).toBe(400);

  const savedPilot = await client.send(prefix + "pilot-scope", {
    pilotScope: {
      enabled: true,
      accounts: ["alice", "bob", "alice"],
      products: [30, 29, 30],
      includeParentTasks: true,
      maxSendCount: 12,
    },
  });
  expect(savedPilot.status).toBe(200);
  expect(savedPilot.body).toEqual({
    saved: true,
    pilotScope: {
      enabled: true,
      accounts: ["alice", "bob"],
      products: [29, 30],
      includeParentTasks: true,
      maxSendCount: 12,
    },
  });

  expect(
    (
      await client.send(prefix + "pilot-scope", {
        pilotScope: {
          enabled: true,
          accounts: ["alice"],
          products: [29],
          includeParentTasks: false,
          maxSendCount: -1,
        },
      })
    ).status,
  ).toBe(400);

  const clearedCapPilot = await client.send(prefix + "pilot-scope", {
    pilotScope: {
      enabled: true,
      accounts: ["alice", "bob", "alice"],
      products: [30, 29, 30],
      includeParentTasks: true,
      maxSendCount: null,
    },
  });
  expect(clearedCapPilot.status).toBe(200);
  expect(clearedCapPilot.body).toEqual({
    saved: true,
    pilotScope: {
      enabled: true,
      accounts: ["alice", "bob"],
      products: [29, 30],
      includeParentTasks: true,
    },
  });

  const baseCandidates = [
    { userId: "wx-alice", account: "alice", realname: "成员甲", status: 1 },
    { userId: "wx-bob", account: "bob", realname: "成员乙", status: 1 },
  ];
  const baseDirectory = [
    { account: "alice", realname: "成员甲", deleted: false, enabled: true },
    { account: "bob", realname: "成员乙", deleted: false, enabled: true },
  ];
  const matched = await client.send(prefix + "recipients/match", {
    directory: baseDirectory,
    candidates: baseCandidates,
  });
  expect(matched.status).toBe(200);

  const confirmed = await client.send(prefix + "recipients/confirm", {
    candidates: baseCandidates,
    confirmations: [
      {
        account: "alice",
        wecomUserId: "wx-alice",
        taskNotifyAuthorized: true,
        bugNotifyAuthorized: false,
        bugMinimalDisclosureApproved: false,
        managerNotifyAuthorized: false,
        taskDeadlineAdjustAuthorized: true,
        allowedProducts: [29],
      },
      {
        account: "bob",
        wecomUserId: "wx-bob",
        taskNotifyAuthorized: true,
        bugNotifyAuthorized: false,
        bugMinimalDisclosureApproved: false,
        managerNotifyAuthorized: false,
        allowedProducts: [29],
      },
    ],
  });
  expect(confirmed.status).toBe(200);
  expect(confirmed.body).toMatchObject({
    saved: true,
    summary: { succeeded: 2 },
  });

  await fixture.close(server);
  const reopened = browser(await fixture.start({ notify: enabled }));
  await login(reopened, "instanceA", "alice");
  const reloadedState = (
    await reopened.send(prefix + "state", undefined, adminGet(reopened))
  ).body as {
    pilotScope: unknown;
    grants: Array<{ account: string; taskDeadlineAdjustAuthorized: boolean }>;
    audit: Array<{ action: string; targetKey: string }>;
  };
  expect(reloadedState.pilotScope).toEqual({
    enabled: true,
    accounts: ["alice", "bob"],
    products: [29, 30],
    includeParentTasks: true,
  });
  expect(reloadedState.grants).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        account: "alice",
        taskDeadlineAdjustAuthorized: true,
      }),
      expect.objectContaining({
        account: "bob",
        taskDeadlineAdjustAuthorized: false,
      }),
    ]),
  );
  expect(reloadedState.audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "pilot_save",
        targetKey: "pilot_scope",
      }),
    ]),
  );

  expect(
    (await reopened.send(prefix + "recipients/revoke", { account: "alice" }))
      .status,
  ).toBe(200);
  const afterRevoke = (
    await reopened.send(prefix + "state", undefined, adminGet(reopened))
  ).body as {
    grants: Array<{ account: string; taskDeadlineAdjustAuthorized: boolean }>;
  };
  expect(afterRevoke.grants).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        account: "alice",
        taskDeadlineAdjustAuthorized: false,
      }),
    ]),
  );
});

it("M1-B validates, persists and revokes a WeCom-only reporter through admin HTTP", async () => {
  taskDirectory();
  const server = await fixture.start({
    notify: serverConfigSchema.shape.notify.parse({
      ...enabled,
      collectorAuth: {
        enabled: true,
        instances: { instanceA: { products: [29], projects: [107] } },
      },
    }),
  });
  const client = browser(server);
  await login(client, "instanceA", "alice");
  const action = prefix + "recipients/wecom-only/confirm";
  const member = { userId: "wx-feedback", realname: "外部反馈者", status: 1 };
  const grant = {
    wecomUserId: member.userId,
    displayName: " 外部反馈者 ",
    feedbackAliases: [" 反馈代号 ", "反馈代号"],
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
    allowedProducts: [29],
  };
  expect(
    (
      await client.send(action, {
        candidates: [member],
        confirmations: [{ ...grant, taskNotifyAuthorized: true }],
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await client.send(action, {
        candidates: [{ ...member, status: 4 }],
        confirmations: [grant],
      })
    ).body,
  ).toMatchObject({ saved: false, summary: { failed: 1 } });
  expect(
    (
      await client.send(action, {
        candidates: [member],
        confirmations: [grant],
      })
    ).body,
  ).toMatchObject({ saved: true, summary: { succeeded: 1 } });
  const account = "wecom:" + member.userId;
  const reporter = browser(server);
  const denied = await reporter.send("/api/login", {
    instanceId: "instanceA",
    account,
    password,
  });
  expect(denied.status).toBe(401);
  expect(denied.headers.getSetCookie()).toEqual([]);
  expect((await reporter.send("/api/session")).status).toBe(401);
  const state = async () =>
    (await client.send(prefix + "state", undefined, adminGet(client))).body as {
      capabilities: unknown;
      grants: unknown[];
    };
  const approved = await state();
  expect(approved.capabilities).toMatchObject({
    managedAuthorization: true,
    bugReleaseNotifyEnabled: false,
  });
  expect(approved.grants[0]).toMatchObject({
    account,
    principalType: "wecom_only",
    displayName: member.realname,
    feedbackAliases: ["反馈代号"],
    mappingStatus: "approved",
  });
  const ledger = openNotificationStore({
    dataDir: join(fixture.root(), "data"),
    clock: () => taskNow,
  });
  const bugStore = openBugLifecycleStore({
    dataDir: join(fixture.root(), "data"),
    clock: () => taskNow,
  });
  const grantStore = openRecipientGrantStore({
    dataDir: join(fixture.root(), "data"),
    clock: () => taskNow,
  });
  try {
    const { row } = ledger.enqueue({
      scenario: "bug_accepted",
      instanceId: "instanceA",
      recipientAccount: account,
      objectType: "bug",
      objectId: 91,
      eventVersion: "accepted:minimal",
      dedupeKey: "fixture:bug:wecom-only",
      wecomUserId: member.userId,
      maxAttempts: 3,
      nextAttemptAt: taskNow,
      payload: {
        message: { type: "text", content: "Bug #91 已受理" },
        mode: "send",
        quietHoursPolicy: "defer",
      },
    });
    for (const [scopeKey, bugId, receiptState, outboxId] of [
      ["instanceA:product:29", 91, "pending", row.id],
      ["instanceA:product:29:dry-run", 92, "pending", null],
      ["instanceA:product:29", 93, "accepted", null],
      ["instanceA:product:29", 94, "unknown", null],
    ] as const) {
      bugStore.saveReporterNotification({
        scopeKey,
        bugId,
        recipientAccount: account,
        eventType: "accepted",
        state: receiptState,
        outboxId,
        releaseId: null,
      });
    }
    expect(ledger.countsByState("instanceA").pending).toBe(1);
    expect(
      (await client.send(prefix + "recipients/revoke", { account })).status,
    ).toBe(200);
    expect(ledger.countsByState("instanceA")).toMatchObject({
      pending: 0,
      cancelled: 1,
    });
    expect(
      bugStore
        .listReporterNotifications("instanceA:product:29")
        .map(({ bugId, state: receiptState }): [number, string] => [
          bugId,
          receiptState,
        ])
        .sort(([a], [b]) => a - b),
    ).toEqual([
      [91, "cancelled"],
      [93, "accepted"],
      [94, "unknown"],
    ]);
    expect(
      bugStore
        .listReporterNotifications("instanceA:product:29:dry-run")
        .map(({ bugId, state: receiptState }) => [bugId, receiptState]),
    ).toEqual([[92, "cancelled"]]);
    const principalsAfterRevoke = externalFeedbackPrincipals(
      grantStore.list("instanceA"),
    );
    expect(principalsAfterRevoke).toEqual([]);
    expect(
      resolveBugFeedbackReporters(
        "外部反馈者, 反馈代号",
        [],
        false,
        principalsAfterRevoke,
      ).resolved,
    ).toEqual([]);
  } finally {
    grantStore.close();
    bugStore.close();
    ledger.close();
  }
  expect((await state()).grants[0]).toMatchObject({
    account,
    mappingStatus: "revoked",
    bugNotifyAuthorized: false,
  });
});

it("企微应用未配置时拒绝在线同步；已配置时同步可见目录、剥离无关字段且不自动审批", async () => {
  taskDirectory();
  const unconfiguredServer = await fixture.start({ notify: enabled });
  const unconfigured = browser(unconfiguredServer);
  await login(unconfigured, "instanceA", "alice");
  expect(
    (
      await unconfigured.send(
        prefix + "state",
        undefined,
        adminGet(unconfigured),
      )
    ).body,
  ).toMatchObject({
    capabilities: { wecomDirectorySyncAvailable: false },
  });
  expect(
    (await unconfigured.send(prefix + "recipients/wecom-sync", {})).status,
  ).toBe(400);
  await fixture.close(unconfiguredServer);

  const initialFetch = globalThis.fetch;
  let wecomMode: "ok" | "fail" = "ok";
  const secret = "wecom-sync-fixture-secret";
  vi.stubGlobal("fetch", ((url, init) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === "qyapi.weixin.qq.com") {
      if (parsed.pathname === "/cgi-bin/gettoken") {
        return Promise.resolve(
          Response.json({
            errcode: 0,
            errmsg: "ok",
            access_token: "wecom-sync-access-token",
            expires_in: 7200,
          }),
        );
      }
      if (wecomMode === "fail") {
        return Promise.resolve(
          Response.json({
            errcode: 48002,
            errmsg: "api forbidden secret " + secret,
          }),
        );
      }
      if (parsed.pathname === "/cgi-bin/agent/get") {
        return Promise.resolve(
          Response.json({
            errcode: 0,
            agentid: 1001,
            close: 0,
            allow_partys: { partyid: [2] },
            allow_tags: { tagid: [] },
            allow_userinfos: { user: [] },
          }),
        );
      }
      if (parsed.pathname === "/cgi-bin/department/list") {
        return Promise.resolve(
          Response.json({
            errcode: 0,
            department: [{ id: 2, name: "离线部门", parentid: 1 }],
          }),
        );
      }
      if (parsed.pathname === "/cgi-bin/user/list") {
        return Promise.resolve(
          Response.json({
            errcode: 0,
            userlist: [
              {
                userid: "wx-alice",
                name: "instanceA-alice",
                department: [2],
                main_department: 2,
                status: 1,
                mobile: "13800138000",
                email: "alice@sensitive.invalid",
                qr_code: "https://evil.invalid/qr",
              },
              {
                userid: "wx-blank",
                name: "   ",
                department: [2],
                status: 1,
              },
              {
                userid: "wx-long",
                name: "名".repeat(129),
                department: [2],
                status: 1,
              },
            ],
          }),
        );
      }
    }
    if (parsed.pathname === "/api.php/v1/projects") {
      return Promise.resolve(Response.json({ projects: [], total: 0 }));
    }
    if (parsed.pathname === "/api.php/v1/products/29") {
      return Promise.resolve(Response.json({ id: 29, moduleOptionMenu: [] }));
    }
    return initialFetch(url, init);
  }) satisfies typeof fetch);

  const configured = browser(
    await fixture.start(
      {
        notify: serverConfigSchema.shape.notify.parse({
          ...enabled,
          wecomApp: { corpId: "corp-sync", agentId: 1001 },
        }),
      },
      undefined,
      undefined,
      { BZT_WECOM_APP_SECRET: secret },
    ),
  );
  await login(configured, "instanceA", "alice");
  expect(
    (await configured.send(prefix + "state", undefined, adminGet(configured)))
      .body,
  ).toMatchObject({
    capabilities: { wecomDirectorySyncAvailable: true },
  });
  expect(
    (await configured.send(prefix + "catalog", undefined, adminGet(configured)))
      .body,
  ).toMatchObject({
    capabilities: { wecomDirectorySyncAvailable: true },
  });

  const synced = await configured.send(prefix + "recipients/wecom-sync", {});
  expect(synced.status).toBe(200);
  expect(synced.body).toMatchObject({
    ok: true,
    completeness: "partial",
    gaps: [{ source: "user_list", reasonCode: "invalid_candidate_filtered" }],
    candidates: [
      {
        userId: "wx-alice",
        realname: "instanceA-alice",
        enabled: true,
        status: 1,
      },
    ],
    matches: expect.arrayContaining([
      expect.objectContaining({
        account: "alice",
        wecomUserId: "wx-alice",
        matchState: "matched",
      }),
    ]),
  });
  const text = JSON.stringify(synced.body);
  expect(text).not.toContain("13800138000");
  expect(text).not.toContain("alice@sensitive.invalid");
  expect(text).not.toContain("qr_code");

  // 只同步草稿，禁止自动批准授权。
  expect(
    (await configured.send(prefix + "state", undefined, adminGet(configured)))
      .body,
  ).toMatchObject({ grants: [] });

  const candidates = (synced.body as { candidates: unknown[] }).candidates;
  const confirm = await configured.send(prefix + "recipients/confirm", {
    candidates,
    confirmations: [
      {
        account: "alice",
        wecomUserId: "wx-alice",
        taskNotifyAuthorized: true,
        bugNotifyAuthorized: false,
        bugMinimalDisclosureApproved: false,
        managerNotifyAuthorized: false,
        taskDeadlineAdjustAuthorized: true,
        allowedProducts: [29],
      },
    ],
  });
  expect(confirm.status).toBe(200);
  expect(confirm.body).toMatchObject({
    saved: true,
    summary: { succeeded: 1 },
  });

  wecomMode = "fail";
  const failed = await configured.send(prefix + "recipients/wecom-sync", {});
  expect(failed.status).toBe(200);
  expect(failed.body).toEqual({
    ok: false,
    reasonCode: expect.any(String),
    retryable: false,
  });
  expect(JSON.stringify(failed.body)).not.toContain(secret);
  expect(JSON.stringify(failed.body)).not.toContain("wecom-sync-access-token");
});
