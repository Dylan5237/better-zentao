import { getTaskDetail } from "../../src/api/task.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import { taskNotifyPolicySchema } from "../../src/core/dto/task-notification.ts";
import {
  taskNotificationControl,
  taskRiskBaselineKey,
} from "../../src/core/store/task-notification-control.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import {
  buildTaskAssignedMessage,
  buildTaskRiskReminderMessage,
  taskPreviewScope,
  revalidatePolicyTaskNotification,
  runTaskDeadlineNotifications,
  safeTaskNotificationText,
  scanResponsibleTasks,
  type TaskDeadlineScope,
} from "../../src/services/task-deadline-notify.ts";
import {
  activeNotification,
  deadlineTask,
  fakeDeadlineApi,
  taskNow,
  taskDay,
} from "../helpers/task-deadline-fixture.ts";

let resources: DisposableStack;
beforeEach(() => {
  resources = new DisposableStack();
});
afterEach(() => {
  try {
    resources.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});

function fixture() {
  const fake = fakeDeadlineApi();
  vi.stubGlobal("fetch", fake.handler);
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-risk-"));
  resources.defer(() => rmSync(dataDir, { recursive: true, force: true }));
  const setting = activeNotification.taskDeadlineNotify;
  if (!setting || setting.mode === "off") throw new Error("invalid fixture");
  let now = taskNow;
  const clock = () => now;
  const hub = createNotificationHub({
    dataDir,
    clock,
    identityResolver: createWecomIdentityResolver(
      activeNotification.identities ?? [],
    ),
    logSink: () => {},
  });
  resources.defer(() => hub.close());
  const riskControl = taskNotificationControl(dataDir, clock);
  resources.defer(() => riskControl.close());
  const scope: TaskDeadlineScope = {
    client: fake.client(),
    account: "alice",
    instanceId: "instanceA",
    team: fake.team,
    clock,
    timezone: "Asia/Shanghai",
    settings: setting,
    isAuthorized: () => true,
    riskControl,
  };
  return {
    ...fake,
    scope,
    hub,
    dataDir,
    riskControl,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function policyScope(fx: ReturnType<typeof fixture>, global = {}) {
  return {
    ...fx.scope,
    notificationPolicy: taskNotifyPolicySchema.parse({ enabled: true, global }),
  };
}

it("首轮只建指派和关键节点基线，汇总跨执行，新指派不会被汇总覆盖吞掉", async () => {
  const fx = fixture();
  const scope = policyScope(fx, { digestRunAt: "11:00" });
  fx.tasks.set(31, { ...deadlineTask(31), deadline: "2026-12-02" });
  fx.tasks.set(32, { ...deadlineTask(32, 8), deadline: "2026-12-04" });
  expect((await runTaskDeadlineNotifications(scope, fx.hub)).results).toEqual(
    [],
  );
  fx.advance(60 * 60_000);
  fx.tasks.set(33, deadlineTask(33));
  expect(
    (await runTaskDeadlineNotifications(scope, fx.hub)).results,
  ).toHaveLength(2);
  expect(
    fx.hub.findDelivery("dry-run", "instanceA:task-digest:alice:" + taskDay)
      ?.state,
  ).toBe("simulated");
  expect(
    fx.hub.findDelivery(
      "dry-run",
      "task-policy:instanceA:alice:dry-run:assigned:33:2",
    )?.state,
  ).toBe("simulated");
  expect(
    fx.hub.findDelivery(
      "dry-run",
      "task-policy:instanceA:alice:dry-run:task_due_today:33:" +
        taskDay +
        ":" +
        taskDay,
    ),
  ).toBeUndefined();
  fx.tasks.set(32, { ...deadlineTask(32, 8), deadline: taskDay });
  expect(
    (await runTaskDeadlineNotifications(scope, fx.hub)).results,
  ).toHaveLength(1);
  expect((await runTaskDeadlineNotifications(scope, fx.hub)).results).toEqual(
    [],
  );
});

it.each(["skip", "send"])(
  "空汇总按配置 %s 处理",
  async (emptyDigestBehavior) => {
    const fx = fixture();
    fx.tasks.clear();
    const scope = policyScope(fx, { emptyDigestBehavior });
    expect(
      (await runTaskDeadlineNotifications(scope, fx.hub)).results,
    ).toHaveLength(emptyDigestBehavior === "send" ? 1 : 0);
  },
);

it("静默期暂存新指派并在到点后根据最新指派和接收授权取消", async () => {
  const fx = fixture();
  const authorizeRecipientTask = vi.fn(async () => true);
  const scope = {
    ...policyScope(fx, {
      quietHours: ["09:30", "11:00"],
      digestRunAt: "23:59",
    }),
    authorizeRecipientTask,
  };
  await runTaskDeadlineNotifications(scope, fx.hub);
  fx.tasks.set(33, { ...deadlineTask(33), deadline: "2026-12-10" });
  fx.tasks.set(34, { ...deadlineTask(34), deadline: "2026-12-10" });
  expect(
    (await runTaskDeadlineNotifications(scope, fx.hub)).results,
  ).toMatchObject([
    { state: "pending", reasonCode: "quiet_hours" },
    { state: "pending", reasonCode: "quiet_hours" },
  ]);
  fx.tasks.set(33, { ...deadlineTask(33), assignedTo: "bob" });
  authorizeRecipientTask.mockResolvedValue(false);
  fx.advance(60 * 60_000);
  expect(
    await fx.hub.flushPending({
      scenarios: ["task_assigned"],
      revalidate: revalidatePolicyTaskNotification(scope, fx.hub),
    }),
  ).toMatchObject([
    { state: "cancelled", reasonCode: "task_owner_changed" },
    { state: "cancelled", reasonCode: "recipient_acl_denied" },
  ]);
});

it("运行时拒绝同一员工的产品范围指定两个汇总时刻", async () => {
  const fx = fixture();
  const scope = {
    ...fx.scope,
    notificationPolicy: taskNotifyPolicySchema.parse({
      enabled: true,
      scopedOverrides: [29, 30].map((productId, index) => ({
        id: String(index),
        instanceId: "instanceA",
        scope: { type: "product", productId },
        policy: { digestRunAt: index ? "10:00" : "09:00" },
      })),
    }),
  };
  expect(await runTaskDeadlineNotifications(scope, fx.hub)).toMatchObject({
    completeness: "partial",
    gaps: [{ reasonCode: "task_policy_conflict" }],
    results: [],
  });
});

it("跨产品和执行通知单人、当前线性成员及未完成的并行成员", async () => {
  const fx = fixture();
  fx.tasks.set(32, {
    ...deadlineTask(32, 8),
    mode: "multi",
    assignedTo: "bob",
    team: [{ account: "alice", status: "doing" }],
  });
  fx.tasks.set(33, { ...deadlineTask(33, 8), mode: "linear" });
  fx.tasks.set(34, {
    ...deadlineTask(34, 8),
    mode: "multi",
    team: [{ account: "alice", status: "done" }],
  });
  fx.tasks.set(35, {
    ...deadlineTask(35),
    assignedTo: "bob",
    openedBy: "alice",
  });
  fx.tasks.set(36, { ...deadlineTask(36), isParent: true });
  fx.tasks.set(37, { ...deadlineTask(37), deleted: true });
  const result = await runTaskDeadlineNotifications(fx.scope, fx.hub);
  expect(result).toMatchObject({ completeness: "complete", gaps: [] });
  expect(result.results).toHaveLength(3);
  expect(fx.hub.summary().simulated).toBe(3);
  expect(
    (await runTaskDeadlineNotifications(fx.scope, fx.hub)).results,
  ).toEqual([]);
  expect(fx.paths).toContain("/api.php/v1/executions/8/tasks");
});

it("试点父任务仅纳入明确负责人，串行只纳入当前未结束成员", async () => {
  const fx = fixture();
  fx.tasks.set(34, { ...deadlineTask(34), isParent: true });
  fx.tasks.set(35, {
    ...deadlineTask(35),
    isParent: true,
    assignedTo: "",
    openedBy: "alice",
  });
  fx.tasks.set(36, {
    ...deadlineTask(36),
    mode: "linear",
    team: [
      { account: "alice", status: "done" },
      { account: "bob", status: "wait" },
    ],
  });
  fx.tasks.set(37, {
    ...deadlineTask(37),
    mode: "linear",
    assignedTo: "bob",
    team: [
      { account: "alice", status: "wait" },
      { account: "bob", status: "doing" },
    ],
  });
  const scope = { ...fx.scope, includeParentTasks: true };
  const result = await scanResponsibleTasks(scope);
  expect(result.tasks.map(({ id }) => id).sort()).toEqual([31, 32, 34]);
  expect(result.gaps).toMatchObject([
    { source: "任务 #35", reasonCode: "parent_task_unassigned" },
  ]);
});

it("一个执行拒绝访问时只发送其他已核对范围，不推进基线", async () => {
  const fx = fixture();
  fx.fall.set("/api.php/v1/executions/8/tasks", 403);
  expect(await runTaskDeadlineNotifications(fx.scope, fx.hub)).toMatchObject({
    completeness: "partial",
    gaps: [{ source: "执行 #8" }],
    results: [expect.objectContaining({ state: "simulated" })],
  });
  fx.fall.clear();
  fx.advance(15 * 60_000 + 1);
  expect(await runTaskDeadlineNotifications(fx.scope, fx.hub)).toMatchObject({
    completeness: "complete",
    results: [expect.anything(), expect.anything()],
  });
  expect(fx.hub.summary().simulated).toBe(2);
});

it("同一执行夹有空状态时，扫描保持完整且只发已知状态任务", async () => {
  const fx = fixture();
  fx.tasks.set(5006, { ...deadlineTask(5006), status: "" });
  fx.tasks.set(5007, {
    ...deadlineTask(5007),
    mode: "multi",
    status: "",
    team: [{ account: "alice", status: "doing" }],
  });
  await expect(scanResponsibleTasks(fx.scope)).resolves.toMatchObject({
    completeness: "complete",
    tasks: [{ id: 31 }, { id: 32 }],
    gaps: [],
  });
  const result = await runTaskDeadlineNotifications(fx.scope, fx.hub);
  expect(result.completeness).toBe("complete");
  expect(result.results).toHaveLength(2);
});

it("任务详情省略产品时沿用同一执行列表的产品，无需再读禅道", async () => {
  const fx = fixture();
  fx.omitDetailProduct();
  const scan = await scanResponsibleTasks(fx.scope);
  expect(scan).toMatchObject({
    completeness: "complete",
    tasks: expect.arrayContaining([
      expect.objectContaining({ id: 31, product: 29 }),
      expect.objectContaining({ id: 32, product: 30 }),
    ]),
  });
  expect(fx.paths.filter((path) => path.endsWith("/tasks")).sort()).toEqual([
    "/api.php/v1/executions/7/tasks",
    "/api.php/v1/executions/8/tasks",
  ]);
});

it("四次分钟 tick 只扫描一次，冷却到期后重新读取并恢复", async () => {
  const fx = fixture();
  fx.fall.set("/api.php/v1/executions/8/tasks", 403);
  const first = await runTaskDeadlineNotifications(fx.scope, fx.hub);
  expect(first).toMatchObject({
    completeness: "partial",
    gaps: [{ source: "执行 #8" }],
  });
  const callsAfterScan = fx.handler.mock.calls.length;
  for (let index = 0; index < 3; index++) {
    fx.advance(60_000);
    expect(await runTaskDeadlineNotifications(fx.scope, fx.hub)).toMatchObject({
      completeness: "partial",
      gaps: first.gaps,
      results: [],
    });
    expect(fx.handler).toHaveBeenCalledTimes(callsAfterScan);
  }
  fx.advance(12 * 60_000 + 1);
  fx.fall.clear();
  expect(await runTaskDeadlineNotifications(fx.scope, fx.hub)).toMatchObject({
    completeness: "complete",
  });
  expect(
    fx.paths.filter((path) => path === "/api.php/v2/executions"),
  ).toHaveLength(2);
});

it("退避跨连接保存，15、30、60 分钟递增封顶，新日及基线失效清除退避", () => {
  const fx = fixture();
  const key = taskRiskBaselineKey("instanceA", "alice", "dry-run");
  const day = "2026-12-03";
  const control = taskNotificationControl(fx.dataDir, fx.scope.clock);
  try {
    const { revision } = control.getRiskRound(key, day);
    const gap = { source: "执行 #8", reasonCode: "acl_denied" as const };
    for (const minutes of [15, 30, 60, 60]) {
      fx.riskControl.recordPartialRiskRound(key, day, revision, [gap]);
      expect(control.getRiskRound(key, day)).toEqual({
        revision,
        nextRetryAfterMs: fx.scope.clock() + minutes * 60_000,
        gaps: [gap],
      });
      fx.advance(minutes * 60_000);
    }
    control.invalidateRiskBaseline("instanceA", "alice");
    expect(control.completeRiskRound(key, day, revision)).toBe(false);
    expect(control.getRiskRound(key, day)).toEqual({
      revision: revision + 1,
      nextRetryAfterMs: null,
      gaps: [],
    });
    control.recordPartialRiskRound(key, day, revision + 1, [gap]);
    expect(control.getRiskRound(key, "2026-12-04")).toMatchObject({
      nextRetryAfterMs: null,
      gaps: [],
    });
  } finally {
    control.close();
  }
});

it.each([
  [
    "task_due_soon",
    "【即将到期】任务进度提醒",
    "即将到期",
    "info",
    "normal",
    "请关注完成进度，必要时进入工作台调整计划。",
  ],
  [
    "task_due_today",
    "【今日到期】任务提醒",
    "今日到期",
    "warning",
    "highlight",
    "请及时完成，或进入工作台调整计划。",
  ],
  [
    "task_overdue",
    "【已逾期】任务提醒",
    "已逾期",
    "warning",
    "highlight",
    "请尽快处理，或进入工作台说明并调整计划。",
  ],
] as const)(
  "构建 %s 的 Markdown 和工作台白卡片",
  (scenario, header, tag, color, cardClass, hint) => {
    const task = deadlineTask();
    const scope = { team: fakeDeadlineApi().team };
    expect(buildTaskRiskReminderMessage(task, scenario, scope)).toEqual({
      type: "markdown",
      content: [
        `**${header}**`,
        "> 任务：#31 测试工作",
        "> 产品：离线产品",
        `> 截止日：<font color="${color}">2026-12-03（${tag}）</font>`,
        `<font color="comment">${hint}</font>`,
      ].join("\n"),
    });
    const url = "https://workbench.invalid";
    expect(buildTaskRiskReminderMessage(task, scenario, scope, url)).toEqual({
      type: "textcard",
      title: header,
      description:
        '<div class="normal">任务：#31 测试工作</div>' +
        `<div class="${cardClass}">截止日：2026-12-03（${tag}）</div>` +
        `<div class="gray">离线产品 · ${hint}</div>`,
      url,
      btntxt: "打开工作台",
    });
  },
);

it("任务名拆行和标签被清洗，未知产品省略产品行", () => {
  const team = fakeDeadlineApi().team;
  const task = {
    ...deadlineTask(),
    name: "整理<font>报表\n>查看</font>",
    product: undefined,
  };
  const message = buildTaskRiskReminderMessage(task, "task_due_today", {
    team,
  });
  expect(message).toMatchObject({
    type: "markdown",
    content: expect.stringContaining(
      "> 任务：#31 整理 font 报表 查看 /font\n> 截止日：",
    ),
  });
  const fallback = buildTaskRiskReminderMessage(
    { ...task, product: 42 },
    "task_due_today",
    { team },
  );
  expect(fallback).toMatchObject({
    content: expect.stringContaining("> 产品：产品 #42"),
  });
  expect(safeTaskNotificationText("甲".repeat(121))).toBe("甲".repeat(120));
});

it("多字节超长任务名只截断名称，保留白卡片完整结构并正常投递", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31);
  if (task) task.name = "任务😀".repeat(120);
  const delivery = vi.spyOn(fx.hub, "enqueueAndDeliver");
  const result = await runTaskDeadlineNotifications(
    fx.scope,
    fx.hub,
    "https://workbench.invalid",
  );
  expect(result.results).toHaveLength(2);
  expect(result.results.every(({ state }) => state === "simulated")).toBe(true);
  const card = delivery.mock.calls[0]?.[0].message;
  if (card?.type !== "textcard") throw new Error("缺少卡片");
  expect(Buffer.byteLength(card.title)).toBeLessThanOrEqual(128);
  expect(Buffer.byteLength(card.description)).toBeLessThanOrEqual(512);
  expect(card.description).toContain("截止日：2026-12-03（今日到期）");
  expect(card.description).toContain("进入工作台");
  expect(card.description).toMatch(
    /^<div class="normal">任务：#31 [^<>]+<\/div><div class="highlight">[^<>]+<\/div><div class="gray">[^<>]+<\/div>$/u,
  );
  expect(Buffer.from(card.description).toString()).toBe(card.description);
});

it("派发前的权限变化阻止执行内余下提醒，保留部分读取结果", async () => {
  const fx = fixture();
  fx.tasks.set(33, deadlineTask(33));
  let detailReads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      if (String(url).endsWith("/api.php/v1/tasks/31") && ++detailReads === 2)
        return Promise.resolve(new Response(null, { status: 403 }));
      return fx.handler(url, init);
    }),
  );
  const baseline = vi.spyOn(fx.hub, "saveBaseline");
  const outcome = await runTaskDeadlineNotifications(
    { ...fx.scope, client: fx.client() },
    fx.hub,
  );
  expect(outcome).toMatchObject({
    completeness: "partial",
    gaps: [{ source: "执行 #7" }],
  });
  expect(outcome.results.map(({ state }) => state)).toEqual([
    "cancelled",
    "simulated",
  ]);
  expect(baseline).not.toHaveBeenCalled();
});

