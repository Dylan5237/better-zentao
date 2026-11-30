import { afterEach, describe, expect, it, vi } from "vitest";
import * as capabilities from "../../src/api/capabilities.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { storyLifecycleContracts } from "../../src/contracts/lifecycle/story-lifecycle.ts";
import {
  operationPlanSchema,
  type OperationStep,
} from "../../src/contracts/operation.ts";
import { storySubmitReviewStatus } from "../../src/domain/story-lifecycle.ts";
import { StoryLifecycleService } from "../../src/services/story-lifecycle.ts";
import { createZentaoGateway } from "../../src/services/zentao-gateway.ts";
import { lifecycleHarness, spec } from "./lifecycle-harness.ts";

const error = (code: string) => expect.objectContaining({ code });
const candidates = [
  "story.submitReview",
  "story.review",
  "story.unlinkStory",
  "requirement.unlinkStory",
] as const;
const common = {
  product: 42,
  module: 2,
  title: "需求",
  spec,
  category: "feature" as const,
};
const stories = [
  {
    ...common,
    id: 31,
    status: "draft",
    assignedTo: "design",
    reviewerCandidates: ["manager", "design", "other"],
    version: 3,
    plan: [22],
    linkStories: [32, 33],
    linkRequirements: [34],
  },
  { ...common, id: 32, status: "active", linkStories: [31] },
  {
    ...common,
    id: 33,
    status: "active",
    linkStories: [31],
    linkRequirements: [34],
  },
  { ...common, id: 35, status: "active" },
];
const requirements = [
  { ...common, id: 34, status: "active", linkStories: [31, 33] },
];

