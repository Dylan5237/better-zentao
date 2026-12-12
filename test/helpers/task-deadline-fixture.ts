import { vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { serverConfigSchema } from "../../src/core/server-config.ts";

export const taskDay = "2026-12-03";
export const taskNow = Date.parse(taskDay + "T02:00:00Z");
export function deadlineAction(
  id: number,
  old: string,
  next: string,
  actor = "alice",
  comment: string | null = null,
) {
  return {
    id,
    actor,
    action: "edited",
    date: "2026-12-03 09:00:00",
    comment,
    history: [{ field: "deadline", old, new: next }],
  };
}
export const activeNotification = serverConfigSchema.shape.notify.parse({
  enabled: true,
  taskDeadlineNotify: { mode: "dry-run" },
  identities: [
    {
      instanceId: "instanceA",
      zentaoAccount: "alice",
      wecomUserId: "wx-alice",
      status: "approved",
    },
    {
      instanceId: "instanceA",
      zentaoAccount: "manager",
      wecomUserId: "wx-manager",
      status: "approved",
    },
  ],
});
export const deadlineTask = (id = 31, execution = 7) => ({
  id,
  execution,
  product: execution === 7 ? 29 : 30,
  module: 4,
  story: 0,
  parent: 0,
  isParent: false,
  name: "测试工作",
  type: "devel",
  mode: "single",
  status: "doing",
  assignedTo: "alice",
  openedBy: "bob",
  deadline: taskDay,
  estStarted: "2026-12-01",
  lastEditedDate: "2026-12-02 09:00:00",
  deleted: false,
  estimate: 3,
  left: 2,
  consumed: 1,
  children: [] as { id: number }[],
  team: [] as { account: string; status: string }[],
  actions: [] as ReturnType<typeof deadlineAction>[],
});
export const changeRequest = {
  taskId: 31,
  expectedOldDeadline: taskDay,
  newDeadline: "2026-12-08",
  reason: "环境联调延期",
  requestId: "offline-request-31",
};

export function fakeDeadlineApi() {
  const tasks = new Map([
    [31, deadlineTask()],
    [32, deadlineTask(32, 8)],
  ]);
  const fall = new Map<string, number>();
  const puts: string[] = [];
  const comments: string[] = [];
  const paths: string[] = [];
  let putStatus = 200;
  let applyPut = true;
  let appendPutAction = true;
  let includeDetailProduct = true;
  let afterPutReadFailure: number | undefined;
  const handler = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    const fault = fall.get(url.pathname);
    if (fault)
      return Response.json({ error: "offline refusal" }, { status: fault });
    if (
      url.pathname === "/index.php" &&
      url.searchParams.get("mode") === "getconfig"
    )
      return Response.json({ version: "22.6", URAndSR: true });
    if (
      url.pathname === "/api.php/v2/action/comment" &&
      init?.method === "POST"
    ) {
      if (
        url.searchParams.get("objectType") !== "task" ||
        !tasks.has(Number(url.searchParams.get("objectID")))
      )
        return new Response(null, { status: 400 });
      comments.push(String(init.body));
      return Response.json({ status: "success", data: 900 + comments.length });
    }
    if (url.pathname === "/api.php/v2/executions") {
      const executions = [7, 8].map((id) => ({
        id,
        project: id + 100,
        name: "执行 " + id,
        type: "sprint",
        status: "doing",
        begin: "",
        end: "",
      }));
      return Response.json({ executions, total: executions.length });
    }
    const list = /^\/api\.php\/v1\/executions\/(\d+)\/tasks$/u.exec(
      url.pathname,
    );
    if (list) {
      const rows = [...tasks.values()].filter(
        ({ execution }) => execution === Number(list[1]),
      );
      return Response.json({
        tasks: rows,
        page: 1,
        limit: 100,
        total: rows.length,
      });
    }
    if (url.pathname === "/api.php/v2/task/view") {
      const task = tasks.get(Number(url.searchParams.get("taskID")));
      return task
        ? Response.json({ task, actions: task.actions })
        : new Response(null, { status: 404 });
    }
    const match = /^\/api\.php\/v1\/tasks\/(\d+)$/u.exec(url.pathname);
    if (!match) throw new Error("blocked offline endpoint");
    const task = tasks.get(Number(match[1]));
    if (!task) return new Response(null, { status: 404 });
    if (init?.method === "PUT") {
      puts.push(String(init.body));
      const body: unknown = JSON.parse(String(init.body));
      if (
        typeof body !== "object" ||
        body === null ||
        Object.keys(body).length !== 1 ||
        !("deadline" in body) ||
        typeof body.deadline !== "string"
      )
        return new Response(null, { status: 400 });
      if (applyPut) {
        if (appendPutAction) {
          const actionId =
            Math.max(
              0,
              ...[...tasks.values()].flatMap(({ actions }) =>
                actions.map(({ id }) => id),
              ),
            ) + 1;
          task.actions.push(
            deadlineAction(actionId, task.deadline, body.deadline),
          );
        }
        task.deadline = body.deadline;
      }
      if (afterPutReadFailure) fall.set(url.pathname, afterPutReadFailure);
      return Response.json({ id: task.id }, { status: putStatus });
    }
    return Response.json(
      includeDetailProduct ? task : { ...task, product: undefined },
    );
  });
  const team = teamConfigSchema.parse({
    products: { "29": { name: "离线产品", state: "runtime" } },
    modules: { "29:4": { name: "模块", devLead: "manager" } },
  });
  return {
    tasks,
    handler,
    puts,
    comments,
    paths,
    fall,
    team,
    omitDetailProduct: () => {
      includeDetailProduct = false;
    },
    setPut: (status: number, apply: boolean, appendAction = true) => {
      appendPutAction = appendAction;
      putStatus = status;
      applyPut = apply;
    },
    failReadback: (status: number) => {
      afterPutReadFailure = status;
    },
    client: (account = "alice", token = "offline-token") =>
      createZentaoReadClient({
        account,
        token,
        baseUrl: "https://zentao.invalid",
        clock: () => taskNow,
        logSink: () => {},
      }),
  };
}
