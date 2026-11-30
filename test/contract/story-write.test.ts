import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import * as capabilities from "../../src/api/capabilities.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { writeStory } from "../../src/api/story-write.ts";
import { unlinkRequirementStory } from "../../src/api/requirement-write.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["ready", "twin", "stale", "new-mention"] as const)(
  "原生正式变更保留既有审核和颜色，拒绝孪生、旧版本时点和新增提及：%s",
  async (scenario) => {
    const oldEdited = "2027-01-15 16:00:00";
    const fetcher = vi.fn<typeof fetch>(async (_resource, request) => {
      if (request?.method === "POST")
        return Response.json({ status: "success", data: 31 });
      return Response.json({
        story: {
          id: 31,
          product: 29,
          module: 564,
          type: "story",
          status: "active",
          version: 2,
          twins: scenario === "twin" ? "32" : "",
          lastEditedDate: oldEdited,
          title: "测试需求",
          spec: "<p>原正文</p>",
          verify: "<p>原验收</p>",
          color: "#336699",
        },
        forceReview: true,
        needReview: false,
        fields: {
          reviewer: {
            default: ["test-review"],
            options: { "test-review": "测试审核人" },
          },
          color: { default: "#336699" },
          comment: { required: false },
        },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const client = createZentaoReadClient({
      baseUrl: "https://write.fixture.test/",
      account: "alice",
      token: "synthetic-change-session",
      timezone: "Asia/Shanghai",
      clock: () => 0,
      logSink: () => {},
    });
    const fields = {
      priorModule: 564,
      priorVersion: 2,
      priorEditedAt: Date.parse(
        scenario === "stale"
          ? "2027-01-15T15:59:59+08:00"
          : "2027-01-15T16:00:00+08:00",
      ),
      title: "测试需求",
      spec:
        scenario === "new-mention"
          ? "\u003cspan data-type='mention' class='mention-label' data-id='unexpected'\u003e@user\u003c/span\u003e"
          : "<p>新正文</p>",
      verify: "<p>原验收</p>",
    };
    const send = () =>
      writeStory(client, "story.change", 29, 31, fields, {
        opId: "op_00000000000000000000000001",
        instanceVersion: "22.6",
      });
    await expect(send()).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
    });
    expect(fetcher).not.toHaveBeenCalled();

    const realCheck = capabilities.assertCapabilityExecutable;
    vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
      (id, context) =>
        id === "story.change"
          ? {
              ...capabilities.getCapability(id),
              state: "verified",
              verifiedOn: "22.6",
            }
          : realCheck(id, context),
    );
    if (scenario !== "ready") {
      await expect(send()).rejects.toMatchObject({
        code: scenario === "twin" ? "ZENTAO_SCHEMA_MISMATCH" : "RULE_VIOLATION",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      return;
    }
    await expect(send()).resolves.toEqual({
      status: "accepted",
      data: { id: 31 },
    });
    const [url, post] = fetcher.mock.calls[1] ?? [];
    expect(String(url)).toBe(
      "https://write.fixture.test/api.php/v2/story/change?storyID=31",
    );
    expect(post?.method).toBe("POST");
    expect(JSON.parse(String(post?.body))).toEqual({
      title: fields.title,
      spec: fields.spec,
      verify: fields.verify,
      reviewer: ["test-review"],
      color: "#336699",
      lastEditedDate: oldEdited,
      status: "changing",
    });
  },
);

it.each([
  ["story.submitReview", "ready"],
  ["story.submitReview", "reviewer-left"],
  ["story.submitReview", "twins"],
  ["story.review", "ready"],
  ["story.review", "reviewer-left"],
  ["story.review", "date-required"],
  ["story.review", "parent"],
  ["story.review", "field-drift"],
] as const)(
  "22.6 普通需求原生审核 %s %s 的派发契约",
  async (action, scenario) => {
    const submission = action === "story.submitReview";
    const raw = {
      id: 31,
      type: "story",
      product: 29,
      module: 564,
      status: submission ? "draft" : "reviewing",
      version: 2,
      twins: scenario === "twins" ? "32" : "",
      parent: scenario === "parent" ? 32 : 0,
      changedBy: "designer",
      assignedTo: "designer",
      pri: 3,
      estimate: scenario === "field-drift" ? 5 : 4,
    };
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (init?.method === "POST") return Response.json({ result: "success" });
      const path = new URL(String(input)).pathname;
      if (path === "/api.php/v2/users")
        return Response.json({
          users: [
            {
              id: 1,
              account: "test-review",
              realname: "测试审核人",
              dept: 0,
              role: null,
              deleted: false,
            },
          ],
          total: 1,
        });
      expect(path).toBe(
        submission
          ? "/api.php/v2/story/submitReview"
          : "/api.php/v2/story/review",
      );
      if (submission)
        return Response.json({
          story: { ...raw, reviewer: [] },
          reviewers:
            scenario === "reviewer-left"
              ? { another: "另一审核人" }
              : { "test-review": "审核人" },
          needReview: "",
          actions: [],
        });
      return Response.json({
        story: raw,
        reviewers:
          scenario === "reviewer-left"
            ? { another: "" }
            : { "test-review": "" },
        isLastOne: true,
        fields: {
          result: { options: { pass: "通过", clarify: "有待明确" } },
          reviewedDate: { required: scenario === "date-required" },
          assignedTo: { default: "designer" },
          pri: { default: 3 },
          estimate: { default: raw.estimate },
        },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const client = createZentaoReadClient({
      baseUrl: "https://write.fixture.test/",
      account: "test-review",
      token: "synthetic-review-session",
      clock: () => 0,
      logSink: () => {},
    });
    const fields: Parameters<typeof writeStory>[4] = submission
      ? { reviewer: "test-review", priorAssignedTo: "designer" }
      : {
          result: "clarify",
          comment: "补充验收依据",
          assignedTo: "designer",
          pri: 3,
          estimate: 4,
          priorChanged: true,
        };
    const send = () =>
      writeStory(
        client,
        action,
        29,
        31,
        { ...fields, priorModule: 564, priorVersion: 2 },
        { instanceVersion: "22.6" },
      );
    await expect(send()).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
    });
    expect(fetcher).not.toHaveBeenCalled();
    const realCheck = capabilities.assertCapabilityExecutable;
    vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
      (id, context) =>
        id === action
          ? {
              ...capabilities.getCapability(id),
              state: "verified",
              verifiedOn: "22.6",
            }
          : realCheck(id, context),
    );
    const posts = () =>
      fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    if (scenario !== "ready") {
      await expect(send()).rejects.toMatchObject({
        code:
          scenario === "reviewer-left" && !submission
            ? "PERMISSION_DENIED"
            : ["parent", "date-required", "twins"].includes(scenario)
              ? "CAPABILITY_DISABLED"
              : "PLAN_STALE",
      });
      expect(posts()).toHaveLength(0);
      return;
    }
    await expect(send()).resolves.toEqual({
      status: "accepted",
      data: { id: 31 },
    });
    expect(posts()).toHaveLength(1);
    const [url, post] = posts()[0] ?? [];
    expect(String(url)).toContain(
      submission
        ? "/story/submitReview?storyID=31"
        : "/story/review?storyID=31",
    );
    expect(JSON.parse(String(post?.body))).toEqual(
      submission
        ? { reviewer: ["test-review"] }
        : {
            result: "clarify",
            comment: "补充验收依据",
            assignedTo: "designer",
            pri: 3,
            estimate: 4,
          },
    );
  },
);

it("原厂 22.6 两类关系解除分别使用原关联端点的单边移除参数", async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ result: "success", password: "raw-fixture-value" }),
  );
  vi.stubGlobal("fetch", fetcher);
  const client = createZentaoReadClient({
    baseUrl: "https://write.fixture.test/",
    account: "alice",
    token: "synthetic-unlink-session",
    clock: () => 0,
    logSink: () => {},
  });
  const options = {
    opId: "op_00000000000000000000000001",
    instanceVersion: "22.6",
  };
  const sr = () =>
    writeStory(
      client,
      "story.unlinkStory",
      29,
      31,
      { linkedStoryId: 32 },
      options,
    );
  const ur = () =>
    unlinkRequirementStory(client, 4878, { linkedStoryId: 32 }, options);
  for (const send of [sr, ur])
    await expect(send()).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
    });
  expect(fetcher).not.toHaveBeenCalled();

  // Test the wire shape only. The immutable registry remains unverified.
  const realCheck = capabilities.assertCapabilityExecutable;
  vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
    (id, context) =>
      id === "story.unlinkStory" || id === "requirement.unlinkStory"
        ? {
            ...capabilities.getCapability(id),
            state: "verified",
            verifiedOn: "22.6",
          }
        : realCheck(id, context),
  );
  await expect(sr()).resolves.toEqual({ status: "accepted", data: { id: 31 } });
  await expect(ur()).resolves.toEqual({ status: "accepted" });
  expect(
    fetcher.mock.calls.map(([resource, init]) => {
      const url = new URL(String(resource));
      return [
        init?.method,
        url.pathname + url.search,
        JSON.parse(String(init?.body)),
      ];
    }),
  ).toEqual([
    [
      "POST",
      "/api.php/v2/story/linkStory?storyID=31&type=remove&linkedStoryID=32",
      {},
    ],
    [
      "POST",
      "/api.php/v2/requirement/linkStory?storyID=4878&type=remove&linkedStoryID=32",
      {},
    ],
  ]);
});

