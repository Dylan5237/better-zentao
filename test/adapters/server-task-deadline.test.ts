import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createServerRuntime } from "../../src/services/server-runtime.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { openNotificationAdminConfigStore } from "../../src/core/store/notification-admin-config-store.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import { deadlineDocument } from "../helpers/task-deadline-dom.ts";
// @ts-expect-error Native browser module.
import * as taskDeadline from "../../web/task-deadline.js";
const { deadlineReceiptMessage, renderTaskDeadline } = taskDeadline;
import {
  browser,
  externalOrigin,
  login,
  password,
  useServerFixture,
} from "../helpers/server-fixture.ts";
import {
  activeNotification,
  changeRequest,
  deadlineAction,
  deadlineTask,
  fakeDeadlineApi,
  taskNow,
} from "../helpers/task-deadline-fixture.ts";

const fixture = useServerFixture();
const candidates = "/api/tasks/deadline-candidates";
const change = "/api/tasks/deadline-adjust";
const wecomConfig = { corpId: "fixture-corp", agentId: 100 };
const wecomEnv = { BZT_WECOM_APP_SECRET: "isolated-app-fixture-secret" };

function managerGrant(managerAccount: string, products = [29, 30]) {
  return { instanceId: "instanceA", managerAccount, products };
}

function managerRule(managerAccount: string) {
  return {
    id: "route",
    instanceId: "instanceA",
    managerAccount,
    enabled: true,
    scope: { type: "product_module" as const, productId: 29, moduleId: 4 },
  };
}

async function setup(
  guard?: () => void,
  allowedAccounts = ["alice", "bob"],
  managerAccount = "manager",
  authorized = true,
  adminAccounts: string[] = [],
  overrides: Partial<ReturnType<typeof serverConfigSchema.parse>> = {},
) {
  const server = await fixture.start(
    {
      readOnly: false,
      adminAccounts,
      managerScopes: [managerRule(managerAccount)],
      notify: serverConfigSchema.shape.notify.parse({
        ...activeNotification,
        taskDeadlineNotify: { mode: "send" },
        wecomApp: wecomConfig,
        identities: [
          ...(activeNotification.identities ?? []),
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
        allowedAccounts,
        allowedInstances: ["instanceA"],
        authorizedManagers: authorized ? [managerGrant(managerAccount)] : [],
      },
      ...overrides,
    },
    undefined,
    guard,
    wecomEnv,
  );
  await writeRouting(managerAccount);
  const fake = fakeDeadlineApi();
  return {
    client: browser(server),
    server,
    fake,
    ...installDeadlineFetch(fake),
  };
}

it.each([
  { label: "只读", readOnly: true },
  { label: "缺少显式名单或授权", implicit: true },
  { label: "实例已有授权但本人无授权", grantAccount: "bob" },
  { label: "本人已撤销", grantAccount: "alice", revoked: true },
  { label: "改期授权不覆盖该产品", grantAccount: "alice", grantProducts: [30] },
  { label: "不在试点账号", grantAccount: "alice", pilotAccounts: ["bob"] },
  { label: "不在试点产品", grantAccount: "alice", pilotProducts: [30] },
])("TD-01 $label 时拒绝改期且零 PUT / 评论", async (row) => {
  const fx = await setup(
    () => {},
    ["alice", "bob"],
    "manager",
    true,
    ["admin"],
    {
      readOnly: row.readOnly ?? false,
      taskDeadlineAdjust: {
        enabled: true,
        allowedAccounts: row.implicit ? undefined : ["alice", "bob"],
        authorizedManagers: [],
      },
    },
  );
  const db = { dataDir: join(fixture.root(), "data"), clock: () => taskNow };
  const grants = openRecipientGrantStore(db);
  const settings = openNotificationAdminConfigStore(db);
  try {
    if (row.grantAccount)
      grants.confirm("instanceA", "admin", [
        {
          account: row.grantAccount,
          wecomUserId: "wx-" + row.grantAccount,
          taskNotifyAuthorized: false,
          bugNotifyAuthorized: false,
          bugMinimalDisclosureApproved: false,
          managerNotifyAuthorized: false,
          taskDeadlineAdjustAuthorized: true,
          allowedProducts: row.grantProducts ?? [29],
        },
      ]);
    if (row.revoked) grants.revoke("instanceA", "admin", "alice");
    if (row.pilotAccounts || row.pilotProducts)
      settings.savePilotScope("instanceA", "admin", {
        enabled: true,
        accounts: row.pilotAccounts ?? ["alice"],
        products: row.pilotProducts ?? [29],
        includeParentTasks: false,
      });
    await login(fx.client);
    expect((await fx.client.send(change, changeRequest)).status).toBe(403);
    expect(fx.fake.puts).toEqual([]);
    expect(fx.fake.comments).toEqual([]);
  } finally {
    grants.close();
    settings.close();
  }
});

it.each([false, true])(
  "TD-01 试点独立改期只接受派发时仍然有效的授权 (撤销 %s)",
  async (revokeBeforeDispatch) => {
    const fx = await setup(() => {}, [], "manager", true, ["admin"], {
      taskDeadlineAdjust: { enabled: true, authorizedManagers: [] },
    });
    const db = { dataDir: join(fixture.root(), "data"), clock: () => taskNow };
    const grants = openRecipientGrantStore(db);
    const settings = openNotificationAdminConfigStore(db);
    try {
      grants.confirm("instanceA", "admin", [
        {
          account: "alice",
          wecomUserId: "wx-alice",
          taskNotifyAuthorized: false,
          bugNotifyAuthorized: false,
          bugMinimalDisclosureApproved: false,
          managerNotifyAuthorized: false,
          taskDeadlineAdjustAuthorized: true,
          allowedProducts: [29],
        },
      ]);
      settings.savePilotScope("instanceA", "admin", {
        enabled: true,
        accounts: ["alice"],
        products: [29],
        includeParentTasks: false,
      });
      const original = fx.fake.handler.getMockImplementation();
      if (!original) throw new Error("禅道夹具缺失");
      let detailReads = 0;
      fx.fake.handler.mockImplementation((url, init) => {
        if (
          revokeBeforeDispatch &&
          init?.method === "GET" &&
          new URL(String(url)).pathname === "/api.php/v1/tasks/31" &&
          ++detailReads === 2
        )
          grants.revoke("instanceA", "admin", "alice");
        return original(url, init);
      });
      await login(fx.client);
      const receipt = await fx.client.send(change, changeRequest);
      if (revokeBeforeDispatch) {
        expect(receipt.status).toBe(403);
        expect(fx.fake.puts).toEqual([]);
        expect(fx.fake.comments).toEqual([]);
      } else {
        expect(receipt.body).toMatchObject({
          writeState: "confirmed",
          commentState: "confirmed",
          notifyState: "failed",
          notifications: [{ state: "mapping_missing" }],
        });
        expect(fx.fake.puts).toHaveLength(1);
        expect(fx.fake.comments).toHaveLength(1);
        expect(fx.sends).toEqual([]);
      }
    } finally {
      grants.close();
      settings.close();
    }
  },
);

async function writeRouting(managerAccount: string) {
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RD: ["alice", "bob"] },
      products: { "29": { name: "离线产品", state: "runtime" } },
      modules: { "29:4": { name: "模块", devLead: managerAccount } },
    }),
  );
}

