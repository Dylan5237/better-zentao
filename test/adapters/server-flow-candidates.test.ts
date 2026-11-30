import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { preparedOperationSchema } from "../../src/contracts/operation.ts";
import {
  browser,
  confirmation,
  login,
  reportPath,
  tokenPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture({ lifecycle: true });
const path = "/api/lifecycle/story/candidates";
const config = {
  roles: {
    DS: ["alice"],
    DM: ["alice"],
    RM: ["alice", "bob"],
    RD: ["bob"],
    QA_LEAD: ["bob"],
  },
  products: { 29: { name: "合成产品", state: "runtime", projects: [6] } },
  modules: {
    "29:3": {
      name: "模块",
      designLead: "alice",
      devLead: "alice",
      team: "dev",
    },
    "29:4": {
      name: "其他组",
      designLead: "bob",
      devLead: "bob",
      team: "other",
    },
  },
  teams: {
    dev: {
      name: "合成研发组",
      lead: "alice",
      members: ["bob"],
      executionKinds: ["dev"],
    },
    other: {
      name: "合成异组",
      lead: "bob",
      members: [],
      executionKinds: ["dev"],
    },
  },
};
const assignmentRequest = (storyIds: number[], to = "bob") => ({
  role: "RM",
  tool: "assign_story",
  input: { storyIds, to, notify: false },
});
const writes = () =>
  fixture
    .upstream()
    .requests.filter(
      ({ method, path }) => method !== "GET" && path !== tokenPath,
    );
async function start() {
  await writeFile(fixture.teamPath("instanceA"), JSON.stringify(config));
  const { story, createdStories } = fixture.upstream().instances.instanceA;
  createdStories.set(201, {
    ...story,
    id: 201,
    title: "可指派的合成需求",
    status: "active",
  });
  createdStories.set(202, {
    ...story,
    id: 202,
    title: "异组对象",
    module: 4,
    status: "active",
  });
  createdStories.set(203, {
    ...story,
    id: 203,
    title: "关闭对象",
    status: "closed",
  });
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  return client;
}

it("B1-B 需求目录匹配维护人与主管范围，批量接收人按所有合法状态求交", async () => {
  const client = await start();
  const list = async (role: string, input: object) =>
    client.send(path, { role, input });
  for (const role of ["DS", "DM", "RM"]) {
    for (const operation of ["assign_story", "close_stories"]) {
      const result = await list(role, {
        operation,
        kind: "story",
        product: 29,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body).toMatchObject({
        ok: true,
        kind: "story",
        completeness: "complete",
        items: [
          { kind: "story", id: 101, status: "draft", module: 3 },
          { kind: "story", id: 201, status: "active", module: 3 },
        ],
      });
    }
  }
  const person = (role: string, storyIds: number[], query?: string) =>
    list(role, { operation: "assign_story", kind: "person", storyIds, query });
  const users = fixture.upstream().instances.instanceA.people;
  users[0]!.realname = "同名用户";
  users[1]!.realname = "同名用户";
  const both = await person("DM", [201], "同名");
  expect(both.body).toMatchObject({
    items: [
      {
        kind: "person",
        account: "alice",
        realname: "同名用户",
        ambiguous: true,
      },
      { kind: "person", account: "bob", realname: "同名用户", ambiguous: true },
    ],
  });
  const mixed = await person("DM", [201, 101]);
  expect(mixed.body).toMatchObject({ items: [{ account: "alice" }] });
  expect((await person("RM", [201, 202])).status).toBe(403);
  expect((await person("DS", [201, 202])).status).toBe(403);
  expect((await person("RM", [201, 203])).body).toMatchObject({
    code: "RULE_VIOLATION",
  });
  expect((await client.call(assignmentRequest([201, 202]))).status).toBe(403);
  fixture.upstream().fail("instanceA", "alice", reportPath, 503);
  expect(
    (await list("RM", { operation: "assign_story", kind: "story" })).body,
  ).toMatchObject({
    completeness: "partial",
    gaps: [{ source: "stories:29" }],
    items: [],
  });
  expect(writes()).toEqual([]);
});

it("B1-B 需求指派在真实确认入口重验主管范围，收尾目录限定主管和当前执行团队", async () => {
  const client = await start();
  const list = async (role: string, kind: string, extra = {}) =>
    client.send(path, {
      role,
      input: { operation: "close_stories", kind, ...extra },
    });
  expect((await list("RM", "team")).body).toMatchObject({
    items: [{ kind: "team", id: "dev", name: "合成研发组" }],
  });
  expect((await list("RM", "execution", { team: "dev" })).body).toMatchObject({
    items: [{ kind: "execution", id: 7, name: "合成研发执行" }],
  });
  expect((await list("RM", "execution", { team: "other" })).status).toBe(403);
  expect((await list("DS", "team")).status).toBe(403);
  expect((await list("DM", "execution")).status).toBe(403);
  const cleanup = (team: string, execution: string) =>
    client.call({
      role: "RM",
      tool: "close_stories",
      input: { mode: "cleanup", cleanup: { scope: { team, execution } } },
    });
  expect((await cleanup("dev", "8")).status).toBe(403);
  expect((await cleanup("other", "7")).status).toBe(403);
  const response = await client.call(assignmentRequest([201]));
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const { opId } = preparedOperationSchema.parse(response.body);
  fixture.advance(3_001);
  const row = fixture.upstream().instances.instanceA.createdStories.get(201);
  if (!row) throw new Error("缺少合成需求");
  row.module = 4;
  expect((await client.call(confirmation(opId))).status).toBe(403);
  row.module = 3;
  const next = preparedOperationSchema.parse(
    (await client.call(assignmentRequest([201]))).body,
  );
  fixture.advance(3_001);
  fixture.upstream().instances.instanceA.people[1]!.deleted = true;
  const noRecipient = await client.call(confirmation(next.opId));
  expect(noRecipient.body).toMatchObject({ code: "NOT_FOUND" });
  expect(writes()).toEqual([]);
});

it("B1-B 移交与批量拆解的已有对象均从有权目录选择", async () => {
  const client = await start();
  for (const asset of [
    "/workflow-entity-fields.js",
    "/story-batch-fields.js",
  ]) {
    const module = await client.send(asset);
    expect(module.status).toBe(200);
    expect(module.headers.get("content-type")).toContain("text/javascript");
  }
  const query = (input: object) => client.send(path, { role: "DM", input });
  const handoff = (input: object) =>
    query({ operation: "handoff_story", mode: "activate", ...input });
  const { story, createdStories } = fixture.upstream().instances.instanceA;
  createdStories.set(204, {
    ...story,
    id: 204,
    title: "已有设计",
    status: "active",
    category: "design",
  });
  expect((await handoff({ kind: "story" })).body).toMatchObject({
    items: [{ id: 101 }, { id: 201 }],
  });
  expect((await handoff({ kind: "person", storyId: 101 })).body).toMatchObject({
    items: [{ account: "alice" }],
  });
  expect((await handoff({ kind: "person", storyId: 202 })).status).toBe(403);
  const design = (input: object) =>
    query({ operation: "decompose_stories", template: "design", ...input });
  expect((await design({ kind: "story" })).body).toMatchObject({
    items: [{ id: 204 }],
  });
  expect(
    (await design({ kind: "execution", storyIds: [204] })).body,
  ).toMatchObject({
    items: [expect.objectContaining({ id: 7 })],
  });
  expect(
    (
      await design({
        kind: "person",
        storyIds: [204],
        execution: 7,
        query: "bob",
      })
    ).body,
  ).toMatchObject({
    items: [{ account: "bob" }],
  });
  expect(
    (await design({ kind: "execution", storyIds: [204, 202] })).status,
  ).toBe(403);
  expect(writes()).toEqual([]);
});
