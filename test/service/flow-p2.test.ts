import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { writeStory } from "../../src/api/story-write.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { BztError } from "../../src/core/errors.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { DirectoryService } from "../../src/services/directory.ts";
import { projectToolError } from "../../src/services/workbench.ts";
import {
  FlowService,
  verifyStoryCloseGate,
  verifyStoryMetaWriteAllowed,
} from "../../src/services/flow.ts";
import {
  OperationExecutor,
  type OperationGateway,
} from "../../src/services/operation.ts";
import { createZentaoGateway } from "../../src/services/zentao-gateway.ts";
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
    active?: boolean;
    closeReady?: boolean;
    review?: string;
    handoff?: string;
    scope?: string;
    disabled?: boolean;
    version?: string;
    pm?: boolean;
    onlyOrphan?: boolean;
    taskListTruncated?: boolean;
    bugListTruncated?: boolean;
    bugs?: { id: number; story: number; severity: number; status: string }[];
    linkStories?: number[];
    verify?: string;
    reviewerRequired?: boolean;
    rollover?: boolean;
    localAccount?: string;
    disabledCapabilities?: string[];
  } = {},
) {
  let now = Date.UTC(2026, options.rollover ? 11 : 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: options.pm ? ["alice"] : [] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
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
    : options.design || options.active || options.closeReady
      ? "active"
      : "draft";
  const tasks = options.onlyOrphan
    ? [task(13, 0, "无归属", "wait")]
    : [
        task(11, 9, "【评审】核对", options.review ?? "done"),
        task(12, 9, "【传递】移交", options.handoff ?? "wait"),
        task(13, 0, "无归属", "wait"),
        task(14, 9, "【研发】父任务", "done", { isParent: true }),
        task(15, 0, "【研发】子任务", "done", { parent: 14 }),
        ...(options.closeReady
          ? [
              task(16, 9, "【测试】回归", "closed"),
              task(17, 9, "【验收】核对", "closed"),
            ]
          : []),
      ];
  const plan = { product: 29, status: "wait", deleted: false };
  const change = {
    links: [] as number[],
    spec: options.scope,
    reviewerRequired: options.reviewerRequired ?? false,
  };
  const { client } = mockReadClient((url) => {
    switch (url.pathname.split("api.php")[1]) {
      case "/v1/user":
        return Response.json({ profile: alice });
      case "/v2/users":
        return Response.json({ users: [alice, bob], total: 2 });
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
          tasks,
          total: tasks.length + Number(options.taskListTruncated ?? false),
        });
      case "/v1/products/29/bugs": {
        const bugs = (options.bugs ?? []).map((bug) => ({
          product: 29,
          title: `Bug #${bug.id}`,
          deleted: false,
          ...bug,
        }));
        return Response.json({
          bugs,
          total: bugs.length + Number(options.bugListTruncated ?? false),
        });
      }
      case "/v2/story/view":
        return Response.json({
          story: {
            id: 9,
            type: "story",
            product: 29,
            title: "设计说明",
            status,
            category: options.design ? "design" : "feature",
          },
          relations: { story: change.links.map((id) => ({ id })) },
        });
      case "/v2/story/create":
        return Response.json({
          forceReview: false,
          needReview: false,
          needNotReview: true,
          fields: {
            source: { required: false, options: { user: "用户" } },
            category: {
              required: true,
              options: { feature: "研发", design: "设计" },
            },
            reviewer: { required: change.reviewerRequired },
          },
        });
      case "/v1/stories/9":
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "设计说明",
          status,
          category: options.design ? "design" : "feature",
          openedBy: "alice",
          assignedTo: "alice",
          spec:
            change.spec ??
            "<h3>本次实现范围</h3><ul><li>支持列表</li></ul><h3>设计文档</h3><p>章节：列表</p>",
          verify: options.verify ?? "核对列表",
          plan: 20,
          linkStories: options.linkStories?.join(",") ?? "",
          executions: [{ id: 7, name: "研发执行" }],
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const write = vi.fn<OperationGateway["write"]>(async ({ id }) => ({
    id: id ?? 99,
  }));
  const readback = vi.fn<OperationGateway["readback"]>(async () => ({
    verified: true,
  }));
  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: options.version,
    gateway: {
      assertStepReady: createZentaoGateway({
        client,
        account: "alice",
        instanceVersion: options.version,
        storyRoles: store.storyRoles,
        config,
      }).assertStepReady,
      write,
      readTarget: async (target) => ({
        ...target,
        status,
        maintainer: "alice",
      }),
      readback,
      reverseLookup: async () => ({ complete: true, matches: [] }),
    },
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
    const result = await executor.confirm({ opId, previewAck: true });
    service.recordConfirmed(opId, result);
    service.recordConfirmed(opId, result);
    return result;
  };
  return { service, confirm, store, write, executor, readback, change, tasks };
}

it("AC-47 移交受阻时只给出可执行的评审指引，不透传禅道原文", async () => {
  const denied = await setup({ design: true, review: "doing" })
    .service.handoffStory({ storyId: 9, mode: "from_design" })
    .then(
      () => {
        throw new Error("评审中不应生成计划");
      },
      (e) => projectToolError(e),
    );
  expect(denied).toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringContaining("评审"),
  });
  const unsafe = projectToolError(
    new BztError("RULE_VIOLATION", "UNSAFE业务正文", { reasonCode: "UNSAFE" }),
  );
  expect(JSON.stringify(unsafe)).not.toContain("UNSAFE");
});