function installDeadlineFetch(fake: ReturnType<typeof fakeDeadlineApi>) {
  const standard = fixture.upstream().fetcher;
  const sends: string[] = [];
  const managerReads: string[] = [];
  let managerStatus = 200;
  let sendCode = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (parsed.hostname === "qyapi.weixin.qq.com") {
        switch (path) {
          case "/cgi-bin/gettoken":
            return Promise.resolve(
              Response.json({
                errcode: 0,
                access_token: "isolated-wecom-fixture",
                expires_in: 7200,
              }),
            );
          case "/cgi-bin/agent/get":
            return Promise.resolve(
              Response.json({ errcode: 0, agentid: 100, close: 0 }),
            );
          case "/cgi-bin/user/get":
            return Promise.resolve(
              Response.json({
                errcode: 0,
                userid: parsed.searchParams.get("userid"),
                status: 1,
              }),
            );
          case "/cgi-bin/message/send":
            sends.push(String(init?.body));
            return Promise.resolve(
              Response.json({ errcode: sendCode, msgid: "fixture-receipt" }),
            );
          default:
            throw new Error("禁止未登记的企微请求");
        }
      }
      if (
        path.startsWith("/api.php/v1/tasks/") &&
        init?.method === "GET" &&
        new Headers(init.headers)
          .get("Token")
          ?.startsWith("synthetic-srv-token-instanceA-bob-")
      ) {
        managerReads.push(path);
        if (managerStatus !== 200)
          return Promise.resolve(new Response(null, { status: managerStatus }));
      }
      if (path === "/api.php/v1/departments")
        return Promise.resolve(Response.json([]));
      return path.startsWith("/api.php/v1/tasks/") ||
        path.startsWith("/api.php/v1/executions/") ||
        path === "/api.php/v2/executions" ||
        path === "/api.php/v2/task/view" ||
        path === "/api.php/v2/action/comment"
        ? fake.handler(url, init)
        : standard(url, init);
    }),
  );
  return {
    sends,
    managerReads,
    setManagerStatus: (status: number) => {
      managerStatus = status;
    },
    setSendCode: (code: number) => {
      sendCode = code;
    },
  };
}

