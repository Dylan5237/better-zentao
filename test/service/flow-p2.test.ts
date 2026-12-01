import { afterEach, expect, it, vi } from "vitest";
import { assertCapabilityExecutable } from "../../src/api/capabilities.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { writeStory } from "../../src/api/story-write.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { BztError } from "../../src/core/errors.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { DirectoryService } from "../../src/services/directory.ts";
import { FlowService } from "../../src/services/flow.ts";
import { writeStoryRoleEvidence } from "../../src/services/portal-story-scope.ts";
import {
  OperationExecutor,
  type OperationGateway,
} from "../../src/services/operation.ts";
import { mockReadClient } from "../contract/read-fixture.ts";

const baseUrl = "https://zentao.fixture.test/zentao/";
const alice = {
  id: 1,
  account: "alice",
  realname: "设计甲",
  role: "po",
  dept: 0,
  deleted: false,
};
const bob = { ...alice, id: 2, account: "bob", realname: "研发甲" };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function task(
  id: number,
  story: number,
  name: string,
  status: string,
  extra = {},
) {
  return {
    id,
    story,
    name,
    status,
    execution: 7,
    product: 29,
    parent: 0,
    isParent: false,
    type: "devel",
    mode: "",
    estStarted: null,
    deadline: null,
    estimate: 0,
    consumed: 0,
    left: 0,
    openedDate: "2026-08-01 10:00:00",
    ...extra,
  };
}