it("AC-47 已传递的设计不提示重复完成传递任务", async () => {
  const { service } = setup({ design: true, handoff: "done" });
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  const note = preview.warnings.find(
    (w) => w.code === "MANUAL_DESIGN_CLOSE",
  )?.message;
  expect(note).toContain("传递任务已完成");
  expect(note).toContain("story-view-9.html");
  expect(note).not.toContain("请核对并完成");
});

it("AC-47 从设计需求移交，保留范围和章节并提醒人工完成传递", async () => {
  const { service, confirm, store, write } = setup({ design: true });
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.create",
    "story.linkStory",
    "story.activate",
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
  expect(write).not.toHaveBeenCalled();
  expect((await confirm(preview.opId)).status).toBe("confirmed");
  expect(write.mock.calls.slice(1).map(([request]) => request.id)).toEqual([
    99, 99, 99, 99,
  ]);
  expect(store.storyRoles.get(99)).toMatchObject({ receiver: "bob" });
  expect(store.sourceLinks.listFrom("story", "99")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relation: "derives", toId: "9" }),
    ]),
  );
});

it.each(["评审撤回", "范围变化", "他人已关联", "评审人改为必填"])(
  "CR-020 AC-47 确认前复核来源和表单，%s 时不创建",
  async (reason) => {
    const { service, confirm, write, change, tasks } = setup({ design: true });
    const preview = await service.handoffStory({
      storyId: 9,
      mode: "from_design",
    });
    if (reason === "评审撤回") tasks[0]!.status = "doing";
    if (reason === "范围变化")
      change.spec = "<h3>本次实现范围</h3><p>修改后</p>";
    if (reason === "他人已关联") change.links.push(8175);
    if (reason === "评审人改为必填") change.reviewerRequired = true;
    await expect(confirm(preview.opId)).rejects.toMatchObject({
      code: reason === "评审人改为必填" ? "MISSING_REQUIRED" : "PLAN_STALE",
    });
    expect(write).not.toHaveBeenCalled();
  },
);

it("CR-020 AC-47 已有原生关联先提示核对，可以为其他产品准备移交", async () => {
  const { service, change } = setup({ design: true });
  change.links.push(8175);
  const preview = await service.handoffStory({
    storyId: 9,
    mode: "from_design",
  });
  expect(preview.warnings).toContainEqual(
    expect.objectContaining({ code: "CHECK_RELATED_STORIES" }),
  );
  expect(JSON.stringify(preview)).not.toContain("8175");
});

it.each([
  { verify: "", field: "verify" },
  { reviewerRequired: true, field: "reviewer" },
])("CR-020 AC-47 不代写验收依据，不绕过原生必填 $field", async (item) => {
  const { service, write } = setup({ ...item, design: true });
  await expect(
    service.handoffStory({ storyId: 9, mode: "from_design" }),
  ).rejects.toMatchObject({
    code: "MISSING_REQUIRED",
    details: { missing: [item.field] },
  });
  expect(write).not.toHaveBeenCalled();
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

it("AC-51 只随需求关闭已完成的叶子任务", async () => {
  const { service } = setup({ closeReady: true });
  const preview = await service.closeStories({ mode: "story", storyIds: [9] });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.close",
    "task.close",
    "task.close",
  ]);
  expect(preview.preview.steps[0]?.fields.closedReason?.value).toBe("done");
  expect(preview.warnings[0]?.message).toMatch(/未完成.*task-view-12.html/u);
});

it("D-03 完成关闭门禁拦截未关闭严重 Bug、缺失必需阶段、不完整数据与未移交设计需求，且不被 R13 例外豁免", async () => {
  const withBug = setup({
    closeReady: true,
    pm: true,
    bugs: [{ id: 901, story: 9, severity: 1, status: "active" }],
  });
  const waiverPreview = await withBug.service.setStoryMeta({
    storyId: 9,
    waiver: { rule: "release_gate", reason: "紧急发版例外" },
  });
  await withBug.confirm(waiverPreview.opId);
  expect(withBug.store.waivers.listAll()).toHaveLength(1);
  await expect(
    withBug.service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/严重 Bug.*#901/u),
  });
  const cancelled = await withBug.service.closeStories({
    mode: "story",
    storyIds: [9],
    closedReason: "cancel",
  });
  expect(cancelled.preview.steps[0]?.fields.closedReason?.value).toBe("cancel");

  const missingStages = setup({ active: true });
  await expect(
    missingStages.service.closeStories({
      mode: "story",
      storyIds: [9],
      closedReason: "done",
    }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/测试阶段未完成.*验收阶段未完成/u),
  });

  const truncatedBugs = setup({ closeReady: true, bugListTruncated: true });
  await expect(
    truncatedBugs.service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    details: {
      completeness: "partial",
      gaps: [{ source: "bugs:29" }],
    },
  });

  const unreadyDesign = setup({ design: true });
  await expect(
    unreadyDesign.service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringContaining("设计需求 #9"),
  });
});