it("允许名单只含 alice 时 bob 的候选和写入明确拒绝且零 PUT", async () => {
  const fx = await setup(() => {}, ["alice"]);
  fx.fake.tasks.set(33, { ...deadlineTask(33), assignedTo: "bob" });
  const bob = browser(fx.server);
  await login(bob, "instanceA", "bob");
  expect((await bob.send(candidates)).status).toBe(403);
  expect(
    (await bob.send(change, { ...changeRequest, taskId: 33 })).status,
  ).toBe(403);
  expect(fx.fake.puts).toHaveLength(0);
  await login(fx.client);
  expect((await fx.client.send(candidates)).status).toBe(200);
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
  });
  expect(fx.fake.puts).toHaveLength(1);
});

it("管理员补救接口校验账号和 CSRF，补发不重复禅道写入", async () => {
  const fx = await setup(() => {}, ["alice"], "manager", true, ["bob"]);
  const queue = "/api/tasks/deadline-notifications";
  const retry = queue + "/remediate";
  await login(fx.client);
  fx.setSendCode(81013);
  const original = await fx.client.send(change, changeRequest);
  expect(original.body).toMatchObject({
    writeState: "confirmed",
    notifyState: "failed",
  });
  const request = { requestId: changeRequest.requestId };
  expect((await fx.client.send(queue)).status).toBe(403);
  expect((await fx.client.send(retry, request)).status).toBe(403);
  const admin = browser(fx.server);
  await login(admin, "instanceA", "bob");
  expect((await admin.send(queue)).body).toMatchObject([
    {
      requestId: changeRequest.requestId,
      managerAccount: "manager",
      state: "failed",
    },
  ]);
  expect(
    (await admin.send(retry, request, { "X-Bzt-Csrf": "wrong" })).status,
  ).toBe(403);
  fx.setSendCode(0);
  expect((await admin.send(retry, request)).body).toMatchObject({
    writeState: "confirmed",
    notifyState: "accepted",
    notifications: [{ state: "remediated" }],
  });
  expect((await admin.send(queue)).body).toEqual([]);
  expect(fx.fake.puts).toHaveLength(1);
  expect(fx.sends).toHaveLength(2);
});

it("WP-M1-A 只读 HTTP 服务独立扫描原生改期，并允许管理员补发旧动作", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const fx = await setup(undefined, [], "manager", true, ["bob"], {
      readOnly: true,
      taskNotifyPolicy: {
        ...serverConfigSchema.shape.taskNotifyPolicy.parse(undefined),
        enabled: false,
      },
      taskDeadlineAdjust: {
        enabled: false,
        authorizedManagers: [managerGrant("manager")],
      },
    });
    const dbPath = join(fixture.root(), "data", "notifications.db");
    const queue = "/api/tasks/deadline-notifications";
    const admin = browser(fx.server);
    await login(admin, "instanceA", "bob");
    const task = fx.fake.tasks.get(31)!;
    task.actions.push(deadlineAction(810, "", task.deadline, "pm"));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(
      () => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(
            db
              .prepare(
                "SELECT snapshot_json FROM notification_baselines WHERE scope_key = ?",
              )
              .get("native-deadline-actions:instanceA:send"),
          ).toBeDefined();
        } finally {
          db.close();
        }
      },
      { timeout: 5_000 },
    );
    expect(fx.sends).toEqual([]);
    const old = task.deadline;
    task.actions.push(deadlineAction(811, old, "2026-12-08", "pm"));
    task.deadline = "2026-12-08";
    fx.setSendCode(81013);
    await vi.advanceTimersByTimeAsync(60_000);
    const requestId = "zentao-action:instanceA:811";
    await vi.waitFor(
      async () => {
        expect((await admin.send(queue)).body).toMatchObject([
          {
            requestId,
            source: "zentao_native",
            actionLinkState: "linked",
            state: "failed",
          },
        ]);
      },
      { timeout: 5_000 },
    );
    task.actions.push(deadlineAction(812, task.deadline, "", "pm"));
    task.deadline = "";
    fx.setSendCode(0);
    expect(await admin.send(queue + "/remediate", { requestId })).toMatchObject(
      {
        status: 200,
        body: { writeState: "confirmed", notifyState: "accepted" },
      },
    );
    expect(fx.sends).toHaveLength(2);
    expect(fx.fake.puts).toEqual([]);
    expect(fx.fake.comments).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("无员工会话时只读授权来源可汇总，逐任务权限撤销后不发送", async () => {
  const fake = fakeDeadlineApi();
  const { sends } = installDeadlineFetch(fake);
  const upstream = fixture.upstream();
  await writeRouting("manager");
  const logs: string[] = [];
  const authorizeRecipientTask = vi.fn(async () => true);
  let now = taskNow;
  const runtime = createServerRuntime({
    clock: () => now,
    logSink: (line) => logs.push(line),
    taskNotificationScopes: async () => [
      {
        instanceId: "instanceA",
        account: "alice",
        client: fake.client(),
        isAuthorized: () => true,
        authorizeRecipientTask,
      },
    ],
    config: serverConfigSchema.parse({
      externalOrigin,
      dataDir: join(fixture.root(), "authorized-task-source"),
      notify: activeNotification,
      taskNotifyPolicy: { enabled: true },
      instances: {
        instanceA: {
          name: "Fixture",
          baseUrl: upstream.instances.instanceA.baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    await runtime.runTaskDeadlineScheduler();
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        scenario: "task_daily_digest",
        objectId: 0,
        state: "simulated",
      }),
    );
    expect(authorizeRecipientTask).toHaveBeenCalledTimes(4);
    now += 24 * 60 * 60_000;
    authorizeRecipientTask.mockResolvedValue(false);
    await runtime.runTaskDeadlineScheduler();
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        scenario: "task_deadline",
        completeness: "partial",
        gaps: [{ source: "任务 #31", reasonCode: "recipient_acl_denied" }],
      }),
    );
    expect(sends).toEqual([]);
  } finally {
    runtime.close();
  }
});