it("任务详情缺失及会话中止均按不完整处理", async () => {
  const fx = fixture();
  fx.fall.set("/api.php/v1/tasks/31", 404);
  expect(await scanResponsibleTasks(fx.scope)).toMatchObject({
    completeness: "partial",
    gaps: [{ source: "执行 #7" }],
    tasks: [{ id: 32 }],
  });
  const scope = { ...fx.scope, signal: AbortSignal.abort() };
  expect(await scanResponsibleTasks(scope)).toMatchObject({
    completeness: "partial",
    tasks: [],
  });
});

it("按场景版本生成去重键，按工作日节制逾期通知，安全呈现任务名称", async () => {
  const fx = fixture();
  fx.tasks.set(31, {
    ...deadlineTask(31),
    name: "患者 某某",
    deadline: "2026-12-08",
  });
  fx.tasks.set(33, { ...deadlineTask(33), deadline: "2026-12-01" });
  fx.tasks.set(34, { ...deadlineTask(34), deadline: "2026-12-02" });
  const sent = vi.spyOn(fx.hub, "enqueueAndDeliver");
  await runTaskDeadlineNotifications(fx.scope, fx.hub);
  expect(sent.mock.calls.map(([request]) => request.dedupeKey)).toEqual([
    "instanceA:task:33:alice:overdue:dl=2026-12-01:day=2026-12-03",
    "instanceA:task:34:alice:overdue:dl=2026-12-02:day=2026-12-03",
    "instanceA:task:32:alice:due_today:dl=2026-12-03:day=2026-12-03",
    "instanceA:task:31:alice:due_soon:dl=2026-12-08:enter",
  ]);
  expect(sent.mock.calls[3]?.[0].message).toMatchObject({
    type: "markdown",
    content: expect.stringContaining(
      "**【即将到期】任务进度提醒**\n> 任务：#31 详情请在工作台查看",
    ),
  });
});

