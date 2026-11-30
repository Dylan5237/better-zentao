import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { operationResultSchema } from "../../src/contracts/operation.ts";
import { createStoryOutputSchema } from "../../src/contracts/tools/create_story.ts";
import {
  browser,
  confirmation,
  login,
  tokenPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture({ lifecycle: true });

it("Issue #12 已确认提需仅供该账号在原实例回读自己的 L3 计划", async () => {
  const config = JSON.stringify({
    roles: { DM: ["alice", "bob"], PM: ["bob"] },
    products: { 29: { name: "合成产品", state: "runtime", projects: [6] } },
    modules: { "29:3": { name: "模块", devLead: "bob", team: "dev" } },
    teams: {
      dev: {
        name: "合成研发组",
        lead: "bob",
        members: ["alice"],
        executionKinds: ["dev"],
      },
    },
  });
  await Promise.all(
    (["instanceA", "instanceB"] as const).map((instance) =>
      writeFile(fixture.teamPath(instance), config),
    ),
  );
  const server = await fixture.start({ readOnly: false });
  const creator = browser(server);
  const other = browser(server);
  const otherInstance = browser(server);
  await Promise.all([
    login(creator, "instanceA", "alice"),
    login(other, "instanceA", "bob"),
    login(otherInstance, "instanceB", "alice"),
  ]);
  const history = (client: typeof creator, storyId: number, role = "DM") =>
    client.send("/api/lifecycle/story/history", { role, input: { storyId } });

  // Same native opener but no confirmed intake evidence.
  expect((await history(creator, 101)).status).toBe(403);
  const title = "合成常规提需";
  const preview = await creator.call({
    role: "DM",
    tool: "create_story",
    input: {
      product: 29,
      module: 3,
      title,
      category: "feature",
      spec: { background: "合成背景", scope: "合成范围" },
      verify: "合成验收",
    },
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const { opId, level } = createStoryOutputSchema.parse(preview.body);
  expect(level).toBe("W2");
  expect((await history(creator, 101)).status).toBe(403);
  fixture.advance(3_001);
  const result = await creator.call({ ...confirmation(opId), role: "DM" });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const receipt = operationResultSchema.parse(result.body);
  expect(receipt).toMatchObject({
    status: "confirmed",
    created: [{ id: 201, type: "story" }],
    steps: [
      { action: "story.create", state: "done" },
      { action: "story.edit", state: "done" },
    ],
  });

  const { instanceA, instanceB } = fixture.upstream().instances;
  const live = instanceA.createdStories.get(201);
  if (!live) throw new Error("未创建合成需求。");
  instanceB.createdStories.set(201, { ...live });

  const detail = await history(creator, 201);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  expect(detail.body).toEqual({
    access: "created",
    id: 201,
    title,
    nativeStatus: "draft",
    plan: [81],
    actions: [],
    completeness: "complete",
    gaps: [],
    untrusted: true,
  });

  live.plan = "99";
  expect((await history(creator, 201)).body).toMatchObject({ plan: [99] });
  live.plan = "";
  expect((await history(creator, 201)).body).toMatchObject({
    plan: [],
    completeness: "complete",
  });
  delete live.plan;
  expect((await history(creator, 201)).body).toMatchObject({
    plan: null,
    completeness: "partial",
    gaps: [{ source: "story:201:plan" }],
  });
  live.openedBy = "bob";
  expect((await history(creator, 201)).status).toBe(403);
  live.openedBy = "alice";
  expect((await history(other, 201)).status).toBe(403);
  expect((await history(otherInstance, 201)).status).toBe(403);
  expect((await history(other, 201, "PM")).body).toMatchObject({
    history: [{ comment: "管理历史中的合成内容" }],
    links: [{ id: 102, type: "story" }],
  });
  for (const [action, input] of [
    ["comment", { storyId: 201, comment: "尝试越权维护" }],
    ["edit", { storyId: 201, plan: 81 }],
    ["candidates", { storyId: 201, kind: "plan" }],
  ] as const)
    expect(
      (
        await creator.send("/api/lifecycle/story/" + action, {
          role: "DM",
          input,
        })
      ).status,
    ).toBe(403);
  expect(
    fixture
      .upstream()
      .requests.filter(
        ({ method, path }) => method !== "GET" && path !== tokenPath,
      ),
  ).toEqual([
    expect.objectContaining({
      account: "alice",
      instanceId: "instanceA",
      path: "/api.php/v2/stories",
      method: "POST",
    }),
    expect.objectContaining({
      account: "alice",
      instanceId: "instanceA",
      path: "/api.php/v1/stories/201",
      method: "PUT",
    }),
  ]);
});