it.each([200, 403, 404, 503])(
  "在线主管状态 %i 以主管本人的禅道读取为准",
  async (status) => {
    const fx = await setup(() => {}, ["alice"], "bob", status !== 200);
    fx.setManagerStatus(status);
    await login(fx.client);
    await login(browser(fx.server), "instanceA", "bob");
    const reasonCode =
      status === 200
        ? undefined
        : status === 503
          ? "manager_authorization_unavailable"
          : "manager_acl_denied";
    expect((await fx.client.send(candidates)).body).toMatchObject({
      writeAvailable: true,
      tasks: expect.arrayContaining([
        expect.objectContaining({ id: 31, managerAccount: "bob" }),
      ]),
    });
    fx.managerReads.length = 0;
    const result = await fx.client.send(change, changeRequest);
    expect(fx.managerReads).toContain("/api.php/v1/tasks/31");
    if (status === 200) {
      expect(result.body).toMatchObject({
        writeState: "confirmed",
        notifyState: "accepted",
      });
      expect(fx.fake.puts).toHaveLength(1);
      expect(fx.sends).toHaveLength(1);
    } else {
      expect(result.body).toMatchObject({
        writeState: "confirmed",
        notifyState: "failed",
        notifications: [
          { state: status === 503 ? "failed" : "unauthorized", reasonCode },
        ],
      });
      expect(fx.fake.puts).toHaveLength(1);
      expect(fx.sends).toHaveLength(0);
    }
  },
);

it("离线主管缺少该产品授权时仍确认改期，通知落账待补救", async () => {
  const fx = await setup(() => {}, ["alice"], "bob", false);
  await login(fx.client);
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
    notifyState: "failed",
    notifications: [
      { state: "unauthorized", reasonCode: "manager_authorization_unverified" },
    ],
  });
  expect(fx.fake.puts).toHaveLength(1);
  expect(fx.sends).toHaveLength(0);
});