it("AC-52 默认关 A 类、B 类需原因、C 类只列出", async () => {
  const { service } = setup({ closed: true });
  const scope = { beforeMonth: "2026-10" };
  const defaults = await service.closeStories({
    mode: "cleanup",
    cleanup: { scope },
  });
  expect(defaults.preview.steps.map(({ target }) => target)).toEqual([
    "任务 #11",
    "任务 #15",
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
    "任务 #12",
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
  await writeStory(client, "story.close", 29, 9, { closedReason: "done" });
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
    ["POST", "/zentao/api.php/v1/stories/9/close", { closedReason: "done" }],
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

it("D-03 独立拦截缺失必需研发/接口阶段，并校验设计需求关联对象类别与读取完整性", async () => {
  const now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["alice"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  let currentTasks = [
    task(16, 9, "【测试】回归", "closed"),
    task(17, 9, "【验收】核对", "closed"),
  ];
  let storyCategory: "feature" | "design" = "feature";
  let linkStories: number[] = [];
  let linkedCategory: "feature" | "design" | "fail" = "design";

  const { client } = mockReadClient((url) => {
    switch (url.pathname.split("api.php")[1]) {
      case "/v1/user":
        return Response.json({ profile: alice });
      case "/v2/users":
        return Response.json({ users: [alice, bob], total: 2 });
      case "/v1/executions/7/tasks":
        return Response.json({
          tasks: currentTasks,
          total: currentTasks.length,
        });
      case "/v1/products/29/bugs":
        return Response.json({ bugs: [], total: 0 });
      case "/v2/story/view":
        return Response.json({
          story: {
            id: 9,
            type: "story",
            product: 29,
            title: "目标需求",
            status: "active",
            category: storyCategory,
          },
          relations: { story: [{ id: 90 }] },
        });
      case "/v1/stories/9":
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "目标需求",
          status: "active",
          category: storyCategory,
          openedBy: "alice",
          assignedTo: "alice",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          linkStories: linkStories.join(","),
          executions: [{ id: 7, name: "研发执行" }],
        });
      case "/v1/stories/90":
        if (linkedCategory === "fail")
          return new Response(null, { status: 503 });
        return Response.json({
          id: 90,
          type: "story",
          product: 29,
          module: 3,
          title: "关联需求",
          status: "active",
          category: linkedCategory,
          openedBy: "alice",
          assignedTo: "bob",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          executions: [],
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    gateway: {
      write: async ({ id }) => ({ id: id ?? 9 }),
      readTarget: async (target) => ({
        ...target,
        status: "active",
        maintainer: "alice",
      }),
      readback: async () => ({ verified: true }),
      reverseLookup: async () => ({ complete: true, matches: [] }),
    },
  });
  const service = new FlowService({
    client,
    directory: new DirectoryService({ client, config, clock }),
    executor,
    config,
    store,
    clock,
    baseUrl,
  });

  // 缺失必需 dev 阶段（仅 test+acceptance 完成）必须拦截
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/研发阶段未完成/u),
  });

  // 补齐 dev 后，若本地要求 interface 必需但未完成，同样拦截
  currentTasks = [
    task(15, 9, "【研发】实现", "done"),
    task(16, 9, "【测试】回归", "closed"),
    task(17, 9, "【验收】核对", "closed"),
  ];
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "interface",
    required: true,
    waiverReason: "需接口联调",
    decidedBy: "alice",
    decidedAt: now,
  });
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/接口阶段未完成/u),
  });

  // 设计需求三阶段完成但仅关联另一条设计需求 -> 拦截；关联读取失败 -> fail-closed；关联研发需求 -> 放行
  storyCategory = "design";
  linkStories = [90];
  currentTasks = [
    task(21, 9, "【设计】方案", "done"),
    task(22, 9, "【评审】评审", "done"),
    task(23, 9, "【传递】移交", "done"),
  ];
  linkedCategory = "design";
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/未关联有效的研发类需求/u),
  });

  linkedCategory = "fail";
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "ZENTAO_UNAVAILABLE",
    details: {
      completeness: "partial",
      gaps: [{ source: "story:90" }],
    },
  });

  linkedCategory = "feature";
  const okDesign = await service.closeStories({ mode: "story", storyIds: [9] });
  expect(okDesign.preview.steps[0]?.action).toBe("story.close");
  // 22.6 在 v2 双向记录关联后，v1 的 linkStories 仍可为空。
  linkStories = [];
  const remote = await service.closeStories({ mode: "story", storyIds: [9] });
  expect(remote.preview.steps[0]?.action).toBe("story.close");
});

