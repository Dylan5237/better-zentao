import { expect, it } from "vitest";
import {
  browser,
  login,
  tokenPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture({ lifecycle: true, createTask: true });
const options = "/api/lifecycle/task/create-options";
const candidates = "/api/lifecycle/task/create-candidates";
const create = "/api/lifecycle/task/create";
const detail = "/api/lifecycle/task/detail";

const form = (input: unknown, role = "RM") => ({ role, input });
const input = {
  storyId: 101,
  execution: 7,
  stage: "dev",
  name: "手工补建任务",
  assignedTo: "bob",
  estStarted: "2026-11-24",
  deadline: "2026-11-28",
  estimate: 5,
};
const writes = () =>
  fixture
    .upstream()
    .requests.filter(
      ({ method, path }) => method !== "GET" && path !== tokenPath,
    );

it("普通任务创建的真实 HTTP 主路径：目录、W2 预检、确认与回读", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);

  const catalog = await client.send(options, form({ storyId: 101 }));
  expect(catalog.status, JSON.stringify(catalog.body)).toBe(200);
  expect(catalog.body).toMatchObject({
    ok: true,
    story: { id: 101, status: "active" },
    actions: [expect.objectContaining({ action: "create", enabled: true })],
    executions: [
      expect.objectContaining({
        id: 7,
        status: "doing",
        begin: "2026-11-01",
        end: "2026-11-30",
      }),
    ],
  });

  const people = await client.send(
    candidates,
    form({ storyId: 101, kind: "person", execution: 7, limit: 50 }),
  );
  expect(people.status, JSON.stringify(people.body)).toBe(200);
  expect(people.body).toMatchObject({
    ok: true,
    kind: "person",
    items: expect.arrayContaining([
      expect.objectContaining({ account: "bob" }),
    ]),
  });

  const preview = await client.send(create, form(input));
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect(preview.body).toMatchObject({
    ok: true,
    kind: "task_create",
    level: "W2",
    preview: {
      steps: [
        expect.objectContaining({
          action: "task.create",
          fields: expect.objectContaining({
            name: expect.objectContaining({
              value: "【研发】手工补建任务",
            }),
            estStarted: expect.objectContaining({ value: "2026-11-24" }),
            estimate: expect.objectContaining({ value: 5 }),
          }),
        }),
      ],
    },
  });
  expect(writes()).toHaveLength(0);

  const { opId } = preview.body as { opId: string };
  fixture.advance(4_000);
  const confirmed = await client.call({
    role: "RM",
    tool: "confirm_operation",
    input: { opId, previewAck: true },
  });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  expect(confirmed.body).toMatchObject({
    status: "confirmed",
    created: [expect.objectContaining({ type: "task", id: 118 })],
  });
  expect(writes().map(({ method, path }) => `${method} ${path}`)).toEqual([
    "POST /api.php/v1/executions/7/tasks",
  ]);

  const readback = await client.send(detail, form({ taskId: 118 }));
  expect(readback.status, JSON.stringify(readback.body)).toBe(200);
  expect(readback.body).toMatchObject({
    id: 118,
    name: "【研发】手工补建任务",
    execution: 7,
    story: 101,
    module: 3,
    type: "devel",
    assignedTo: "bob",
    pri: 3,
    estStarted: "2026-11-24",
    deadline: "2026-11-28",
    effort: expect.objectContaining({ estimate: 5, consumed: 0, left: 5 }),
    openedBy: "alice",
    parent: null,
  });
});

it("真实 HTTP 越权、无归属执行与能力禁用都在写入前拒绝", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);

  const denied = await client.send(options, form({ storyId: 101 }, "RD"));
  expect(denied.status, JSON.stringify(denied.body)).toBe(403);
  expect(denied.body).toMatchObject({
    ok: false,
    code: "PERMISSION_DENIED",
  });

  const foreign = await client.send(create, form({ ...input, execution: 8 }));
  expect(foreign.status, JSON.stringify(foreign.body)).toBe(400);
  expect(foreign.body).toMatchObject({
    ok: false,
    code: "RULE_VIOLATION",
  });

  const outsider = await client.send(
    create,
    form({ ...input, assignedTo: "nobody" }),
  );
  expect(outsider.status, JSON.stringify(outsider.body)).toBe(400);
  expect(outsider.body).toMatchObject({ ok: false, code: "NOT_FOUND" });
  expect(writes()).toHaveLength(0);
});

it("普通任务创建前端资源由集中端静态入口提供", async () => {
  const server = await fixture.start({ readOnly: false });
  const client = browser(server);
  const asset = await client.send("/task-create-view.js");
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toContain("text/javascript");
  expect(String(asset.body)).toContain("renderTaskCreate");
});

it("需求候选按标题/编号返回授权故事，同名可区分且越权不可见", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);

  const all = await client.send(
    candidates,
    form({ kind: "story", query: "", limit: 40 }),
  );
  expect(all.status, JSON.stringify(all.body)).toBe(200);
  const rows = (all.body as { items: { id: number; title: string }[] }).items;
  expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([101, 104]));
  expect(rows.map((row) => row.id)).not.toContain(103);
  const sameName = rows.filter((row) => row.id === 101 || row.id === 104);
  expect(sameName).toHaveLength(2);
  expect(sameName[0]?.title).toBe(sameName[1]?.title);

  const byId = await client.send(
    candidates,
    form({ kind: "story", query: "#104" }),
  );
  expect(
    (byId.body as { items: { id: number }[] }).items.map((row) => row.id),
  ).toEqual([104]);

  const none = await client.send(
    candidates,
    form({ kind: "story", query: "不存在的需求" }),
  );
  expect(none.body).toMatchObject({ ok: true, kind: "story", items: [] });

  const denied = await client.send(
    candidates,
    form({ kind: "story", query: "" }, "RD"),
  );
  expect(denied.status, JSON.stringify(denied.body)).toBe(403);
  expect(denied.body).toMatchObject({
    ok: false,
    code: "PERMISSION_DENIED",
  });
});

it("省略日期时后端取执行起止并标 default，确认后回读", async () => {
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const auto = {
    storyId: 101,
    execution: 7,
    stage: "dev",
    name: "自动排期任务",
    assignedTo: "bob",
    estimate: 5,
  };
  const preview = await client.send(create, form(auto));
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect(preview.body).toMatchObject({
    ok: true,
    kind: "task_create",
    level: "W2",
    preview: {
      steps: [
        expect.objectContaining({
          fields: expect.objectContaining({
            estStarted: { value: "2026-11-01", origin: "default" },
            deadline: { value: "2026-11-30", origin: "default" },
          }),
        }),
      ],
    },
  });
  expect(writes()).toHaveLength(0);
  const { opId } = preview.body as { opId: string };
  fixture.advance(4_000);
  const confirmed = await client.call({
    role: "RM",
    tool: "confirm_operation",
    input: { opId, previewAck: true },
  });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  expect(confirmed.body).toMatchObject({
    status: "confirmed",
    created: [expect.objectContaining({ type: "task", id: 118 })],
  });
  const readback = await client.send(detail, form({ taskId: 118 }));
  expect(readback.body).toMatchObject({
    id: 118,
    estStarted: "2026-11-01",
    deadline: "2026-11-30",
  });
});