it("escapes product markup in card and Markdown and escapes assigned task emphasis", async () => {
  const fx = fixture();
  const scope = {
    ...fx.scope,
    team: {
      ...fx.team,
      products: {
        "42": { name: "A & <B>", state: "runtime" as const, projects: [] },
      },
    },
  };
  const task = {
    ...(await getTaskDetail(fx.scope.client, 31)),
    name: "*agenda*",
    product: 42,
    deadline: taskDay,
  };
  expect(
    buildTaskRiskReminderMessage(
      task,
      "task_due_today",
      scope,
      "https://workbench.invalid",
    ),
  ).toMatchObject({
    description: expect.stringContaining("A &amp; &lt;B&gt;"),
  });
  expect(
    buildTaskRiskReminderMessage(task, "task_due_today", scope),
  ).toMatchObject({
    content: expect.stringContaining("A \\& \\<B\\>"),
  });
  expect(buildTaskAssignedMessage(task, scope)).toMatchObject({
    content: expect.stringContaining("\\*agenda\\*"),
  });
});

it("retains legacy preview settings when unified policy is disabled", async () => {
  const fx = fixture();
  const scope = {
    ...fx.scope,
    notificationPolicy: taskNotifyPolicySchema.parse({
      enabled: false,
      global: { digestRunAt: "13:00", dueSoonWorkdays: 10 },
    }),
  };
  expect(
    taskPreviewScope(scope, await getTaskDetail(fx.scope.client, 31)),
  ).toBe(scope);
});

