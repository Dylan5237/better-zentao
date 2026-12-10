import { afterEach, expect, it, vi } from "vitest";
import {
  scanAssignedTasks,
  scanResponsibleTasks,
  type TaskDeadlineScope,
} from "../../src/services/task-deadline-notify.ts";
import { fakeDeadlineApi, taskNow } from "../helpers/task-deadline-fixture.ts";

const myWorkPath = "/api.php/v2/my/work";

function setup(myWorkStatus = 200) {
  const fake = fakeDeadlineApi();
  const myWorkQueries: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname !== myWorkPath) return fake.handler(url, init);
      myWorkQueries.push(parsed.search);
      if (myWorkStatus !== 200)
        return Promise.resolve(new Response(null, { status: myWorkStatus }));
      const tasks = [...fake.tasks.values()].filter(
        ({ assignedTo }) => assignedTo === "alice",
      );
      return Promise.resolve(
        Response.json({
          tasks,
          pager: { recTotal: tasks.length },
          todoCount: {},
        }),
      );
    }),
  );
  const scope: TaskDeadlineScope = {
    instanceId: "instanceA",
    account: "alice",
    client: fake.client(),
    team: fake.team,
    clock: () => taskNow,
    isAuthorized: () => true,
    timezone: "Asia/Shanghai",
  };
  const executionLists = () =>
    fake.paths.filter((path) =>
      /^\/api\.php\/v1\/executions\/\d+\/tasks$/u.test(path),
    );
  return { fake, scope, myWorkQueries, executionLists };
}

afterEach(() => vi.unstubAllGlobals());

it("个人任务用“指派给我”清单读取，不再逐个执行拉任务列表", async () => {
  const { fake, scope, myWorkQueries, executionLists } = setup();
  const scan = await scanAssignedTasks(scope);
  expect(scan?.tasks.map(({ id }) => id)).toEqual([31, 32]);
  expect(scan?.completeness).toBe("complete");
  expect(myWorkQueries).toEqual([
    "?mode=task&browseType=assignedTo&recPerPage=100&pageID=1",
  ]);
  expect(executionLists()).toEqual([]);
  expect(fake.paths).toContain("/api.php/v1/tasks/31");
});

it("接口无权限时回退到逐执行扫描，结果不变", async () => {
  const { scope, executionLists } = setup(403);
  expect(await scanAssignedTasks(scope)).toBeUndefined();
  const scan = await scanResponsibleTasks({
    ...scope,
    inventorySource: "assigned",
  });
  expect(scan.tasks.map(({ id }) => id)).toEqual([31, 32]);
  expect(executionLists().length).toBeGreaterThan(0);
});

it("已完成、父任务与已结束执行中的任务不计入本人任务", async () => {
  const { fake, scope } = setup();
  const finished = fake.tasks.get(32);
  if (!finished) throw new Error("missing fixture task");
  finished.status = "done";
  fake.tasks.set(33, {
    ...finished,
    id: 33,
    status: "doing",
    isParent: true,
    assignedTo: "alice",
  });
  const scan = await scanAssignedTasks(scope);
  expect(scan?.tasks.map(({ id }) => id)).toEqual([31]);
});

it("复用缓存清单时逐条回读，任务转派后不再保留", async () => {
  const { fake, scope, myWorkQueries } = setup();
  const first = await scanAssignedTasks(scope);
  if (!first) throw new Error("scan failed");
  const transferred = fake.tasks.get(32);
  if (!transferred) throw new Error("missing fixture task");
  transferred.assignedTo = "bob";
  fake.paths.length = 0;
  const second = await scanResponsibleTasks({
    ...scope,
    inventory: first,
    revalidateInventory: true,
  });
  expect(second.tasks.map(({ id }) => id)).toEqual([31]);
  expect(second.completeness).toBe("complete");
  expect(myWorkQueries).toHaveLength(1);
  expect(fake.paths).toContain("/api.php/v1/tasks/31");
  expect(fake.paths).toContain("/api.php/v1/tasks/32");
});

it("复用缓存清单时不回读则只做本地过滤", async () => {
  const { fake, scope } = setup();
  const first = await scanAssignedTasks(scope);
  if (!first) throw new Error("scan failed");
  fake.paths.length = 0;
  const cached = await scanResponsibleTasks({
    ...scope,
    inventory: first,
  });
  expect(cached.tasks.map(({ id }) => id)).toEqual([31, 32]);
  expect(fake.paths).toEqual([]);
});