it.each([200, 403, 503])(
  "操作人退出后，独立复核主管状态 %i 可补发、取消或暂缓",
  async (status) => {
    const fake = fakeDeadlineApi();
    const fx = installDeadlineFetch(fake);
    const upstream = fixture.upstream();
    await writeRouting("bob");
    let now = taskNow;
    const runtime = createServerRuntime({
      clock: () => now,
      env: wecomEnv,
      logSink: () => {},
      deadlineCapabilityGuard: () => {},
      config: serverConfigSchema.parse({
        externalOrigin,
        dataDir: join(fixture.root(), "manager-retry"),
        readOnly: false,
        managerScopes: [managerRule("bob")],
        notify: {
          ...activeNotification,
          taskDeadlineNotify: { mode: "send", runAt: "23:59" },
          wecomApp: wecomConfig,
          identities: [
            {
              instanceId: "instanceA",
              zentaoAccount: "bob",
              wecomUserId: "wx-bob",
              status: "approved",
            },
          ],
        },
        taskDeadlineAdjust: {
          enabled: true,
          allowedAccounts: ["alice"],
          authorizedManagers: [managerGrant("bob", [29])],
        },
        instances: {
          instanceA: {
            name: "Fixture",
            baseUrl: upstream.instances.instanceA.baseUrl,
            teamConfigPath: fixture.teamPath("instanceA"),
          },
        },
      }),
    });
    try {
      const actor = await runtime.login({
        instanceId: "instanceA",
        account: "alice",
        password,
      });
      fx.setSendCode(45009);
      expect(
        await runtime.submitDeadlineAdjust(actor.sessionId, changeRequest),
      ).toMatchObject({
        writeState: "confirmed",
        notifyState: "pending",
      });
      expect(fx.sends).toHaveLength(1);
      if (status === 200) {
        // 操作人的读取拒绝不能代替现在离线的主管证明。
        fake.fall.set("/api.php/v1/tasks/31", 403);
        now += 60_001;
        await runtime.runTaskDeadlineScheduler();
        expect(
          await runtime.getDeadlineCandidates(actor.sessionId),
        ).toMatchObject({
          recent: [{ writeState: "confirmed", notifyState: "pending" }],
        });
        fake.fall.clear();
      }
      runtime.logout(actor.sessionId);
      fx.setSendCode(0);
      fx.setManagerStatus(status);
      await runtime.login({
        instanceId: "instanceA",
        account: "bob",
        password,
      });
      now += 60_001;
      await runtime.runTaskDeadlineScheduler();
      expect(fx.managerReads).toContain("/api.php/v1/tasks/31");
      expect(fx.sends).toHaveLength(status === 200 ? 2 : 1);
      const again = await runtime.login({
        instanceId: "instanceA",
        account: "alice",
        password,
      });
      expect(
        await runtime.getDeadlineCandidates(again.sessionId),
      ).toMatchObject({
        recent: [
          {
            writeState: "confirmed",
            notifyState:
              status === 200
                ? "accepted"
                : status === 403
                  ? "failed"
                  : "pending",
          },
        ],
      });
      expect(fake.puts).toHaveLength(1);
    } finally {
      runtime.close();
    }
  },
);

it.each(["刷新列表", "刷新列表且任务已退出候选", "点击行核对状态"])(
  "PUT 已落地而回读失败后，%s 只确认及通知一次",
  async (method) => {
    const fx = await setup(() => {}, ["alice"]);
    await login(fx.client);
    fx.fake.failReadback(404);
    expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
      writeState: "unknown",
      requestId: changeRequest.requestId,
    });
    expect(fx.fake.tasks.get(31)?.deadline).toBe(changeRequest.newDeadline);
    expect(fx.sends).toHaveLength(0);
    if (method !== "点击行核对状态") {
      const task = fx.fake.tasks.get(31);
      if (task && method === "刷新列表且任务已退出候选") task.status = "done";
      fx.fake.fall.delete("/api.php/v1/tasks/31");
      expect((await fx.client.send(candidates)).body).toMatchObject({
        recent: [{ writeState: "confirmed", notifyState: "accepted" }],
      });
    } else {
      const root = deadlineDocument();
      const submit = vi.fn(
        async (body: unknown) => (await fx.client.send(change, body)).body,
      );
      await renderTaskDeadline(
        root,
        {
          current: () => true,
          candidates: async () => (await fx.client.send(candidates)).body,
          submit,
        },
        31,
      );
      expect(root.text).toContain(changeRequest.requestId);
      fx.fake.fall.delete("/api.php/v1/tasks/31");
      root.find("button", "核对状态").dispatchEvent(new Event("click"));
      await vi.waitFor(() => expect(root.text).toContain("企微已接受主管通知"));
      expect(submit).toHaveBeenCalledExactlyOnceWith(changeRequest);
    }
    expect(fx.fake.puts).toHaveLength(1);
    expect(fx.sends).toHaveLength(1);
    expect(JSON.parse(fx.sends[0] ?? "{}")).toMatchObject({
      touser: "wx-manager",
      msgtype: "markdown",
      markdown: { content: expect.stringContaining("> 归属：离线产品 / 模块") },
    });
    expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
      writeState: "confirmed",
    });
    expect(fx.sends).toHaveLength(1);
    expect(fx.fake.puts).toHaveLength(1);
  },
);