function memory(
  overrides: NonNullable<Parameters<typeof lifecycleHarness>[2]> = {},
) {
  const h = lifecycleHarness("memory", "manager", {
    stories,
    requirements,
    capabilities: candidates.map((id) => ({ id, state: "verified" })),
    ...overrides,
  });
  const service = new StoryLifecycleService({
    ...h,
    role: "DM",
    channel: "gui",
  });
  return {
    ...h,
    service,
    confirm: (opId: string) => {
      h.advance();
      return service.confirm({ opId, previewAck: true });
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function nativeWorkflow() {
  const original = capabilities.assertCapabilityExecutable;
  vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
    (id, options) => {
      const capability = capabilities.getCapability(id);
      return capability &&
        (id === "story.submitReview" || id === "story.review")
        ? { ...capability, state: "verified" }
        : original(id, options);
    },
  );
  const h = lifecycleHarness("zentao", "manager");
  const service = new StoryLifecycleService({
    ...h,
    role: "DM",
    channel: "gui",
  });
  return { ...h, service };
}

it("B-03 送审回读估算漂移时留待核对，恢复只回读", async () => {
  const h = nativeWorkflow();
  const { opId } = await h.service.submitReview({ storyId: 31 });
  h.patchNativeStoryWrite({ estimate: 0 });
  h.advance();
  const query = { opId, previewAck: true };
  const receipt = await h.service.confirm(query);
  expect(receipt).toMatchObject({
    status: "unknown",
    steps: [{ state: "unknown", zentaoId: 31 }],
  });
  await expect(h.service.confirm({ ...query, resume: true })).resolves.toEqual(
    receipt,
  );
  expect(h.writes()).toBe(1);
});

it.each([
  ["pass", {}, "active", "confirmed"],
  ["clarify", {}, "draft", "confirmed"],
  ["pass", { module: 4 }, "active", "unknown"],
  ["pass", { spec: "" }, "active", "unknown"],
] as const)(
  "B-03 原生审核按已存事实核对 %s %j",
  async (result, patch, nativeStatus, status) => {
    const h = nativeWorkflow();
    h.updateNativeStory({
      status: "reviewing",
      reviewer: ["manager"],
      stage: "planned",
    });
    const { opId } = await h.service.review({
      storyId: 31,
      result,
      comment: "人工审核意见",
    });
    if (Object.keys(patch).length) h.setReviewHistoryExtra(result);
    h.patchNativeStoryWrite(patch);
    h.advance();
    await expect(
      h.service.confirm({ opId, previewAck: true }),
    ).resolves.toMatchObject({ status });
    expect((await h.provider.getStoryDetailV2(31)).story.status).toBe(
      nativeStatus,
    );
    expect(h.writes()).toBe(1);
  },
);

it("B-03 送审前审核人从原生目录撤销后返回未执行，恢复旧预览零写入", async () => {
  const h = nativeWorkflow();
  const { opId } = await h.service.submitReview({ storyId: 31 });
  h.updateNativeReviewers({});
  h.advance();
  const query = { opId, previewAck: true };
  const receipt = await h.service.confirm(query);
  expect(receipt).toMatchObject({
    status: "not_executed",
    steps: [
      {
        state: "skipped",
        error: expect.stringMatching(/审核人资格.*重新预检/u),
      },
    ],
  });
  expect((await h.provider.getStoryDetailV2(31)).story.status).toBe("draft");
  h.updateNativeReviewers({ manager: "主管" });
  await expect(h.service.confirm({ ...query, resume: true })).resolves.toEqual(
    receipt,
  );
  expect(h.writes()).toBe(0);

  const fresh = await h.service.submitReview({ storyId: 31 });
  h.advance();
  await expect(
    h.service.confirm({ ...query, opId: fresh.opId }),
  ).resolves.toMatchObject({ status: "confirmed" });
  expect(h.writes()).toBe(1);
});

describe("B-01 送审和解除关系的内部契约", () => {
  it("从草稿发起送审，参数不接受审核结论、指派或状态", () => {
    expect(storySubmitReviewStatus("draft")).toBe("reviewing");
    for (const status of ["reviewing", "active", "changing", "closed", "other"])
      expect(() => storySubmitReviewStatus(status)).toThrow(
        error("RULE_VIOLATION"),
      );
    expect(
      storyLifecycleContracts.story_submit_review.parse({ storyId: 31 }),
    ).toEqual({ storyId: 31 });
    expect(
      storyLifecycleContracts.story_submit_review.parse({
        storyId: 31,
        reviewer: "manager",
      }),
    ).toEqual({ storyId: 31, reviewer: "manager" });
    for (const extra of [
      { status: "active" },
      { result: "pass" },
      { reviewer: ["manager"] },
    ])
      expect(
        storyLifecycleContracts.story_submit_review.safeParse({
          storyId: 31,
          ...extra,
        }).success,
      ).toBe(false);
  });

  it("仅接受双方明确的单条 SR 或 UR 关系", () => {
    const unlink = storyLifecycleContracts.story_unlink;
    expect(
      unlink.parse({ storyId: 31, kind: "requirement", targetId: 34 }),
    ).toEqual({ storyId: 31, kind: "requirement", targetId: 34 });
    for (const value of [
      { storyId: 31, kind: "story", targetId: 31 },
      { storyId: 31, kind: "story", targetId: [32, 33] },
      { storyId: 31, kind: "task", targetId: 32 },
      { storyId: 31, kind: "story", targetId: 32, all: true },
    ])
      expect(unlink.safeParse(value).success).toBe(false);
  });
});

it.each(["zentao", "memory"] as const)(
  "B-02 %s 默认拒绝未验证的送审和解除，底座直接调用也发出零写入",
  async (backend) => {
    const h = lifecycleHarness(backend, "manager");
    const service = new StoryLifecycleService({
      ...h,
      role: "DM",
      channel: "gui",
    });
    const gateway = h.provider.createOperationGateway({
      account: "manager",
      storyRoles: h.store.storyRoles,
      instanceVersion: "22.6",
      channel: "mcp",
    });
    await expect(service.submitReview({ storyId: 31 })).rejects.toMatchObject(
      error("CAPABILITY_UNVERIFIED"),
    );
    for (const kind of ["story", "requirement"])
      await expect(
        service.unlink({ storyId: 31, kind, targetId: 32 }),
      ).rejects.toMatchObject(error("CAPABILITY_UNVERIFIED"));
    for (const action of candidates) {
      const step: OperationStep = {
        action,
        type: action.startsWith("requirement.") ? "requirement" : "story",
        id: 31,
        product: 42,
        fields: {},
      };
      await expect(
        gateway.write({
          opId: "op_00000000000000000000000001",
          seq: 1,
          step,
          id: step.id,
          lifecycle: true,
        }),
      ).rejects.toMatchObject(error("CAPABILITY_UNVERIFIED"));
    }
    expect(h.writes()).toBe(0);
  },
);

it("普通流程从原生目录与需求范围取交集，多个合法审核人须显式选择", async () => {
  const h = memory({
    stories: [
      {
        ...stories[0],
        id: 31,
        product: 42,
        module: 2,
        title: "需求",
        assignedTo: "design",
        version: 1,
        pri: 3,
        reviewerCandidates: ["manager", "pm", "design", "other"],
      },
    ],
  });
  const listing = await h.service.candidates({ storyId: 31, kind: "reviewer" });
  expect(
    listing.items.map((item) => "account" in item && item.account).sort(),
  ).toEqual(["manager", "pm"]);
  await expect(h.service.submitReview({ storyId: 31 })).rejects.toMatchObject(
    error("MISSING_REQUIRED"),
  );
  await expect(
    h.service.submitReview({ storyId: 31, reviewer: "design" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  const plan = await h.service.submitReview({ storyId: 31, reviewer: "pm" });
  await expect(h.confirm(plan.opId)).resolves.toMatchObject({
    status: "confirmed",
  });
  expect((await h.provider.getStoryDetailV2(31)).reviewers).toEqual(["pm"]);
  await expect(
    h.service.review({ storyId: 31, result: "pass", comment: "已核对" }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(1);
});

it.each([
  [1, null, "draft"],
  [3, "design", "changing"],
] as const)(
  "审核由唯一待审人录入，原生澄清状态按既有变更证据归约：%s",
  async (version, changedBy, status) => {
    const h = memory({
      stories: [
        {
          ...common,
          id: 31,
          status: "reviewing",
          assignedTo: "design",
          pri: 2,
          estimate: 4,
          version,
          changedBy,
          reviewers: ["manager"],
        },
      ],
    });
    await expect(
      h.service.review({ storyId: 31, result: "reject", comment: "不接受" }),
    ).rejects.toMatchObject(error("CAPABILITY_DISABLED"));
    const plan = await h.service.review({
      storyId: 31,
      result: "clarify",
      comment: "补充依据",
    });
    await expect(h.confirm(plan.opId)).resolves.toMatchObject({
      status: "confirmed",
    });
    expect((await h.provider.getStoryDetailV2(31)).story).toMatchObject({
      status,
      assignedTo: "design",
      pri: 2,
      estimate: 4,
    });
    expect(h.writes()).toBe(1);
  },
);

it("B-03 Memory 送审需要人工确认，保留指派、版本、计划和正文", async () => {
  const h = memory();
  const request = { storyId: 31 };
  const before = (await h.provider.getStoryDetailV2(31)).story;
  await expect(
    new StoryLifecycleService({ ...h, role: "DM", channel: "ai" }).submitReview(
      request,
    ),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  const plan = await h.service.submitReview(request);
  expect(plan).toMatchObject({
    level: "W2",
    preview: { steps: [{ action: "story.submitReview" }] },
  });
  await expect(h.service.confirm({ opId: plan.opId })).rejects.toMatchObject(
    error("PREVIEW_REQUIRED"),
  );
  expect(h.writes()).toBe(0);
  await expect(h.confirm(plan.opId)).resolves.toMatchObject({
    status: "confirmed",
  });
  const detail = await h.provider.getStoryDetailV2(31);
  expect(detail.story).toEqual({ ...before, status: "reviewing" });
  expect(detail.actions).toEqual([
    expect.objectContaining({
      actor: "manager",
      history: [{ field: "status", old: "draft", new: "reviewing" }],
    }),
  ]);
  expect(detail.actions[0]?.reviewResult).toBeUndefined();
  await expect(h.service.submitReview(request)).rejects.toMatchObject(
    error("RULE_VIOLATION"),
  );
  expect(h.writes()).toBe(1);
});

it("B-03 Memory 仅解除明确的双向关系并保留两端其他边", async () => {
  const h = memory();
  const req = (kind: "story" | "requirement", targetId: number) => ({
    storyId: 31,
    kind,
    targetId,
  });
  const sr = await h.service.unlink(req("story", 32));
  expect(sr).toMatchObject({
    level: "W2",
    preview: { steps: [{ action: "story.unlinkStory", target: "story #31" }] },
  });
  expect(h.writes()).toBe(0);
  await expect(h.confirm(sr.opId)).resolves.toMatchObject({
    status: "confirmed",
  });
  expect((await h.provider.getStoryDetailV2(31)).story).toMatchObject({
    linkStories: [33],
    linkRequirements: [34],
  });
  expect((await h.provider.getStoryDetailV2(32)).story.linkStories).toEqual([]);
  const ur = await h.service.unlink(req("requirement", 34));
  expect(ur.preview.steps).toMatchObject([
    { action: "requirement.unlinkStory", target: "requirement #34" },
  ]);
  await expect(h.confirm(ur.opId)).resolves.toMatchObject({
    status: "confirmed",
  });
  expect((await h.provider.getStoryDetailV2(31)).story).toMatchObject({
    linkStories: [33],
    linkRequirements: [],
  });
  expect((await h.provider.getRequirementDetail(34)).story.linkStories).toEqual(
    [33],
  );
  await expect(h.service.unlink(req("story", 32))).rejects.toMatchObject(
    error("RULE_VIOLATION"),
  );
  expect(
    (await h.provider.getStoryDetailV2(33)).story.linkRequirements,
  ).toEqual([34]);
  expect(h.writes()).toBe(2);
});

it("B-02 送审限受管设计主管，AI 不能发起解除", async () => {
  for (const [account, role] of [
    ["design", "DS"],
    ["pm", "PM"],
  ] as const) {
    const h = lifecycleHarness("memory", account, {
      capabilities: [{ id: "story.submitReview", state: "verified" }],
    });
    await expect(
      new StoryLifecycleService({ ...h, role, channel: "gui" }).submitReview({
        storyId: 31,
      }),
    ).rejects.toMatchObject(error("PERMISSION_DENIED"));
    expect(h.writes()).toBe(0);
  }
  const h = memory();
  const ai = new StoryLifecycleService({ ...h, role: "DM", channel: "ai" });
  await expect(
    ai.unlink({ storyId: 31, kind: "story", targetId: 32 }),
  ).rejects.toMatchObject(error("PERMISSION_DENIED"));
  expect(h.writes()).toBe(0);
});

it("B-02 单边关系、跨产品和无法确认的同产品范围均拒绝解除", async () => {
  const h = memory({
    stories: [
      { ...common, id: 31, linkStories: [32, 33, 35] },
      { ...common, id: 32, linkStories: [] },
      { ...common, id: 33, product: 43, linkStories: [31] },
      { ...common, id: 35, module: 9, linkStories: [31] },
    ],
  });
  for (const [targetId, code] of [
    [32, "RULE_VIOLATION"],
    [33, "NOT_FOUND"],
    [35, "PERMISSION_DENIED"],
  ] as const)
    await expect(
      h.service.unlink({ storyId: 31, kind: "story", targetId }),
    ).rejects.toMatchObject(error(code));
  expect(h.writes()).toBe(0);
});

it("B-03 预览后任意一端的关联变化会阻止旧预览派发", async () => {
  const h = memory();
  const stale = await h.service.unlink({
    storyId: 31,
    kind: "story",
    targetId: 32,
  });
  const link = await h.service.link({
    storyId: 32,
    kind: "story",
    targetId: 35,
  });
  await expect(h.confirm(link.opId)).resolves.toMatchObject({
    status: "confirmed",
  });
  await expect(h.confirm(stale.opId)).resolves.toMatchObject({
    status: "failed",
  });
  expect((await h.provider.getStoryDetailV2(32)).story.linkStories).toEqual([
    31, 35,
  ]);
  expect(h.writes()).toBe(1);
});

it("B-03 解除缺少回读证据时处于 unknown，恢复只核对且不重发", async () => {
  const h = memory({
    writeFaults: {
      "story.unlinkStory": [{ kind: "readbackMismatch" }],
    },
  });
  const plan = await h.service.unlink({
    storyId: 31,
    kind: "story",
    targetId: 32,
  });
  await expect(h.confirm(plan.opId)).resolves.toMatchObject({
    status: "unknown",
  });
  await expect(
    h.service.confirm({ opId: plan.opId, previewAck: true, resume: true }),
  ).resolves.toMatchObject({ status: "unknown" });
  expect((await h.provider.getStoryDetailV2(31)).story.linkStories).toContain(
    32,
  );
  expect(h.writes()).toBe(0);
});

function storedStep(h: ReturnType<typeof memory>, opId: string) {
  const stored = JSON.parse(h.store.operations.get(opId).planJson) as {
    plan: unknown;
  };
  const [step] = operationPlanSchema.parse(stored.plan).steps;
  if (step === undefined) throw new Error("测试计划缺少操作步骤。");
  return step;
}

function readbackGateway() {
  const details = new Map<
    number,
    {
      story: Record<string, unknown>;
      actions?: unknown[];
      relations?: unknown[];
    }
  >();
  const upstream = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const id = Number(url.searchParams.get("storyID"));
      const detail = details.get(id);
      const expectedPath =
        detail?.story.type === "requirement"
          ? "/api.php/v2/requirement/view"
          : "/api.php/v2/story/view";
      if (
        !detail ||
        (init?.method ?? "GET") !== "GET" ||
        url.pathname !== expectedPath
      )
        return Response.json({}, { status: 404 });
      return Response.json({ relations: [], ...detail });
    },
  );
  vi.stubGlobal("fetch", upstream);
  const client = createZentaoReadClient({
    baseUrl: "https://lifecycle.fixture.test/",
    account: "manager",
    token: "synthetic-readback-token",
    clock: () => Date.UTC(2026, 10, 24, 4),
    logSink: () => {},
  });
  return {
    details,
    gateway: createZentaoGateway({
      client,
      account: "manager",
      storyRoles: { get: () => ({}) },
      instanceVersion: "22.6",
    }),
    assertReadOnly: () => {
      expect(upstream).toHaveBeenCalled();
      expect(
        upstream.mock.calls.every(
          ([, init]) => (init?.method ?? "GET") === "GET",
        ),
      ).toBe(true);
    },
  };
}

it.each([
  {
    kind: "story",
    sourceId: 31,
    targetId: 32,
    keptStory: "33",
    keptRequirement: "34",
    reverseStory: "31",
    reverseRequirement: "",
    remainingPeer: "",
  },
  {
    kind: "requirement",
    sourceId: 34,
    targetId: 31,
    keptStory: "33",
    keptRequirement: "",
    reverseStory: "32,33",
    reverseRequirement: "34",
    remainingPeer: "32,33",
  },
] as const)(
  "B-03 禅道适配器回读 $kind 时要求双向消失且其他关系不变",
  async ({
    kind,
    sourceId,
    targetId,
    keptStory,
    keptRequirement,
    reverseStory,
    reverseRequirement,
    remainingPeer,
  }) => {
    const h = memory();
    const { opId } = await h.service.unlink({
      storyId: 31,
      kind,
      targetId: kind === "story" ? 32 : 34,
    });
    const step = storedStep(h, opId);
    const { details, gateway, assertReadOnly } = readbackGateway();
    const source = {
      ...common,
      id: sourceId,
      type: kind,
      status: "active",
      linkStories: keptStory,
      linkRequirements: keptRequirement,
    };
    const target = {
      ...common,
      id: targetId,
      type: "story",
      status: "active",
      linkStories: reverseStory,
      linkRequirements: reverseRequirement,
    };
    details.set(sourceId, { story: source });
    details.set(targetId, { story: target });
    const readback = () =>
      gateway.readback({
        opId,
        seq: 1,
        step,
        id: sourceId,
        zentaoId: sourceId,
        lifecycle: true,
      });

    expect(await readback()).toEqual({ verified: false });
    details.set(targetId, {
      story: {
        ...target,
        linkStories: remainingPeer,
        linkRequirements: undefined,
      },
    });
    expect(await readback()).toEqual({ verified: false });
    details.set(targetId, {
      story: { ...target, linkStories: remainingPeer, linkRequirements: "" },
    });
    details.set(sourceId, { story: { ...source, linkStories: "" } });
    expect(await readback()).toEqual({ verified: false });
    details.set(sourceId, { story: source, relations: [{ id: targetId }] });
    expect(await readback()).toEqual({ verified: false });
    details.set(sourceId, { story: source });
    expect(await readback()).toMatchObject({
      verified: true,
      snapshot: { id: sourceId, type: kind },
      relatedSnapshot: { id: targetId, type: "story" },
    });
    assertReadOnly();
  },
);

it("B-03 禅道适配器只有读到本人新增的草稿送审状态记录才接受回读", async () => {
  const h = memory();
  const { opId } = await h.service.submitReview({ storyId: 31 });
  const step = storedStep(h, opId);
  const { details, gateway, assertReadOnly } = readbackGateway();
  const story = {
    ...common,
    id: 31,
    type: "story",
    status: "reviewing",
    version: 3,
    assignedTo: "design",
    openedBy: "manager",
    plan: "22",
    pri: null,
    keywords: null,
    feedbackBy: null,
    linkStories: "32,33",
    linkRequirements: "34",
    reviewer: ["manager"],
  };
  const action = {
    id: 50,
    actor: "manager",
    action: "submitReview",
    date: "2026-11-24 12:00:00",
    history: [{ field: "status", old: "draft", new: "reviewing" }],
  };
  const readback = () =>
    gateway.readback({
      opId,
      seq: 1,
      step,
      id: 31,
      zentaoId: 31,
      actionId: action.id,
      attemptedAt: h.clock(),
      lifecycle: true,
    });
  details.set(31, { story, actions: [] });
  expect(await readback()).toEqual({ verified: false });
  details.set(31, { story, actions: [{ ...action, actor: "other" }] });
  expect(await readback()).toEqual({ verified: false });
  details.set(31, {
    story: { ...story, reviewer: ["other"] },
    actions: [action],
  });
  expect(await readback()).toEqual({ verified: false });
  details.set(31, { story, actions: [action] });
  expect(await readback()).toMatchObject({
    verified: true,
    snapshot: { id: 31 },
  });
  assertReadOnly();
});