it("D-03 确认与续跑前重检关闭门禁：预览后新增严重 Bug、未完成必需任务、阶段配置变更或读取不完整均阻止 story.close 写入", async () => {
  let now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["alice"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  let bugs: { id: number; story: number; severity: number; status: string }[] =
    [];
  let bugListTruncated = false;
  let tasks = [
    task(15, 9, "【研发】实现", "closed"),
    task(16, 9, "【测试】回归", "closed"),
    task(17, 9, "【验收】核对", "closed"),
  ];
  let closeWriteCount = 0;
  let failCloseOnce = false;

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      const path = url.pathname.split("api.php")[1];
      if (path === "/v1/tokens")
        return Response.json({ token: "fixture-token" }, { status: 201 });
      if (path === "/v1/user") return Response.json({ profile: alice });
      if (path === "/v2/users")
        return Response.json({ users: [alice, bob], total: 2 });
      if (path === "/v1/executions/7/tasks")
        return Response.json({ tasks, total: tasks.length });
      if (path === "/v1/products/29/bugs")
        return Response.json({
          bugs: bugs.map((b) => ({
            product: 29,
            title: `Bug #${b.id}`,
            deleted: false,
            ...b,
          })),
          total: bugs.length + Number(bugListTruncated),
        });
      if (path === "/v1/stories/9" && (!init?.method || init.method === "GET"))
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "可关闭需求",
          status: "active",
          category: "feature",
          openedBy: "alice",
          assignedTo: "alice",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
        });
      if (path === "/v1/stories/9/close" && init?.method === "POST") {
        closeWriteCount++;
        if (failCloseOnce) {
          failCloseOnce = false;
          return Response.json({ error: "业务校验暂不可用" }, { status: 400 });
        }
        return Response.json({ id: 9 });
      }
      return new Response(null, { status: 404 });
    }),
  );

  const client = createZentaoReadClient({
    baseUrl,
    account: "alice",
    password: "offline",
    clock,
    logSink: () => undefined,
  });
  const gateway = createZentaoGateway({
    client,
    account: "alice",
    instanceVersion: "22.6",
    storyRoles: store.storyRoles,
    assertStoryCloseAllowed: (story) =>
      verifyStoryCloseGate({ client, config, store, story }),
  });
  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: "22.6",
    gateway,
  });
  const service = new FlowService({
    client,
    directory: new DirectoryService({ client, config, clock }),
    executor,
    config,
    store,
    clock,
    baseUrl,
    instanceVersion: "22.6",
  });

  const preview = await service.closeStories({ mode: "story", storyIds: [9] });
  expect(preview.preview.steps.map(({ action }) => action)).toEqual([
    "story.close",
  ]);
  now += 3000;

  // 1) 预览后新增未关闭严重 Bug（需求本身快照未变）
  bugs = [{ id: 902, story: 9, severity: 1, status: "active" }];
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/严重 Bug.*#902/u),
  });
  expect(closeWriteCount).toBe(0);
  bugs = [];

  // 2) 预览后新增未完成必需任务
  tasks = [...tasks, task(18, 9, "【测试】补充回归", "wait")];
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/测试阶段未完成/u),
  });
  expect(closeWriteCount).toBe(0);
  tasks = tasks.slice(0, 3);

  // 3) 预览后阶段配置变更（新增必需交付阶段）
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "delivery",
    required: true,
    waiverReason: "需交付培训",
    decidedBy: "alice",
    decidedAt: now,
  });
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/交付阶段未完成/u),
  });
  expect(closeWriteCount).toBe(0);
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "delivery",
    required: false,
    waiverReason: "取消交付要求",
    decidedBy: "alice",
    decidedAt: now + 1,
  });

  // 4) 预览后 Bug 列表读取截断（不完整 -> fail-closed）
  bugListTruncated = true;
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "ZENTAO_UNAVAILABLE",
    details: {
      completeness: "partial",
      gaps: [{ source: "bugs:29" }],
    },
  });
  expect(closeWriteCount).toBe(0);
  bugListTruncated = false;

  // 5) 首次确认失败后，续跑（resume=true）前若新增严重 Bug，同样拦截
  failCloseOnce = true;
  const firstAttempt = await executor.confirm({
    opId: preview.opId,
    previewAck: true,
  });
  expect(firstAttempt.status).toBe("failed");
  expect(closeWriteCount).toBe(1);

  bugs = [{ id: 903, story: 9, severity: 2, status: "active" }];
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true, resume: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/严重 Bug.*#903/u),
  });
  expect(closeWriteCount).toBe(1);
});