it("候选和改期都需登录，改期缺少 CSRF 或 Origin 时拒绝", async () => {
  const fx = await setup();
  const { client } = fx;
  expect((await client.send(candidates)).status).toBe(401);
  expect((await client.send(change, changeRequest)).status).toBe(401);
  const identity = await login(client);
  expect(identity.body).toMatchObject({
    readOnly: false,
    taskDeadlineAdjust: true,
  });
  expect((await client.send(candidates)).body).toMatchObject({
    tasks: expect.arrayContaining([
      expect.objectContaining({ id: 31, managerAccount: "manager" }),
    ]),
    writeAvailable: true,
  });
  expect(
    (await client.send(change, changeRequest, { "X-Bzt-Csrf": undefined }))
      .status,
  ).toBe(403);
  expect(
    (
      await client.send(change, changeRequest, {
        Origin: "https://other.invalid",
      })
    ).status,
  ).toBe(403);
  expect(
    (await client.send(change, { ...changeRequest, account: "bob" })).status,
  ).toBe(400);
  expect(
    (
      await client.send(change, {
        ...changeRequest,
        expectedOldDeadline: "2026-12-02",
      })
    ).status,
  ).toBe(409);
  expect(fx.fake.puts).toEqual([]);
  expect((await client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
    commentState: "confirmed",
    notifyState: "accepted",
  });
  expect(fx.fake.puts).toEqual(['{"deadline":"2026-12-08"}']);
  expect((await client.send(candidates)).body).toMatchObject({
    recent: [{ taskId: 31, writeState: "confirmed" }],
  });
  expect((await client.send("/?view=task-deadline&taskId=31")).status).toBe(
    200,
  );
  expect((await client.send("/task-deadline.js")).status).toBe(200);
});

it("CR-020 从通知进入改期时仍显示同一授权任务的产品、模块名称", async () => {
  const { client } = await setup();
  await login(client);
  const result = await client.send(candidates);
  expect(result.body).toMatchObject({
    tasks: expect.arrayContaining([
      expect.objectContaining({
        id: 31,
        product: 29,
        module: 4,
        productName: "离线产品",
        moduleName: "模块",
      }),
    ]),
  });
  const root = deadlineDocument();
  await renderTaskDeadline(
    root,
    {
      current: () => true,
      candidates: async () => result.body,
      submit: async () => ({}),
    },
    31,
  );
  expect(root.text).toContain("产品 离线产品 · 模块 模块");
});

it("其他账号不能操作或查询本人的改期", async () => {
  const fx = await setup();
  await login(fx.client);
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    writeState: "confirmed",
  });
  const bob = browser(fx.server);
  await login(bob, "instanceA", "bob");
  expect(
    (
      await bob.send(change, {
        ...changeRequest,
        requestId: "offline-bob-request",
      })
    ).status,
  ).toBe(403);
  expect((await bob.send(change, changeRequest)).status).toBe(409);
  expect((await bob.send(candidates)).body).toMatchObject({
    tasks: [],
    recent: [],
  });
  const excluded = browser(fx.server);
  expect((await login(excluded, "instanceB", "alice")).body).not.toHaveProperty(
    "taskDeadlineAdjust",
  );
  expect((await excluded.send(change, changeRequest)).status).toBe(403);
  expect(fx.fake.puts).toHaveLength(1);
});

it("实例版本不匹配时禁用改期，且零 PUT", async () => {
  const fx = await setup();
  const transport = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const parsed = new URL(String(url));
      if (
        parsed.pathname === "/index.php" &&
        parsed.searchParams.get("mode") === "getconfig"
      )
        return Promise.resolve(
          Response.json({ version: "22.5", URAndSR: true }),
        );
      return transport(url, init);
    }),
  );
  await login(fx.client);
  expect((await fx.client.send(candidates)).body).toMatchObject({
    writeAvailable: false,
  });
  expect((await fx.client.send(change, changeRequest)).body).toMatchObject({
    code: "CAPABILITY_UNVERIFIED",
  });
  expect(fx.fake.puts).toHaveLength(0);
});

it("开关关闭时隐藏入口、拒绝候选和改期", async () => {
  const server = await fixture.start();
  const client = browser(server);
  expect((await login(client)).body).not.toHaveProperty("taskDeadlineAdjust");
  expect((await client.send(candidates)).status).toBe(403);
  expect((await client.send(change, changeRequest)).status).toBe(403);
});