function setup(
  options: {
    design?: boolean;
    closed?: boolean;
    review?: string;
    scope?: string;
    disabled?: boolean;
    version?: string;
    pm?: boolean;
    onlyOrphan?: boolean;
    taskListTruncated?: boolean;
    rollover?: boolean;
    localAccount?: string;
    disabledCapabilities?: string[];
    acl?: boolean;
    openedBy?: string;
    noMaintainer?: boolean;
    keywords?: string;
    taskState?: { status: string };
    assignTo?: string;
    aliceRole?: string;
    completeLeafTasks?: boolean;
    simulatedDone?: boolean;
    unknownModule?: boolean;
    feedbackBy?: string;
    rm?: string[];
    moduleTeam?: "be" | "design" | "none";
    moduleDevLead?: string | null;
  } = {},
) {
  let now = Date.UTC(2026, options.rollover ? 11 : 10, 25);
  const clock = () => now;
  const moduleTeam =
    options.moduleTeam === "none"
      ? undefined
      : (options.moduleTeam ?? (options.acl ? "be" : undefined));
  const config = teamConfigSchema.parse({
    roles: options.acl
      ? {
          DS: ["alice"],
          DM: ["alice"],
          RM: options.rm ?? ["alice", "bob"],
          PM: ["alice"],
          PJ: ["alice"],
          FB: ["alice"],
          RD: ["alice", "bob"],
          QA_LEAD: ["alice"],
        }
      : {
          ...(options.design && { DM: ["alice"] }),
          RM: options.rm ?? ["bob"],
          PM: options.pm ? ["alice"] : [],
        },
    products: { 29: { name: "产品", state: "runtime" } },
    ...(options.acl && {
      teams: {
        design: { name: "设计", lead: "alice", members: ["designer"] },
        be: { name: "后端", lead: "bob", members: [] },
      },
    }),
    modules: {
      "29:3": {
        name: "模块",
        designLead: options.noMaintainer ? undefined : "alice",
        devLead:
          options.moduleDevLead === null
            ? undefined
            : (options.moduleDevLead ?? "bob"),
        ...(moduleTeam && { team: moduleTeam }),
      },
    },
    write: {
      disableCapabilities:
        options.disabledCapabilities ??
        (options.disabled ? ["story.activate"] : []),
    },
  });
  const store = openLocalStore({
    baseUrl,
    account: options.localAccount ?? "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());
  const status = options.closed
    ? "closed"
    : options.design
      ? "active"
      : "draft";
  const tasks = options.onlyOrphan
    ? [task(13, 0, "无归属", "wait")]
    : [
        task(11, 9, "【评审】核对", options.review ?? "done"),
        task(
          12,
          9,
          "【传递】移交",
          options.completeLeafTasks ? "done" : "wait",
        ),
        task(13, 0, "无归属", "wait"),
        task(14, 9, "【研发】父任务", "done", { isParent: true }),
        task(15, 0, "【研发】子任务", "done", { parent: 14 }),
      ];
  const plan = { product: 29, status: "wait", deleted: false };
  let createdStory: Record<string, unknown> | undefined;
  const { client } = mockReadClient((url) => {
    switch (url.pathname.split("api.php")[1]) {
      case "/v1/user":
        return Response.json({ profile: alice });
      case "/v2/users":
        return Response.json({
          users: [
            { ...alice, role: options.aliceRole ?? alice.role },
            { ...bob, ...(options.acl && { role: "dev" }) },
            { ...alice, id: 3, account: "deleted", deleted: true },
          ],
          total: 3,
        });
      case "/v1/products":
        return Response.json({
          products: [
            {
              id: 29,
              name: "产品",
              status: "normal",
              type: "normal",
              deleted: false,
            },
          ],
          total: 1,
        });
      case "/v1/products/29":
        return Response.json({
          id: 29,
          moduleOptionMenu: [{ id: 3, name: "/模块" }],
        });
      case "/v1/products/29/plans":
        return Response.json({
          plans: [
            {
              ...plan,
              id: 20,
              parent: 10,
              title: "原计划",
              begin: options.rollover ? "2026-12-01" : "2026-11-01",
              end: options.rollover ? "2026-12-31" : "2026-11-30",
            },
            {
              ...plan,
              id: 21,
              parent: 10,
              title: options.rollover
                ? "【alice】模块-2027年01月"
                : "【alice】模块-2026年12月",
              begin: options.rollover ? "2027-01-01" : "2026-12-01",
              end: options.rollover ? "2027-01-31" : "2026-12-31",
            },
          ],
          total: 2,
        });
      case "/v1/executions":
        return Response.json({
          executions: [
            {
              id: 7,
              name: "研发执行",
              project: 1,
              type: "sprint",
              status: "doing",
              begin: "2026-08-01",
              end: "2026-08-31",
            },
          ],
          total: 1,
        });
      case "/v1/executions/7/tasks":
        return Response.json({
          tasks: tasks.map((row) =>
            row.id === 12 ? { ...row, ...options.taskState } : row,
          ),
          total: tasks.length + Number(options.taskListTruncated ?? false),
        });
      case "/v1/stories/99":
        return createdStory
          ? Response.json(createdStory)
          : new Response(null, { status: 404 });
      case "/v1/stories/9":
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: options.unknownModule ? 4 : 3,
          title: "设计说明",
          status,
          category: options.design ? "design" : "feature",
          openedBy: options.openedBy ?? "alice",
          assignedTo: options.assignTo ?? "alice",
          keywords: options.keywords,
          feedbackBy: options.feedbackBy,
          spec:
            options.scope ??
            "<h3>本次实现范围</h3><ul><li>支持列表</li></ul><h3>设计文档</h3><p>章节：列表</p>",
          verify: "核对列表",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const write = vi.fn<OperationGateway["write"]>(async ({ id, step }) => {
    if (step.action === "story.create")
      createdStory = {
        id: 99,
        type: "story",
        product: step.product,
        module: step.fields.module?.value,
        title: step.fields.title?.value,
        status: "draft",
        category: "feature",
        openedBy: "alice",
      };
    return { id: id ?? 99 };
  });
  const readback = vi.fn<OperationGateway["readback"]>(async () => ({
    verified: true,
  }));
  const liveOptions = {
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: options.version,
    gateway: {
      write,
      readTarget: async (target) => ({
        ...target,
        status,
        maintainer: "alice",
      }),
      readback,
      reverseLookup: async () => ({ complete: true, matches: [] }),
    },
  } satisfies ConstructorParameters<typeof OperationExecutor>[0];
  const executor = new OperationExecutor({
    ...liveOptions,
    ...(options.simulatedDone && {
      checkCapability: (id, settings) => {
        if (id !== "story.close.done") assertCapabilityExecutable(id, settings);
      },
    }),
  });
  const directory = new DirectoryService({ client, config, clock });
  const service = new FlowService({
    client,
    directory,
    executor,
    config,
    store,
    clock,
    baseUrl,
    instanceVersion: options.version,
  });
  const confirm = async (opId: string) => {
    now += 3000;
    const runner =
      store.operations.get(opId).kind === "handoff_story" && options.design
        ? new OperationExecutor({
            ...liveOptions,
            assertBeforeDispatch: (seq) =>
              service.checkPortalWrite(opId, undefined, seq),
          })
        : executor;
    const result = await runner.confirm({ opId, previewAck: true });
    service.recordConfirmed(opId, result);
    service.recordConfirmed(opId, result);
    return result;
  };
  return {
    service,
    confirm,
    store,
    write,
    executor,
    readback,
    confirmWithRealCapabilities: (opId: string) => {
      now += 3000;
      return new OperationExecutor(liveOptions).confirm({
        opId,
        previewAck: true,
      });
    },
  };
}

it("AC-47 从设计需求移交，先激活再互链以保留双向关系并提醒人工完成传递", async () => {
  const { service, confirm, store, write, readback, executor } = setup({
    design: true,
  });
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.create",
    "story.activate",
    "story.linkStory",
    "story.assign",
    "story.comment",
  ]);
  expect(preview.preview.steps[0]?.fields.spec?.value).toEqual(
    expect.stringMatching(/支持列表.*章节：列表.*衍生自 #9.*bzt:v1/su),
  );
  expect(preview.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        message: expect.stringMatching(
          /传递.*task-view-12.html.*story-view-9.html/u,
        ),
      }),
    ]),
  );
  const stored: { plan: { steps: Array<{ fromStep?: number }> } } = JSON.parse(
    store.operations.get(preview.opId).planJson,
  );
  expect(stored.plan).toMatchObject({
    flowRole: "DM",
    flowHandoffSource: { id: 9, product: 29, module: 3 },
  });
  expect(stored.plan.steps.map(({ fromStep }) => fromStep)).toEqual([
    undefined,
    1,
    1,
    1,
    1,
  ]);
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(write).not.toHaveBeenCalled();
  expect((await confirm(preview.opId)).status).toBe("confirmed");
  expect(write.mock.calls.map(([request]) => request.step.action)).toEqual([
    "story.create",
    "story.activate",
    "story.linkStory",
    "story.assign",
    "story.comment",
  ]);
  expect(write.mock.calls.slice(1).map(([request]) => request.id)).toEqual([
    99, 99, 99, 99,
  ]);
  expect(readback.mock.calls.map(([request]) => request.step.action)).toEqual(
    expect.arrayContaining([
      "story.activate",
      "story.linkStory",
      "story.assign",
    ]),
  );
  expect(store.storyRoles.get(99)).toMatchObject({ receiver: "bob" });
  expect(store.sourceLinks.listFrom("story", "99")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relation: "derives", toId: "9" }),
    ]),
  );
});