it("D-03 未授权评论作者不得通过结构化评论放宽关闭门禁（覆盖预览、确认与续跑），有权作者变更正常生效", async () => {
  let now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["pm_user"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  let tasks = [
    task(16, 9, "【测试】回归", "closed"),
    task(17, 9, "【验收】核对", "closed"),
  ];
  let actions: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
  }[] = [
    {
      id: 1,
      actor: "unprivileged_user",
      action: "commented",
      date: "2026-11-25 09:00:00",
      comment: '[bzt:meta v1 {"stageRequirements":{"dev":{"required":false}}}]',
    },
  ];
  let closeWriteCount = 0;
  let failCloseOnce = false;

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      const path = url.pathname.split("api.php")[1];
      if (path === "/v1/tokens")
        return Response.json({ token: "fixture-token" }, { status: 201 });
      if (path === "/v1/user") return Response.json({ profile: alice });
      if (path === "/v2/users")
        return Response.json({ users: [alice, bob], total: 2 });
      if (path === "/v1/executions/7/tasks")
        return Response.json({ tasks, total: tasks.length });
      if (path === "/v1/products/29/bugs")
        return Response.json({ bugs: [], total: 0 });
      if (path === "/v2/story/view")
        return Response.json({
          story: {
            id: 9,
            type: "story",
            product: 29,
            title: "评论权限校验需求",
            status: "active",
          },
          actions,
        });
      if (path === "/v1/stories/9" && (!init?.method || init.method === "GET"))
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "评论权限校验需求",
          status: "active",
          category: "feature",
          openedBy: "alice",
          assignedTo: "alice",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
          actions,
        });
      if (path === "/v1/stories/9/close" && init?.method === "POST") {
        closeWriteCount++;
        if (failCloseOnce) {
          failCloseOnce = false;
          return Response.json({ error: "模拟失败" }, { status: 400 });
        }
        return Response.json({ id: 9 });
      }
      return new Response(null, { status: 404 });
    }),
  );

  const client = createZentaoReadClient({
    baseUrl,
    account: "alice",
    password: "offline",
    clock,
    logSink: () => undefined,
  });
  const gateway = createZentaoGateway({
    client,
    account: "alice",
    instanceVersion: "22.6",
    storyRoles: store.storyRoles,
    assertStoryCloseAllowed: (story) =>
      verifyStoryCloseGate({ client, config, store, story }),
  });
  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: "22.6",
    gateway,
  });
  const service = new FlowService({
    client,
    directory: new DirectoryService({ client, config, clock }),
    executor,
    config,
    store,
    clock,
    baseUrl,
    instanceVersion: "22.6",
  });

  // 1) 预览期：无权作者评论 dev.required=false 被忽略，仍拦截
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/研发阶段未完成/u),
  });

  // 2) 有权作者（PM）评论 dev.required=false -> 生效，允许生成预览
  actions = [
    ...actions,
    {
      id: 2,
      actor: "pm_user",
      action: "commented",
      date: "2026-11-25 09:05:00",
      comment: '[bzt:meta v1 {"stageRequirements":{"dev":{"required":false}}}]',
    },
  ];
  const preview = await service.closeStories({ mode: "story", storyIds: [9] });
  now += 3000;

  // 3) 确认期：有权作者恢复 dev.required=true 后，即使无权作者随后再评论 dev.required=false 也不得放行
  actions = [
    ...actions,
    {
      id: 3,
      actor: "alice",
      action: "commented",
      date: "2026-11-25 09:06:00",
      comment: '[bzt:meta v1 {"stageRequirements":{"dev":{"required":true}}}]',
    },
    {
      id: 4,
      actor: "unprivileged_user",
      action: "commented",
      date: "2026-11-25 09:07:00",
      comment: '[bzt:meta v1 {"stageRequirements":{"dev":{"required":false}}}]',
    },
  ];
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/研发阶段未完成/u),
  });
  expect(closeWriteCount).toBe(0);

  // 4) 续跑期：补齐研发任务后首次失败，续跑前有权作者要求 delivery=true 而无权作者试图取消 -> 仍阻断
  tasks = [task(15, 9, "【研发】实现", "closed"), ...tasks];
  failCloseOnce = true;
  const firstFail = await executor.confirm({
    opId: preview.opId,
    previewAck: true,
  });
  expect(firstFail.status).toBe("failed");
  expect(closeWriteCount).toBe(1);

  actions = [
    ...actions,
    {
      id: 5,
      actor: "pm_user",
      action: "commented",
      date: "2026-11-25 09:08:00",
      comment:
        '[bzt:meta v1 {"stageRequirements":{"delivery":{"required":true}}}]',
    },
    {
      id: 6,
      actor: "unprivileged_user",
      action: "commented",
      date: "2026-11-25 09:09:00",
      comment:
        '[bzt:meta v1 {"stageRequirements":{"delivery":{"required":false}}}]',
    },
  ];
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true, resume: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/交付阶段未完成/u),
  });
  expect(closeWriteCount).toBe(1);
});