it("退出会话会中止后台扫描，不使用过期身份派发", async () => {
  const upstream = fixture.upstream();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const executions = vi.fn<typeof fetch>(async (_url, init) => {
    started.resolve(init?.signal);
    return new Promise(() => {});
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) =>
      new URL(String(url)).pathname === "/api.php/v2/executions"
        ? executions(url, init)
        : upstream.fetcher(url, init),
    ),
  );
  const runtime = createServerRuntime({
    clock: () => taskNow,
    logSink: () => {},
    config: serverConfigSchema.parse({
      externalOrigin,
      dataDir: join(fixture.root(), "scheduler"),
      notify: activeNotification,
      instances: {
        instanceA: {
          name: "Fixture",
          baseUrl: upstream.instances.instanceA.baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    const { sessionId } = await runtime.login({
      instanceId: "instanceA",
      account: "alice",
      password,
    });
    const scheduled = runtime.runTaskDeadlineScheduler();
    const wireSignal = await Promise.race([
      started.promise,
      scheduled.then(() => {
        throw new Error("调度结束前未读取执行列表。");
      }),
    ]);
    runtime.logout(sessionId);
    await scheduled;
    expect(wireSignal?.aborted).toBe(true);
    await runtime.runTaskDeadlineScheduler();
    expect(executions).toHaveBeenCalledTimes(1);
  } finally {
    runtime.close();
  }
});

it("后台读取缺口只审计受约束字段，改期成功当日立即重算提醒", async () => {
  const fx = fakeDeadlineApi();
  const upstream = fixture.upstream();
  installDeadlineFetch(fx);
  await writeRouting("manager");
  let now = taskNow;
  const logs: string[] = [];
  const runtime = createServerRuntime({
    clock: () => now,
    env: wecomEnv,
    logSink: (line) => logs.push(line),
    deadlineCapabilityGuard: () => {},
    config: serverConfigSchema.parse({
      externalOrigin,
      dataDir: join(fixture.root(), "risk-reset"),
      readOnly: false,
      managerScopes: [managerRule("manager")],
      notify: {
        ...activeNotification,
        wecomApp: wecomConfig,
        taskDeadlineNotify: { mode: "send" },
      },
      taskDeadlineAdjust: {
        enabled: true,
        allowedAccounts: ["alice"],
        authorizedManagers: [managerGrant("manager")],
      },
      instances: {
        instanceA: {
          name: "Fixture",
          baseUrl: upstream.instances.instanceA.baseUrl,
          teamConfigPath: fixture.teamPath("instanceA"),
        },
      },
    }),
  });
  try {
    const { sessionId } = await runtime.login({
      instanceId: "instanceA",
      account: "alice",
      password,
    });
    fx.fall.set("/api.php/v1/executions/8/tasks", 403);
    await runtime.runTaskDeadlineScheduler();
    const audit = logs
      .map((line) => JSON.parse(line))
      .find((event) => event.scenario === "task_deadline");
    expect(audit).toEqual({
      event: "notification_scan",
      instanceId: "instanceA",
      scenario: "task_deadline",
      completeness: "partial",
      gaps: [{ source: "执行 #8", reasonCode: "acl_denied" }],
    });
    expect(JSON.stringify(audit)).not.toMatch(
      /测试工作|offline refusal|token/iu,
    );
    now += 15 * 60_000 + 1;
    fx.fall.clear();
    await runtime.runTaskDeadlineScheduler();
    const fullScans = () =>
      fx.paths.filter((path) => path === "/api.php/v2/executions").length;
    expect(fullScans()).toBe(2);
    await runtime.runTaskDeadlineScheduler();
    // 原生历史持续轮询，并与需要重算的个人风险复用任务清单。
    expect(fullScans()).toBe(3);
    expect(
      await runtime.submitDeadlineAdjust(sessionId, changeRequest),
    ).toMatchObject({ writeState: "confirmed" });
    await runtime.runTaskDeadlineScheduler();
    expect(fullScans()).toBe(4);
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        scenario: "task_due_soon",
        objectId: 31,
        state: "accepted",
      }),
    );
  } finally {
    runtime.close();
  }
});

it("前端弹窗显示父任务或服务端返回的阻断提示，回执提示区分备注写入结果", async () => {
  const root = deadlineDocument();
  await renderTaskDeadline(
    root,
    {
      current: () => true,
      candidates: async () => ({
        completeness: "complete",
        writeAvailable: true,
        recent: [],
        tasks: [
          {
            id: 35,
            name: "父任务卡片",
            deadline: "2026-12-03",
            timeState: "due_today",
            blockedReason: "parent_task_blocked",
            blockedMessage: "父任务请在禅道页面调整。",
          },
        ],
      }),
      submit: async () => ({}),
    },
    35,
  );
  expect(root.text).toContain("父任务请在禅道页面调整。");
  expect(
    deadlineReceiptMessage({
      writeState: "confirmed",
      notifyState: "accepted",
      commentState: "confirmed",
    }),
  ).toContain("改期原因已写入禅道历史。");
  expect(
    deadlineReceiptMessage({
      writeState: "confirmed",
      notifyState: "skipped",
      commentState: "failed",
    }),
  ).toContain("改期原因写入禅道历史失败，不影响已确认的截止日期。");
  expect(
    deadlineReceiptMessage({
      writeState: "confirmed",
      notifyState: "skipped",
      commentState: "unknown",
    }),
  ).toContain("改期原因写入结果待核对，不影响已确认的截止日期。");
  expect(
    deadlineReceiptMessage({
      writeState: "confirmed",
      notifyState: "skipped",
      commentState: "skipped",
    }),
  ).toBe(
    "禅道截止日期已更新。主管通知未发送。改期原因尚未写入禅道历史，可在近期记录中补写一次。",
  );
});

it("P1-3 企微预检等待期间管理员撤销主管路由规则后，派发前触发重查取消且零外发", async () => {
  const fx = await setup(() => {}, ["alice", "bob"], "manager", true, ["bob"], {
    notify: serverConfigSchema.shape.notify.parse({
      ...activeNotification,
      adminAccounts: ["bob"],
      taskDeadlineNotify: { mode: "send" },
      wecomApp: wecomConfig,
      identities: [
        ...(activeNotification.identities ?? []),
        {
          instanceId: "instanceA",
          zentaoAccount: "bob",
          wecomUserId: "wx-bob",
          status: "approved",
        },
      ],
    }),
  });
  const baseFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
  const preflightGate = Promise.withResolvers<void>();
  const preflightReached = Promise.withResolvers<void>();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      const parsed = new URL(String(url));
      if (
        parsed.hostname === "qyapi.weixin.qq.com" &&
        parsed.pathname === "/cgi-bin/user/get"
      ) {
        preflightReached.resolve();
        await preflightGate.promise;
      }
      return baseFetch(url, init);
    }),
  );

  await login(fx.client);
  const adminClient = browser(fx.server);
  await login(adminClient, "instanceA", "bob");

  const submitPromise = fx.client.send(change, changeRequest);
  try {
    await preflightReached.promise;
    const revokeRes = await adminClient.send(
      "/api/admin/notifications/manager-scopes",
      { revokeRuleId: "route" },
    );
    expect(revokeRes.status).toBe(200);
  } finally {
    preflightGate.resolve();
  }
  const receipt = await submitPromise;
  expect(receipt.status).toBe(200);
  expect(receipt.body).toMatchObject({
    writeState: "confirmed",
    notifyState: "failed",
    notifications: [
      expect.objectContaining({
        state: "failed",
        reasonCode: "manager_or_deadline_changed",
      }),
    ],
  });
  expect(fx.sends).toHaveLength(0);
});