it("AC-48 设计移交激活不可用时先新建互链，人工激活后复核关联", async () => {
  const { service } = setup({ design: true, disabled: true });
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.create",
    "story.linkStory",
    "story.assign",
    "story.comment",
  ]);
  expect(preview.warnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "MANUAL_ACTIVATION",
        message: expect.stringMatching(/激活后核对并重新关联/u),
      }),
    ]),
  );
});

it("移交接收人只取目标模块授权人员：团队负责人优先于冲突的开发负责人", async () => {
  const { service } = setup({
    design: true,
    acl: true,
    moduleTeam: "design",
  });
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  const assignment = preview.preview.steps.find(
    ({ action }) => action === "story.assign",
  );
  expect(assignment?.fields.assignedTo).toMatchObject({
    value: "alice",
    origin: "derived",
  });
});

it("移交接收人配置矛盾时明确失败，不回退全量 RM", async () => {
  const { service } = setup({
    design: true,
    acl: true,
    rm: ["bob"],
    moduleTeam: "design",
  });
  await expect(
    service.handoffStory({ storyId: 9, mode: "from_design" }),
  ).rejects.toMatchObject({
    code: "CONFIG_MISSING",
    message: expect.stringMatching(/团队|模块.*配置/u),
  });
});

it("移交显式接收人必须落在目标模块授权范围，跨团队拒绝", async () => {
  const allowed = setup({ design: true, acl: true });
  const preview = await allowed.service.handoffStory({
    storyId: 9,
    mode: "from_design",
    receiver: "bob",
  });
  const assignment = preview.preview.steps.find(
    ({ action }) => action === "story.assign",
  );
  expect(assignment?.fields.assignedTo).toMatchObject({
    value: "bob",
    origin: "user",
  });

  const denied = setup({ design: true, acl: true });
  await expect(
    denied.service.handoffStory({
      storyId: 9,
      mode: "from_design",
      receiver: "alice",
    }),
  ).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
    message: expect.stringMatching(/授权的研发范围/u),
  });
});

it("移交候选只返回真实授权人员，并附带唯一默认及来源", async () => {
  const { service } = setup({ design: true, acl: true });
  const actor = { account: "alice", role: "DM" as const };
  const result = await service.portalCandidates(
    {
      operation: "handoff_story",
      mode: "from_design",
      kind: "person",
      storyId: 9,
      product: 29,
      module: 3,
      query: "",
      limit: 40,
    },
    actor,
  );
  expect(result).toMatchObject({
    completeness: "complete",
    items: [expect.objectContaining({ account: "bob", realname: "研发甲" })],
    default: {
      account: "bob",
      realname: "研发甲",
      source: "team",
    },
  });
});