it("D-03 拒绝未授权调用者通过 set_story_meta 改阶段要求或角色，且关闭门禁忽略未授权本地缓存（预览/确认/续跑）", async () => {
  let now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["pm_user"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
  });
  const unprivileged = {
    id: 3,
    account: "unprivileged_user",
    realname: "普通研发",
    role: "dev",
    dept: 0,
    deleted: false,
  };
  const store = openLocalStore({
    baseUrl,
    account: "unprivileged_user",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  let tasks = [
    task(16, 9, "【测试】回归", "closed"),
    task(17, 9, "【验收】核对", "closed"),
  ];
  let closeWriteCount = 0;
  let failCloseOnce = false;

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      const path = url.pathname.split("api.php")[1];
      if (path === "/v1/tokens")
        return Response.json({ token: "fixture-token" }, { status: 201 });
      if (path === "/v1/user") return Response.json({ profile: unprivileged });
      if (path === "/v2/users")
        return Response.json({ users: [alice, bob, unprivileged], total: 3 });
      if (path === "/v1/executions/7/tasks")
        return Response.json({ tasks, total: tasks.length });
      if (path === "/v1/products/29/bugs")
        return Response.json({ bugs: [], total: 0 });
      if (path === "/v1/stories/9" && (!init?.method || init.method === "GET"))
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "缓存权限校验需求",
          status: "active",
          category: "feature",
          openedBy: "alice",
          assignedTo: "unprivileged_user",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
          actions: [],
        });
      if (path === "/v1/stories/9/close" && init?.method === "POST") {
        closeWriteCount++;
        if (failCloseOnce) {
          failCloseOnce = false;
          return Response.json({ error: "模拟失败" }, { status: 400 });
        }
        return Response.json({ id: 9 });
      }
      return new Response(null, { status: 404 });
    }),
  );

  const client = createZentaoReadClient({
    baseUrl,
    account: "unprivileged_user",
    password: "offline",
    clock,
    logSink: () => undefined,
  });
  const gateway = createZentaoGateway({
    client,
    account: "unprivileged_user",
    instanceVersion: "22.6",
    storyRoles: store.storyRoles,
    assertStoryCloseAllowed: (story) =>
      verifyStoryCloseGate({ client, config, store, story }),
  });
  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: "22.6",
    gateway,
  });
  const service = new FlowService({
    client,
    directory: new DirectoryService({ client, config, clock }),
    executor,
    config,
    store,
    clock,
    baseUrl,
    instanceVersion: "22.6",
  });

  // 1) 未授权调用者调用 setStoryMeta 改 stageRequirements 或 roles 均抛出 PERMISSION_DENIED
  await expect(
    service.setStoryMeta({
      storyId: 9,
      stageRequirements: { test: { required: false, reason: "越权放宽" } },
    }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    service.setStoryMeta({
      storyId: 9,
      roles: { maintainer: "unprivileged_user" },
    }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(executor.getOperation({ recent: 10 })).toEqual([]);

  // 2) 即使本地缓存已被写入未授权 decidedBy 的 stage_requirements，预览期仍被忽略
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "dev",
    required: false,
    waiverReason: "伪造缓存",
    decidedBy: "unprivileged_user",
    decidedAt: now,
  });
  await expect(
    service.closeStories({ mode: "story", storyIds: [9] }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/研发阶段未完成/u),
  });
  expect(closeWriteCount).toBe(0);

  // 3) 有权作者（PM）缓存 dev.required=false 生效，生成预览
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "dev",
    required: false,
    waiverReason: "PM 审批免研发",
    decidedBy: "pm_user",
    decidedAt: now + 1,
  });
  const preview = await service.closeStories({ mode: "story", storyIds: [9] });
  now += 3000;

  // 4) 确认期：有权作者恢复 dev.required=true 后，覆盖为未授权缓存（dev.required=false）时，
  // 由于未授权缓存行被忽略，仍回退到默认必需 dev=true 并阻断确认
  store.stageRequirements.upsert({
    storyId: 9,
    stage: "dev",
    required: false,
    waiverReason: "再次伪造缓存",
    decidedBy: "unprivileged_user",
    decidedAt: now,
  });
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/研发阶段未完成/u),
  });
  expect(closeWriteCount).toBe(0);

  // 5) 续跑期：补齐研发任务后首次关闭失败，续跑前新增有权缓存 delivery=true、
  // 或篡改已有的未授权缓存，均按有权规则拦截续跑
  tasks = [task(15, 9, "【研发】实现", "closed"), ...tasks];
  failCloseOnce = true;
  const failed = await executor.confirm({
    opId: preview.opId,
    previewAck: true,
  });
  expect(failed.status).toBe("failed");
  expect(closeWriteCount).toBe(1);

  store.stageRequirements.upsert({
    storyId: 9,
    stage: "delivery",
    required: true,
    waiverReason: "PM 要求交付",
    decidedBy: "pm_user",
    decidedAt: now + 10,
  });
  await expect(
    executor.confirm({ opId: preview.opId, previewAck: true, resume: true }),
  ).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    message: expect.stringMatching(/交付阶段未完成/u),
  });
  expect(closeWriteCount).toBe(1);
});