it("P1-3 企微预检等待期间同一账号从第二会话以新部门重登后，按实时部门触发重查取消且零外发", async () => {
  const fx = await setup(() => {}, ["alice", "bob"], "manager", true, [], {
    managerScopes: [
      {
        id: "dept-route",
        instanceId: "instanceA",
        managerAccount: "manager",
        enabled: true,
        scope: { type: "team_or_department", deptIds: [10] },
      },
    ],
  });
  const baseFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
  let aliceDept = 10;
  const preflightGate = Promise.withResolvers<void>();
  const preflightReached = Promise.withResolvers<void>();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api.php/v1/user") {
        const res = await baseFetch(url, init);
        const body: unknown = await res.json();
        if (
          typeof body === "object" &&
          body !== null &&
          "profile" in body &&
          typeof body.profile === "object" &&
          body.profile !== null &&
          "account" in body.profile &&
          body.profile.account === "alice"
        ) {
          return Response.json(
            {
              ...body,
              profile: { ...body.profile, dept: aliceDept },
            },
            { status: res.status },
          );
        }
        return Response.json(body, { status: res.status });
      }
      if (parsed.pathname === "/api.php/v2/users")
        return Response.json({
          users: [
            {
              id: 1,
              account: "alice",
              realname: "离线成员",
              dept: aliceDept,
              role: "dev",
              deleted: false,
            },
          ],
          total: 1,
        });
      if (parsed.pathname === "/api.php/v1/departments")
        return Response.json([
          { id: 10, name: "原部门", parent: null },
          { id: 20, name: "现部门", parent: null },
        ]);
      if (
        parsed.hostname === "qyapi.weixin.qq.com" &&
        parsed.pathname === "/cgi-bin/user/get"
      ) {
        preflightReached.resolve();
        await preflightGate.promise;
      }
      return baseFetch(url, init);
    }),
  );

  await login(fx.client);
  const submitPromise = fx.client.send(change, changeRequest);
  try {
    await preflightReached.promise;
    aliceDept = 20;
    const secondClient = browser(fx.server);
    await login(secondClient, "instanceA", "alice");
    fixture.advance(1000);
    await expect(fx.client.send("/api/session")).resolves.toMatchObject({
      status: 200,
    });
  } finally {
    preflightGate.resolve();
  }
  const receipt = await submitPromise;
  expect(receipt.status).toBe(200);
  expect(receipt.body).toMatchObject({
    writeState: "confirmed",
    notifyState: "failed",
    notifications: [
      expect.objectContaining({
        state: "failed",
        reasonCode: "manager_or_deadline_changed",
      }),
    ],
  });
  expect(fx.sends).toHaveLength(0);
});