it("设计人员的候选与准备共用原设计需求的维护范围", async () => {
  const { service, executor, write } = setup({
    design: true,
    acl: true,
    noMaintainer: true,
    openedBy: "designer",
  });
  const actor = { account: "alice", role: "DS" as const };
  await expect(
    service.portalCandidates(
      {
        operation: "handoff_story",
        mode: "from_design",
        kind: "person",
        storyId: 9,
        query: "",
        limit: 40,
      },
      actor,
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    service.handoffStory(
      {
        storyId: 9,
        mode: "from_design",
        feature: { scope: "同一产品的实现说明" },
      },
      actor,
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(executor.getOperation({ recent: 10 })).toEqual([]);
  expect(write).not.toHaveBeenCalled();
});

it("移交候选目录为空时返回空列表且不生成默认", async () => {
  const { service } = setup({
    design: true,
    acl: true,
    rm: ["bob"],
    moduleTeam: "design",
  });
  const actor = { account: "alice", role: "DM" as const };
  const result = await service.portalCandidates(
    {
      operation: "handoff_story",
      mode: "from_design",
      kind: "person",
      storyId: 9,
      product: 29,
      module: 3,
      query: "",
      limit: 40,
    },
    actor,
  );
  expect(result).toMatchObject({
    completeness: "complete",
    items: [],
  });
  expect(result).not.toHaveProperty("default");
});

it("AC-47 评审未完成、AC-48 缺实现范围时拒绝", async () => {
  await expect(
    setup({ design: true, review: "doing" }).service.handoffStory({
      storyId: 9,
      mode: "from_design",
    }),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    setup({
      scope: "<h3>本次实现范围</h3><h3>设计文档</h3><p>章节</p>",
    }).service.handoffStory({ storyId: 9, mode: "activate" }),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
});

it("AC-48 激活禁用时保留已验证的指派和备注", async () => {
  const { service } = setup({ disabled: true });
  const preview = await service.handoffStory({ storyId: 9, mode: "activate" });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.assign",
    "story.comment",
  ]);
  expect(preview.warnings[0]?.message).toMatch(/手动激活.*story-view-9.html/u);
});

it("AC-48 版本漂移且全部写能力需复验时返回人工操作指引", async () => {
  const { service, write } = setup({ version: "22.7" });
  const preview = await service.handoffStory({ storyId: 9, mode: "activate" });
  expect(preview).toMatchObject({
    level: "W0",
    opId: "",
    preview: { steps: [] },
  });
  expect(
    preview.warnings.some(({ message }) =>
      /手动激活.*story-view-9.html/u.test(message),
    ),
  ).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it("AC-50 挪月使用目标 L3，确认后只追加一条规范月份记录", async () => {
  const { service, confirm, store } = setup();
  const preview = await service.rescheduleStory({
    storyIds: [9, 9],
    toMonth: "下月",
    reason: " 依赖延期 ",
    moveTasks: true,
  });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.edit",
    "story.comment",
  ]);
  expect(preview.preview.steps[0]?.fields.plan?.value).toBe(21);
  expect(preview.warnings[0]?.message).toMatch(
    /迭代.*截止日期.*story-view-9.html/u,
  );
  expect(store.reschedules.listByStory(9)).toEqual([]);
  expect((await confirm(preview.opId)).status).toBe("confirmed");
  expect(store.reschedules.listByStory(9)).toEqual([
    expect.objectContaining({
      fromMonth: "2026-11",
      toMonth: "2026-12",
      reason: "依赖延期",
    }),
  ]);
});

it("AC-51 离线显式启用完成关单后，只随需求关闭已完成的叶子任务", async () => {
  const { service } = setup({ simulatedDone: true });
  const preview = await service.closeStories({ mode: "story", storyIds: [9] });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.close",
    "task.close",
    "task.close",
  ]);
  expect(preview.preview.steps[0]?.fields.closedReason?.value).toBe("done");
  expect(preview.warnings[0]?.message).toMatch(/未完成.*task-view-12.html/u);
});

const ds = { role: "DS", account: "alice" } as const;
const dm = { role: "DM", account: "alice" } as const;
const rm = { role: "RM", account: "alice" } as const;
const close = { mode: "story", storyIds: [9] };