it.each([
  ["story.create", "story-create.4850", 4850],
  ["story.create.design", "story-create-design.4851", 4851],
  ["story.create.feedbackBy", "story-create-feedbackBy.4852", 4852],
  ["story.assign", "story-assign.4850", 4850],
  ["story.activate", "story-activate.4850", 4850],
  ["story.edit", "story-edit.4850", 4850],
  ["story.close", "story-close.4850", 4850],
  ["story.comment", "story-comment.4850", 115916],
])("%s 按已验证回执投影", async (action, fixture, responseId) => {
  const { endpoint, status, body } = z
    .object({
      endpoint: z.string(),
      status: z.int(),
      body: z.object({
        request: z.record(z.string(), z.json()),
        response: z.record(z.string(), z.json()),
      }),
    })
    .parse(
      JSON.parse(
        readFileSync(
          new URL(
            `../fixtures/zentao-22.6/writes/${fixture}.json`,
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
  const writes: string[] = [];
  const secret = "raw-response-password";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      expect(url.origin).toBe("https://write.fixture.test");
      if (url.pathname.endsWith("/tokens"))
        return Response.json({ token: "fixture-session" }, { status: 201 });
      writes.push(`${init?.method} ${url.pathname}${url.search}`);
      expect(JSON.parse(String(init?.body))).toEqual(body.request);
      return Response.json({ ...body.response, password: secret }, { status });
    }),
  );
  const client = createZentaoReadClient({
    baseUrl: "https://write.fixture.test",
    account: "alice",
    password: "offline-password",
    clock: () => 0,
    logSink: () => undefined,
  });
  const result = await writeStory(
    client,
    action,
    29,
    action.startsWith("story.create") ? undefined : 4850,
    body.request,
  );
  expect(writes).toEqual([endpoint]);
  expect(result).toEqual({ status: "accepted", data: { id: responseId } });
  assertNoSensitiveData(result, [secret]);
});

it("创建回执没有 ID 且只有提示时标记结果不明", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request) => {
      const url = new URL(String(request));
      expect(url.origin).toBe("https://write.fixture.test");
      if (url.pathname.endsWith("/tokens"))
        return Response.json({ token: "fixture-session" }, { status: 201 });
      return Response.json({ message: "保存成功" });
    }),
  );
  const client = createZentaoReadClient({
    baseUrl: "https://write.fixture.test",
    account: "alice",
    password: "offline-password",
    clock: () => 0,
    logSink: () => undefined,
  });
  await expect(
    writeStory(client, "story.create", 29, undefined, {
      product: 29,
      module: 1,
      modules: [1],
      title: "需求",
      category: "feature",
      spec: "说明",
      verify: "验收",
      assignedTo: "alice",
      reviewer: [],
      status: "draft",
    }),
  ).resolves.toMatchObject({ status: "unknown" });
});

