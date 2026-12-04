import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
import {
  taskNotificationControl,
  taskRiskBaselineKey,
} from "../../src/core/store/task-notification-control.ts";
import { createNotificationHub } from "../../src/services/notification-hub.ts";
import {
  runTaskDeadlineNotifications,
  scanResponsibleTasks,
  type TaskDeadlineScope,
} from "../../src/services/task-deadline-notify.ts";
import {
  activeNotification,
  deadlineTask,
  fakeDeadlineApi,
  taskNow,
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

it("120 个 emoji 的卡片保留截止日期与操作说明并正常投递", async () => {
  const fx = fixture();
  const task = fx.tasks.get(31);
  if (task) task.name = "😀".repeat(120);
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
  expect(card.description).toContain("截止日期 2026-12-03");
  expect(card.description).toContain("进入工作台");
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
    type: "text",
    content: expect.stringContaining(
      "你的任务即将到期，请关注完成进度。\n任务 #31 详情请在工作台查看",
    ),
  });
});