it.each([undefined, "done", "duplicate", "postponed", "willnotdo"])(
  "B1-B 真实底座尚未验证的关闭原因 %s 只给手工回退",
  async (closedReason) => {
    const { service, write } = setup({
      acl: true,
      design: true,
      completeLeafTasks: true,
      version: "22.6",
    });
    for (const actor of [dm, undefined]) {
      const preview = await service.closeStories(
        { ...close, closedReason, comment: "业务核对" },
        actor,
      );
      expect(preview).toMatchObject({
        kind: "close_stories",
        level: "W0",
        opId: "",
        preview: { steps: [] },
        warnings: [
          {
            code: "CAPABILITY_UNVERIFIED",
            message: expect.stringMatching(/禅道.*story-view-9\.html/u),
          },
        ],
        requiresPreviewAck: false,
      });
    }
    expect(write).not.toHaveBeenCalled();
  },
);

it("B1-B 可绕过流程服务的执行器仍不能预检未验证关闭原因", async () => {
  const { executor, write } = setup({ design: true, version: "22.6" });
  await expect(
    executor.prepare({
      kind: "close_stories",
      summary: "关单",
      steps: [
        {
          action: "story.close",
          type: "story",
          id: 9,
          product: 29,
          fields: { closedReason: { value: "done", origin: "user" } },
        },
      ],
    }),
  ).rejects.toMatchObject({
    code: "CAPABILITY_UNVERIFIED",
    details: { capability: "story.close.done" },
  });
  expect(write).not.toHaveBeenCalled();
});