it("writeStory 对实例版本漂移与 failed/error 回执进行拦截", async () => {
  const fetcher = vi.fn<typeof fetch>(async (request) => {
    const url = new URL(String(request));
    if (url.pathname.endsWith("/tokens"))
      return Response.json({ token: "fixture-session" }, { status: 201 });
    return Response.json({ status: "failed", id: 99 });
  });
  vi.stubGlobal("fetch", fetcher);
  const client = createZentaoReadClient({
    baseUrl: "https://write.fixture.test",
    account: "alice",
    password: "offline-password",
    clock: () => 0,
    logSink: () => undefined,
  });
  const fields = {
    product: 29,
    module: 1,
    modules: [1],
    title: "需求",
    category: "feature",
    spec: "说明",
    verify: "验收",
    assignedTo: "alice",
    reviewer: [],
    status: "draft",
  };
  await expect(
    writeStory(client, "story.create", 29, undefined, fields, {
      instanceVersion: "22.7",
    }),
  ).rejects.toMatchObject({ code: "CAPABILITY_UNVERIFIED" });
  expect(fetcher).not.toHaveBeenCalled();

  await expect(
    writeStory(client, "story.create", 29, undefined, fields, {
      opId: "op_01J9Z000000000000000000000",
      instanceVersion: "22.6",
    }),
  ).rejects.toMatchObject({ code: "ZENTAO_BUSINESS_ERROR" });

  fetcher.mockImplementationOnce(async () =>
    Response.json({ status: "error", id: 99 }),
  );
  await expect(
    writeStory(client, "story.create", 29, undefined, fields, {
      opId: "op_01J9Z000000000000000000000",
      instanceVersion: "22.6",
    }),
  ).rejects.toMatchObject({ code: "ZENTAO_BUSINESS_ERROR" });
});