it("D-03 确认与续跑派发 set_story_meta 前重检 PM 与维护人写权限，权限撤销或历史例外预览均拦截且 0 写入", async () => {
  let now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const pmConfig = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["alice"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: {
      "29:3": { name: "模块", designLead: "other_owner", devLead: "bob" },
    },
  });
  const nonPmConfig = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["pm_user"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: {
      "29:3": { name: "模块", designLead: "other_owner", devLead: "bob" },
    },
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  let storySpec = "<h3>本次实现范围</h3><p>范围</p>";
  let storyKeywords = "";
  let failEditOnce = false;
  let editWriteCount = 0;
  let commentWriteCount = 0;
  const comments: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
  }[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (request, init) => {
      const url = new URL(String(request));
      const path = url.pathname.split("api.php")[1];
      if (path === "/v1/tokens")
        return Response.json({ token: "fixture-token" }, { status: 201 });
      if (path === "/v1/user") return Response.json({ profile: alice });
      if (path === "/v2/users")
        return Response.json({ users: [alice, bob], total: 2 });
      if (path === "/v2/story/view")
        return Response.json({
          story: {
            id: 9,
            type: "story",
            product: 29,
            title: "执行期权限校验需求",
            status: "active",
          },
          actions: comments,
        });
      if (path === "/v1/stories/9" && (!init?.method || init.method === "GET"))
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "执行期权限校验需求",
          status: "active",
          category: "feature",
          openedBy: "other_owner",
          assignedTo: "alice",
          spec: storySpec,
          keywords: storyKeywords,
          verify: "验收",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
          actions: comments,
        });
      if (path === "/v1/stories/9" && init?.method === "PUT") {
        editWriteCount++;
        if (failEditOnce) {
          failEditOnce = false;
          return Response.json({ error: "模拟编辑失败" }, { status: 400 });
        }
        const body = z
          .object({ keywords: z.string().optional() })
          .parse(JSON.parse(String(init.body)));
        if (body.keywords !== undefined) storyKeywords = body.keywords;
        return Response.json({ id: 9, keywords: storyKeywords });
      }
      if (path === "/v2/action/comment" && init?.method === "POST") {
        commentWriteCount++;
        const body = z
          .object({ comment: z.string().optional() })
          .parse(JSON.parse(String(init.body)));
        const id = comments.length + 1;
        comments.push({
          id,
          actor: "alice",
          action: "commented",
          date: "2026-11-25 09:05:00",
          comment: body.comment ?? "",
        });
        return Response.json({ data: id });
      }
      return new Response(null, { status: 404 });
    }),
  );

  const client = createZentaoReadClient({
    baseUrl,
    account: "alice",
    password: "offline",
    clock,
    logSink: () => undefined,
  });
  const buildServices = (cfg: typeof nonPmConfig) => {
    const gateway = createZentaoGateway({
      client,
      account: "alice",
      instanceVersion: "22.6",
      storyRoles: store.storyRoles,
      assertStoryCloseAllowed: (story) =>
        verifyStoryCloseGate({ client, config: cfg, store, story }),
      assertStoryCommentAllowed: (story, comment, actor) =>
        verifyStoryMetaWriteAllowed({
          config: cfg,
          store,
          story,
          actor,
          comment,
        }),
    });
    const executor = new OperationExecutor({
      store,
      clock,
      baseUrl,
      config: cfg,
      instanceVersion: "22.6",
      gateway,
    });
    const service = new FlowService({
      client,
      directory: new DirectoryService({ client, config: cfg, clock }),
      executor,
      config: cfg,
      store,
      clock,
      baseUrl,
      instanceVersion: "22.6",
    });
    return { executor, service };
  };

  // 1) 预览期持有 PM 权限，确认前 PM 权限被撤销（且非维护人） -> 确认阶段 PERMISSION_DENIED，0 评论写入
  const { service: pmService, executor: pmExecutor } = buildServices(pmConfig);
  const { service: nonPmService, executor: nonPmExecutor } =
    buildServices(nonPmConfig);
  const previewMeta = await pmService.setStoryMeta({
    storyId: 9,
    stageRequirements: { test: { required: false, reason: "免测" } },
    roles: { receiver: "bob" },
  });
  now += 3000;
  await expect(
    nonPmExecutor.confirm({ opId: previewMeta.opId, previewAck: true }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(commentWriteCount).toBe(0);
  expect(store.stageRequirements.listByStory(9)).toEqual([]);
  expect(() => store.storyRoles.get(9)).toThrow(
    expect.objectContaining({ code: "NOT_FOUND" }),
  );

  // 2) 多步操作续跑期间撤销 PM 权限：step 1 story.edit 失败后、resume=true 前失去 PM 权限 -> 续跑被 PERMISSION_DENIED 拦阻
  const multiStep = await pmService.setStoryMeta({
    storyId: 9,
    version: "v1.2.3",
    stageRequirements: { acceptance: { required: false, reason: "免验收" } },
    roles: { receiver: "bob" },
  });
  now += 3000;
  failEditOnce = true;
  const failedAttempt = await pmExecutor.confirm({
    opId: multiStep.opId,
    previewAck: true,
  });
  expect(failedAttempt.status).toBe("failed");
  expect(editWriteCount).toBe(1);
  expect(commentWriteCount).toBe(0);

  await expect(
    nonPmExecutor.confirm({
      opId: multiStep.opId,
      previewAck: true,
      resume: true,
    }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(editWriteCount).toBe(1);
  expect(commentWriteCount).toBe(0);
  expect(store.stageRequirements.listByStory(9)).toEqual([]);

  // 3) 上游正文维护人标签在确认前变更为他人 -> checkTargets 拦截 PLAN_STALE，0 写入且重预览被 PERMISSION_DENIED 拒绝
  storySpec =
    "<h3>本次实现范围</h3><p>范围</p><!-- bzt:v1 maintainer=alice -->";
  const maintainerPreview = await nonPmService.setStoryMeta({
    storyId: 9,
    stageRequirements: { test: { required: false, reason: "维护人免测" } },
  });
  now += 3000;
  storySpec =
    "<h3>本次实现范围</h3><p>范围</p><!-- bzt:v1 maintainer=other_owner -->";
  await expect(
    nonPmExecutor.confirm({ opId: maintainerPreview.opId, previewAck: true }),
  ).rejects.toMatchObject({ code: "PLAN_STALE" });
  expect(commentWriteCount).toBe(0);
  await expect(
    nonPmService.setStoryMeta({
      storyId: 9,
      stageRequirements: { test: { required: false, reason: "重预览尝试" } },
    }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  // 4) 历史/已预览的 R13 发布例外在 PM 权限被撤销后确认（即使仍是需求维护人） -> PERMISSION_DENIED，0 写入且 waivers 表为空
  storySpec =
    "<h3>本次实现范围</h3><p>范围</p><!-- bzt:v1 maintainer=alice -->";
  const r13Preview = await pmService.setStoryMeta({
    storyId: 9,
    waiver: { rule: "release_gate", reason: "发布门禁例外" },
  });
  now += 3000;
  await expect(
    nonPmExecutor.confirm({ opId: r13Preview.opId, previewAck: true }),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(commentWriteCount).toBe(0);
  expect(store.waivers.listAll()).toEqual([]);

  // 5) 保持合法 PM / 维护人身份确认时正常写入并落库
  const okPreview = await nonPmService.setStoryMeta({
    storyId: 9,
    stageRequirements: { test: { required: false, reason: "合法免测" } },
    roles: { receiver: "bob" },
  });
  now += 3000;
  const okResult = await nonPmExecutor.confirm({
    opId: okPreview.opId,
    previewAck: true,
  });
  nonPmService.recordConfirmed(okResult.opId, okResult);
  expect(okResult.status).toBe("confirmed");
  expect(commentWriteCount).toBe(1);
  expect(store.stageRequirements.get(9, "test")).toMatchObject({
    required: false,
    decidedBy: "alice",
  });
  expect(store.storyRoles.get(9)).toMatchObject({ receiver: "bob" });
});

it("D-03 R14 历史任务清理忽略未授权阶段缓存与评论，仅采信 PM 或维护人结论", async () => {
  const now = Date.UTC(2026, 10, 25);
  const clock = () => now;
  const config = teamConfigSchema.parse({
    roles: { RM: ["bob"], PM: ["pm_user"] },
    products: { 29: { name: "产品", state: "runtime" } },
    modules: { "29:3": { name: "模块", designLead: "alice", devLead: "bob" } },
  });
  const store = openLocalStore({
    baseUrl,
    account: "alice",
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());

  const comments: {
    id: number;
    actor: string;
    action: string;
    date: string;
    comment: string;
  }[] = [
    {
      id: 1,
      actor: "intruder",
      action: "commented",
      date: "2026-11-24 10:00:00",
      comment:
        '[bzt:meta v1 {"stageRequirements":{"test":{"required":false},"acceptance":{"required":false}}}]',
    },
  ];
  const tasks = [
    task(11, 9, "【研发】历史开发任务", "done", {
      openedDate: "2026-08-01 10:00:00",
      finishedDate: "2026-08-15 10:00:00",
      lastEditedDate: "2026-08-15 10:00:00",
    }),
  ];

  const { client } = mockReadClient((url) => {
    switch (url.pathname.split("api.php")[1]) {
      case "/v1/user":
        return Response.json({ profile: alice });
      case "/v2/users":
        return Response.json({ users: [alice, bob], total: 2 });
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
        return Response.json({ tasks, total: tasks.length });
      case "/v1/tasks/11":
        return Response.json(tasks[0]);
      case "/v1/products/29/bugs":
        return Response.json({ bugs: [], total: 0 });
      case "/v2/story/view":
        return Response.json({
          story: {
            id: 9,
            type: "story",
            product: 29,
            title: "R14 口径对齐测试需求",
            status: "active",
          },
          actions: comments,
        });
      case "/v1/stories/9":
        return Response.json({
          id: 9,
          type: "story",
          product: 29,
          module: 3,
          title: "R14 口径对齐测试需求",
          status: "active",
          category: "feature",
          openedBy: "alice",
          assignedTo: "alice",
          spec: "<h3>本次实现范围</h3><p>范围</p>",
          verify: "验收",
          plan: 20,
          executions: [{ id: 7, name: "研发执行" }],
          actions: comments,
        });
      default:
        return new Response(null, { status: 404 });
    }
  });

  const executor = new OperationExecutor({
    store,
    clock,
    baseUrl,
    config,
    instanceVersion: "22.6",
    gateway: createZentaoGateway({
      client,
      account: "alice",
      instanceVersion: "22.6",
      storyRoles: store.storyRoles,
    }),
  });
  const service = new FlowService({
    client,
    directory: new DirectoryService({ client, config, clock }),
    executor,
    config,
    store,
    clock,
    baseUrl,
    instanceVersion: "22.6",
  });

  // 注入未授权账号 intruder 的本地阶段覆盖缓存，试图绕过测试与验收阶段
  for (const stage of ["test", "acceptance"] as const) {
    store.stageRequirements.upsert({
      storyId: 9,
      stage,
      required: false,
      waiverReason: "未授权跳过",
      decidedBy: "intruder",
      decidedAt: now,
    });
  }

  const ignored = await service.closeStories({
    mode: "cleanup",
    cleanup: { scope: { beforeMonth: "2026-10" }, classes: ["A"] },
  });
  expect(ignored).toMatchObject({
    level: "W0",
    opId: "",
    preview: { steps: [] },
  });

  // 补充有权作者 pm_user 的阶段豁免评论后，R14 识别需求可关闭并生成 A 类清理步骤
  comments.push({
    id: 2,
    actor: "pm_user",
    action: "commented",
    date: "2026-11-24 11:00:00",
    comment:
      '[bzt:meta v1 {"stageRequirements":{"test":{"required":false},"acceptance":{"required":false}}}]',
  });
  const allowed = await service.closeStories({
    mode: "cleanup",
    cleanup: { scope: { beforeMonth: "2026-10" }, classes: ["A"] },
  });
  expect(allowed.level).toBe("W2");
  expect(allowed.preview.steps.map(({ target }) => target)).toEqual([
    "任务 #11",
  ]);
});
