import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";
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

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

function fixture() {
  const fake = fakeDeadlineApi();
  vi.stubGlobal("fetch", fake.handler);
  const dataDir = mkdtempSync(join(tmpdir(), "bzt-risk-"));
  const setting = activeNotification.taskDeadlineNotify;
  if (!setting || setting.mode === "off") throw new Error("invalid fixture");
  const scope: TaskDeadlineScope = {
    client: fake.client(),
    account: "alice",
    instanceId: "instanceA",
    team: fake.team,
    clock: () => taskNow,
    timezone: "Asia/Shanghai",
    settings: setting,
    isAuthorized: () => true,
  };
  const hub = createNotificationHub({
    dataDir,
    clock: scope.clock,
    identityResolver: createWecomIdentityResolver(
      activeNotification.identities ?? [],
    ),
    logSink: () => {},
  });
  cleanups.push(() => {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { ...fake, scope, hub };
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
  expect(await runTaskDeadlineNotifications(fx.scope, fx.hub)).toMatchObject({
    completeness: "complete",
    results: [expect.anything(), expect.anything()],
  });
  expect(fx.hub.summary().simulated).toBe(2);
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