it.each(["membership", "project"])(
  "revalidates an empty weekend digest using the employee %s override",
  async (source) => {
    const fx = fixture();
    fx.tasks.clear();
    if (source === "project")
      fx.tasks.set(31, { ...deadlineTask(31), deadline: "2026-12-25" });
    const saturday = "2026-12-05";
    const clock = () => Date.parse(saturday + "T02:00:00Z");
    const scope = {
      ...fx.scope,
      clock,
      membership: { deptIds: [2] },
      notificationPolicy: taskNotifyPolicySchema.parse({
        enabled: true,
        global: { emptyDigestBehavior: "send", workdaysOnly: true },
        scopedOverrides: [
          {
            id: "weekend",
            instanceId: "instanceA",
            scope:
              source === "membership"
                ? { type: "team_or_department", deptIds: [2] }
                : { type: "project_or_execution", projectId: 107 },
            policy: { workdaysOnly: false },
          },
        ],
      }),
    };
    expect(
      (await runTaskDeadlineNotifications(scope, fx.hub)).results,
    ).toMatchObject([{ state: "simulated" }]);
  },
);

it("revalidates a task with an omitted detail project against the execution's project override", async () => {
  const fx = fixture();
  const scope = {
    ...fx.scope,
    notificationPolicy: taskNotifyPolicySchema.parse({
      enabled: true,
      global: { keyEvents: { taskAssigned: false } },
      scopedOverrides: [
        {
          id: "project-107",
          instanceId: "instanceA",
          scope: { type: "project_or_execution", projectId: 107 },
          policy: { keyEvents: { taskAssigned: true } },
        },
      ],
    }),
  };
  const task = await getTaskDetail(scope.client, 31);
  expect(task.project).toBeUndefined();
  const result = await fx.hub.enqueueAndDeliver(
    {
      instanceId: "instanceA",
      recipientAccount: "alice",
      scenario: "task_assigned",
      objectType: "task",
      objectId: 31,
      eventVersion: "assigned|" + String(task.assignedDate ?? ""),
      dedupeKey: "project-override-revalidation",
      mode: "dry-run",
      message: { type: "text", content: "任务 #31 已指派" },
    },
    { revalidate: revalidatePolicyTaskNotification(scope, fx.hub) },
  );
  expect(result).toMatchObject({ state: "simulated" });
});