it("B1-B DS 只能指派可信维护需求，闭单、失效用户或绕过移交均拒绝", async () => {
  const assignment = { storyIds: [9], to: "alice" };
  const own = setup({ acl: true });
  await expect(own.service.assignStory(assignment, ds)).resolves.toMatchObject({
    kind: "assign_story",
  });
  for (const actor of [ds, dm])
    await expect(
      own.service.assignStory({ ...assignment, to: "bob" }, actor),
    ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    own.service.assignStory({ ...assignment, to: "deleted" }, ds),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    own.service.assignStory(assignment, { ...ds, account: "bob" }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    setup({ acl: true, aliceRole: "dev" }).service.assignStory(assignment, ds),
  ).resolves.toMatchObject({ kind: "assign_story" });
  await expect(
    setup({ acl: true, closed: true }).service.assignStory(assignment, ds),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  const forged = setup({
    acl: true,
    noMaintainer: true,
    openedBy: "bob",
    scope: "<p>[bzt:v1 maintainer=alice]</p>",
  });
  forged.store.storyRoles.upsert({
    storyId: 9,
    maintainer: "alice",
    receiver: "bob",
    updatedAt: 1,
  });
  await expect(
    forged.service.assignStory(assignment, ds),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("B1-B 未配置模块归属时仅接受同产品已确认的研发接收证据", async () => {
  const h = setup({
    acl: true,
    unknownModule: true,
    scope: "<p>[bzt:v1 receiver=alice]</p>",
  });
  const request = { storyIds: [9], to: "alice" };
  await expect(h.service.assignStory(request, rm)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  writeStoryRoleEvidence(
    h.store.cache,
    { id: 9, product: 29 },
    { receiver: "alice" },
    1,
  );
  await expect(h.service.assignStory(request, rm)).resolves.toMatchObject({
    kind: "assign_story",
  });
  expect(h.write).not.toHaveBeenCalled();
});

it("B1-B 旧版完成关单预览在真实能力复核时被拦截", async () => {
  const { service, confirmWithRealCapabilities, write } = setup({
    acl: true,
    design: true,
    completeLeafTasks: true,
    simulatedDone: true,
  });
  const preview = await service.closeStories(close, dm);
  expect(preview.opId).not.toBe("");
  await expect(confirmWithRealCapabilities(preview.opId)).rejects.toMatchObject(
    {
      code: "CAPABILITY_UNVERIFIED",
      details: { capability: "story.close.done" },
    },
  );
  expect(write).not.toHaveBeenCalled();
});

it("B1-B 分层关单校验完整叶子任务，取消类保留说明，清理仅 RM", async () => {
  const cancellation = {
    ...close,
    closedReason: "cancel",
    comment: "等待下一期",
  };
  await expect(
    setup({ acl: true }).service.closeStories(close, ds),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    setup({ acl: true, design: true }).service.closeStories(close, dm),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  await expect(
    setup({
      acl: true,
      design: true,
      taskListTruncated: true,
    }).service.closeStories(close, dm),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    details: { completeness: "partial" },
  });
  await expect(
    setup({
      acl: true,
      design: true,
      completeLeafTasks: true,
      simulatedDone: true,
    }).service.closeStories(close, dm),
  ).resolves.toMatchObject({ kind: "close_stories" });
  await expect(
    setup({
      acl: true,
      unknownModule: true,
      openedBy: "bob",
    }).service.closeStories(cancellation, dm),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    setup({ acl: true }).service.closeStories(cancellation, rm),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    setup({ acl: true }).service.closeStories(
      { ...cancellation, comment: "  " },
      ds,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    setup({ acl: true }).service.closeStories(
      { ...cancellation, comment: undefined },
      ds,
    ),
  ).rejects.toMatchObject({ code: "MISSING_REQUIRED" });
  const preview = await setup({ acl: true }).service.closeStories(
    cancellation,
    ds,
  );
  expect(preview.preview.steps[0]).toMatchObject({
    action: "story.close",
    fields: {
      closedReason: { value: "cancel" },
      comment: { value: "等待下一期" },
    },
  });
  const cleanup = { mode: "cleanup", cleanup: { scope: {} } };
  await expect(
    setup({ acl: true }).service.closeStories(cleanup, dm),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("B1-B 确认前重读叶子任务，拒绝把重新打开的任务按完成收尾", async () => {
  const taskState = { status: "done" };
  const { service, write } = setup({
    acl: true,
    design: true,
    taskState,
    simulatedDone: true,
  });
  const preview = await service.closeStories(close, dm);
  taskState.status = "doing";
  await expect(
    service.checkPortalWrite(preview.opId, dm),
  ).rejects.toMatchObject({ code: "RULE_VIOLATION" });
  expect(write).not.toHaveBeenCalled();
});

it("B1-C 版本替换保留其他关键词；普通评论独立且不能伪造结构化备注", async () => {
  const { service } = setup({
    acl: true,
    keywords: "检索,版本:V0.1.0；性能 版本:V0.2.0",
  });
  const version = await service.setStoryMeta(
    { storyId: 9, version: "1.2.3" },
    ds,
  );
  expect(version.preview.steps[0]?.fields.keywords?.value).toBe(
    "检索,性能,版本:V1.2.3",
  );
  const comment = await service.setStoryMeta(
    { storyId: 9, comment: "可以补一个示例吗？" },
    { role: "PJ", account: "alice" },
  );
  expect(comment.preview.steps).toMatchObject([
    {
      action: "story.comment",
      fields: { comment: { value: "可以补一个示例吗？" } },
    },
  ]);
  for (const text of [
    "[bzt:meta v1]",
    "备注 <p>[BZT:waiver v1]</p>",
    "&#91;bzt:meta v1]",
    "<b>任意 HTML</b>",
  ])
    await expect(
      service.setStoryMeta({ storyId: 9, comment: text }, ds),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    service.setStoryMeta({ storyId: 9, roles: { maintainer: "alice" } }, ds),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    service.setStoryMeta({ storyId: 9, roles: { maintainer: "bob" } }, dm),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    service.setStoryMeta({ storyId: 9, roles: { receiver: "bob" } }, dm),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    service.setStoryMeta(
      { storyId: 9, waiver: { rule: "R06", reason: "迁移" } },
      { role: "PM", account: "alice" },
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it.each(["FB", "RD", "QA"] as const)(
  "B1-C %s 评论仅限有关联的需求",
  async (role) => {
    const actor = { role, account: "alice" };
    const comment = { storyId: 9, comment: "补充意见" };
    await expect(
      setup({ acl: true }).service.setStoryMeta(comment, actor),
    ).resolves.toMatchObject({ kind: "set_story_meta" });
    await expect(
      setup({
        acl: true,
        openedBy: "bob",
        assignTo: "bob",
      }).service.setStoryMeta(comment, actor),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      setup({ acl: true }).service.setStoryMeta(
        { ...comment, version: "1.0.0" },
        actor,
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  },
);

it("B1-C 反馈者可补充本人反馈，已授权并回读的维护人优先于展示缓存", async () => {
  const result = setup({
    acl: true,
    openedBy: "bob",
    assignTo: "bob",
    feedbackBy: "alice",
    scope: "<p>[bzt:v1 maintainer=alice]</p>",
  });
  await expect(
    result.service.setStoryMeta(
      { storyId: 9, comment: "补充细节" },
      { role: "FB", account: "alice" },
    ),
  ).resolves.toMatchObject({ kind: "set_story_meta" });
  const meta = await result.service.setStoryMeta(
    { storyId: 9, roles: { maintainer: "bob" } },
    { role: "PM", account: "alice" },
  );
  await result.confirm(meta.opId);
  result.store.storyRoles.upsert({
    storyId: 9,
    maintainer: "alice",
    receiver: "bob",
    updatedAt: Date.UTC(2026, 11, 1),
  });
  await expect(
    result.service.assignStory({ storyIds: [9], to: "alice" }, ds),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("AC-52 默认关 A 类、B 类需原因、C 类只列出", async () => {
  const { service } = setup({ closed: true });
  const scope = { beforeMonth: "2026-10" };
  const defaults = await service.closeStories({
    mode: "cleanup",
    cleanup: { scope },
  });
  expect(defaults.preview.steps.map(({ target }) => target)).toEqual([
    "task #11",
    "task #15",
  ]);
  expect(
    defaults.warnings.some(({ message }) =>
      /C 类.*task-view-13.html/u.test(message),
    ),
  ).toBe(true);
  await expect(
    service.closeStories({
      mode: "cleanup",
      cleanup: { scope, classes: ["B"] },
    }),
  ).rejects.toMatchObject({ code: "MISSING_REQUIRED" });
  const explicit = await service.closeStories({
    mode: "cleanup",
    cleanup: { scope, classes: ["B", "C"], reason: "需求已终止" },
  });
  expect(explicit.preview.steps.map(({ target }) => target)).toEqual([
    "task #12",
  ]);
  const empty = await setup({ onlyOrphan: true }).service.closeStories({
    mode: "cleanup",
    cleanup: { scope, classes: ["C"] },
  });
  expect(empty).toMatchObject({
    level: "W0",
    opId: "",
    preview: { steps: [] },
  });
});

it("AC-63 发布例外只允许 PM，确认备注后登记元数据", async () => {
  const waiver = { rule: "release_gate", reason: "经审批延期测试" };
  await expect(
    setup().service.setStoryMeta({ storyId: 9, waiver }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const { service, confirm, store } = setup({ pm: true });
  const preview = await service.setStoryMeta({
    storyId: 9,
    waiver,
    roles: { receiver: "bob" },
    stageRequirements: { interface: { required: false, reason: "无接口变更" } },
  });
  expect(preview.warnings[0]?.message).toMatch(/正文.*评论.*角色缓存/u);
  expect(store.waivers.listAll()).toEqual([]);
  expect((await confirm(preview.opId)).status).toBe("confirmed");
  expect(store.waivers.listAll()).toEqual([
    expect.objectContaining({
      ruleId: "R13",
      reason: waiver.reason,
      approvedBy: "alice",
    }),
  ]);
  expect(store.stageRequirements.get(9, "interface")).toMatchObject({
    required: false,
  });
  expect(store.storyRoles.get(9)).toMatchObject({ receiver: "bob" });
});

it("仅改自有需求版本为 W1，正文范围编辑被拦截", async () => {
  const { service } = setup();
  const { level, preview } = await service.setStoryMeta({
    storyId: 9,
    version: "v1.2.3",
  });
  expect(level).toBe("W1");
  expect(preview.steps[0]?.fields).toEqual({
    keywords: { value: "版本:V1.2.3", origin: "user" },
  });
  await expect(
    service.setStoryMeta({ storyId: 9, scope: { scope: "新范围" } }),
  ).rejects.toMatchObject({
    code: "CAPABILITY_UNVERIFIED",
    message: expect.stringContaining("story-edit-9.html"),
  });
});

it("缺失目标月份计划、任务分页不完整以及额外输入字段均拦截准备", async () => {
  const { service, write, executor } = setup({ taskListTruncated: true });
  await expect(
    service.rescheduleStory({
      storyIds: [9],
      toMonth: "上月",
      reason: "变更排期",
    }),
  ).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: expect.stringContaining("2026-10"),
  });
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    details: {
      completeness: "partial",
      gaps: [{ source: "execution:7:tasks" }],
    },
  });
  await expect(
    service.handoffStory({
      mode: "from_design",
      storyId: 9,
      feature: { previewAck: true },
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    service.setStoryMeta({ storyId: 9, roles: { unknownField: "bob" } }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(executor.getOperation({ recent: 10 })).toEqual([]);
  expect(write).not.toHaveBeenCalled();
});

it("部分确认按持久化步骤记录挪月，未确认的元数据评论不落本地", async () => {
  const { service, confirm, store, write } = setup();
  const change = await service.rescheduleStory({
    storyIds: [9],
    toMonth: "2026-12",
    reason: "依赖延期",
  });
  write
    .mockResolvedValueOnce({ id: 9 })
    .mockRejectedValueOnce(
      new BztError("ZENTAO_BUSINESS_ERROR", "模拟备注拒绝。"),
    );
  const result = await confirm(change.opId);
  expect(result).toMatchObject({
    status: "partial",
    steps: [{ state: "done" }, { state: "failed" }],
  });
  expect(store.reschedules.listByStory(9)).toHaveLength(1);
  expect(() => service.recordConfirmed("different-operation", result)).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );

  const meta = await service.setStoryMeta({
    storyId: 9,
    roles: { receiver: "bob" },
  });
  write.mockRejectedValueOnce(
    new BztError("ZENTAO_BUSINESS_ERROR", "模拟备注拒绝。"),
  );
  expect((await confirm(meta.opId)).status).toBe("failed");
  expect(() => store.storyRoles.get(9)).toThrow(
    expect.objectContaining({ code: "NOT_FOUND" }),
  );
});

it("扩展需求写入配方并投影互链回执", async () => {
  const calls: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      if (url.pathname.endsWith("/tokens"))
        return Response.json({ token: "fixture-session" }, { status: 201 });
      if (
        init?.method === "GET" &&
        url.pathname === "/zentao/api.php/v1/stories/9"
      )
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          deleted: false,
          twins: "",
          parent: 0,
          isParent: 0,
          linkStories: "",
        });
      calls.push([
        init?.method,
        url.pathname + url.search,
        JSON.parse(String(init?.body)),
      ]);
      return Response.json(
        url.pathname.endsWith("linkStory")
          ? { status: "success", users: { fixture: "discard" } }
          : { id: 9 },
      );
    }),
  );
  const client = createZentaoReadClient({
    baseUrl,
    account: "alice",
    password: "offline",
    clock: () => 0,
    logSink: () => undefined,
  });
  await writeStory(client, "story.edit", 29, 9, { plan: 21 });
  for (const closedReason of ["done", "duplicate", "postponed", "willnotdo"])
    await expect(
      writeStory(client, "story.close", 29, 9, { closedReason }),
    ).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
      details: { capability: "story.close." + closedReason },
    });
  await writeStory(client, "story.close", 29, 9, { closedReason: "cancel" });
  await expect(
    writeStory(client, "story.linkStory", 29, 9, { stories: [10] }),
  ).resolves.toEqual({ status: "accepted", data: { id: 9 } });
  await expect(
    writeStory(client, "story.edit", 29, 9, { title: "独立修改" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    writeStory(client, "story.edit", 29, 9, { plan: 21, spec: "禁止" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(calls).toEqual([
    ["PUT", "/zentao/api.php/v1/stories/9", { plan: 21 }],
    ["POST", "/zentao/api.php/v1/stories/9/close", { closedReason: "cancel" }],
    ["POST", "/zentao/api.php/v2/story/linkStory?storyID=9", { stories: [10] }],
  ]);
});

it.each([{ version: "22.7" }, { disabledCapabilities: ["story.linkStory"] }])(
  "WP-38 设计移交必需能力不可用时保留人工链接",
  async (options) => {
    const { service, write } = setup({ ...options, design: true });
    const prepared = await service.handoffStory({
      storyId: 9,
      mode: "from_design",
    });
    expect(prepared).toMatchObject({
      level: "W0",
      opId: "",
      preview: { steps: [] },
    });
    expect(prepared.warnings.map(({ message }) => message).join()).toMatch(
      /task-view-12\.html.*story-view-9\.html/u,
    );
    expect(write).not.toHaveBeenCalled();
  },
);

it("WP-38 下月挪期跨年并且另一个账号读取不到记录", async () => {
  const { service, store, confirm, executor } = setup({ rollover: true });
  const { opId } = await service.rescheduleStory({
    storyIds: [9],
    toMonth: "下月",
    reason: "跨年排期",
  });
  const pending = executor.getOperation({ opId });
  expect(pending.status).toBe("not_executed");
  service.recordConfirmed(opId, pending);
  expect(store.reschedules.listByStory(9)).toEqual([]);
  const result = await confirm(opId);
  expect(result.status).toBe("confirmed");
  expect(store.reschedules.listByStory(9)[0]).toMatchObject({
    fromMonth: "2026-12",
    toMonth: "2027-01",
  });
  const other = setup({ localAccount: "bob" });
  expect(() => other.service.recordConfirmed(opId, result)).toThrow(
    expect.objectContaining({ code: "NOT_FOUND" }),
  );
  expect(other.store.reschedules.listByStory(9)).toEqual([]);
});

it("WP-38 未确认阶段备注不写本地阶段要求", async () => {
  const { service, confirm, store, readback } = setup();
  const { opId } = await service.setStoryMeta({
    storyId: 9,
    stageRequirements: {
      test: { required: false, reason: "仅文案" },
    },
  });
  readback.mockResolvedValue({ verified: false });
  expect((await confirm(opId)).status).toBe("unknown");
  expect(store.stageRequirements.listByStory(9)).toEqual([]);
});