it("C 阶段仅开启每日汇总、关闭全部单条关键事件与超期持续单发时，只产汇总不发单条任务通知", async () => {
  const fx = fixture();
  const scope = policyScope(fx, {
    digestRunAt: "11:00",
    ongoingOverdueMode: "digest_only",
    keyEvents: {
      firstOverdue: false,
      dueToday: false,
      taskAssigned: false,
    },
  });
  fx.tasks.set(31, { ...deadlineTask(31), deadline: "2026-12-01" });
  fx.tasks.set(32, { ...deadlineTask(32, 8), deadline: taskDay });
  // 首轮建基线后推进到汇总结算时间并新增指派任务
  await runTaskDeadlineNotifications(scope, fx.hub);
  fx.advance(60 * 60_000);
  fx.tasks.set(33, { ...deadlineTask(33), deadline: "2026-12-04" });

  const run = await runTaskDeadlineNotifications(scope, fx.hub);
  expect(run.results).toHaveLength(1);
  expect(run.results[0]).toMatchObject({ state: "simulated" });
  const digest = fx.hub.findDelivery(
    "dry-run",
    "instanceA:task-digest:alice:" + taskDay,
  );
  expect(digest?.state).toBe("simulated");
  expect(fx.hub.listOutbox("instanceA").total).toBe(1);
  expect(fx.hub.summary()).toMatchObject({
    simulated: 1,
    pending: 0,
    cancelled: 0,
  });
});
