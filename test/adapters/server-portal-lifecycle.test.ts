import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { startPortal } from "../../src/adapters/web/server.ts";
import { preparedOperationSchema } from "../../src/contracts/operation.ts";
import type { ModelTransport } from "../../src/services/ai/model-gateway.ts";
import { loginPortal } from "../../src/services/portal.ts";
import {
  browser,
  confirmation,
  login,
  operation,
  password,
  tokenPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture({ lifecycle: true });
const fetchPortal = globalThis.fetch;
const history = "/api/lifecycle/story/history";
const comment = "/api/lifecycle/story/comment";
const taskDetail = "/api/lifecycle/task/detail";
const closeTask = "/api/lifecycle/task/transition";
const storyCatalog = "/api/lifecycle/story/candidates";
const story = { storyId: 101 };
const task = { taskId: 117 };
const storyForm = (input: unknown = story, role = "DM") => ({ role, input });
const taskForm = (input: unknown = task, role = "RM") => ({ role, input });
const attempt = { ...story, comment: "请人工复核" };
const close = { ...task, action: "close" };
const businessWrites = () =>
  fixture
    .upstream()
    .requests.filter(
      ({ method, path }) => method !== "GET" && path !== tokenPath,
    );

async function configure(
  roles: Record<string, string[]> = {
    DM: ["alice"],
    DS: ["bob"],
    RM: ["alice"],
  },
) {
  await Promise.all(
    (["instanceA", "instanceB"] as const).map((instance) =>
      writeFile(
        fixture.teamPath(instance),
        JSON.stringify({
          roles: { PM: ["alice"], RD: ["bob"], QA_LEAD: ["bob"], ...roles },
          products: {
            29: { name: "合成产品", state: "runtime", projects: [6] },
          },
          modules: {
            "29:3": {
              name: "模块",
              designLead: "alice",
              devLead: "alice",
              team: "dev",
            },
          },
          teams: {
            dev: { name: "合成研发组", lead: "alice", members: ["bob"] },
          },
        }),
      ),
    ),
  );
}

it("需求关闭只为已验证的取消原因给出可确认预览", async () => {
  await configure();
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  fixture.upstream().instances.instanceA.story.status = "active";
  const closeStory = (closedReason: string) =>
    client.call({
      role: "DM",
      tool: "close_stories",
      input: {
        mode: "story",
        storyIds: [101],
        closedReason,
        comment: "业务说明",
      },
    });
  for (const reason of ["done", "duplicate", "postponed", "willnotdo"]) {
    const unavailable = await closeStory(reason);
    expect(unavailable.status, JSON.stringify(unavailable.body)).toBe(200);
    expect(unavailable.body).toMatchObject({
      level: "W0",
      opId: "",
      requiresPreviewAck: false,
      preview: { steps: [] },
      warnings: [
        {
          code: "CAPABILITY_UNVERIFIED",
          message: expect.stringMatching(
            /https:\/\/instancea\.invalid\/story-view-101\.html/u,
          ),
        },
      ],
    });
  }
  expect((await closeStory("cancel")).body).toMatchObject({
    level: "W2",
    requiresPreviewAck: true,
    preview: {
      steps: [
        {
          action: "story.close",
          fields: { closedReason: { value: "cancel" } },
        },
        { action: "task.close" },
      ],
    },
  });
  expect(businessWrites()).toEqual([]);
});

it("八类门户职责仍可常规提需并预览 L3，DM 与 DS 可提交表格预检", async () => {
  const roles = ["FB", "PM", "PJ", "DM", "DS", "RM", "RD", "QA"];
  await configure(Object.fromEntries(roles.map((role) => [role, ["alice"]])));
  const client = browser(await fixture.start({ readOnly: false }));
  const session = await login(client);
  expect(session.body).toMatchObject({
    roles: roles.map((id) =>
      expect.objectContaining({
        id,
        actions: expect.arrayContaining(["create_story"]),
      }),
    ),
  });
  const draft = {
    product: 29,
    module: 3,
    title: "合成常规提需",
    category: "feature",
    spec: { background: "合成背景", scope: "合成范围" },
    verify: "合成验收",
  };
  const steps = [
    { action: "story.create", fields: { status: { value: "draft" } } },
    { action: "story.edit", fields: { plan: { value: 81 } } },
  ];
  for (const role of roles) {
    const products = await client.send("/api/intake/candidates", {
      role,
      input: { kind: "product", mode: "standard" },
    });
    expect(products.body).toMatchObject({
      ok: true,
      kind: "product",
      items: expect.arrayContaining([expect.objectContaining({ id: 29 })]),
    });
    const preview = await client.call({
      role,
      tool: "create_story",
      input: draft,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ level: "W2", preview: { steps } });
  }
  for (const role of ["DM", "DS"]) {
    const batch = await client.call({
      role,
      tool: "import_stories",
      input: { source: { kind: "table", rows: [draft] } },
    });
    expect(batch.status, JSON.stringify(batch.body)).toBe(200);
    expect(batch.body).toMatchObject({ level: "W2", preview: { steps } });
  }
  expect(businessWrites()).toEqual([]);
});

it("CR-010 生命周期入口要求登录和同源 CSRF，读回真实对象并展示实际门禁", async () => {
  await configure();
  const server = await fixture.start({ readOnly: false });
  const client = browser(server);
  const moduleAsset = await client.send("/lifecycle-views.js");
  expect(moduleAsset.status).toBe(200);
  expect(moduleAsset.headers.get("content-type")).toContain("text/javascript");
  expect((await client.send(history, storyForm())).status).toBe(401);
  await login(client);
  expect((await client.send(history)).status).toBe(405);
  expect(
    (await client.send(history, storyForm(), { "X-Bzt-Csrf": "wrong" })).status,
  ).toBe(403);
  expect(
    (
      await client.send(history, storyForm(), {
        Origin: "https://wrong.invalid",
      })
    ).status,
  ).toBe(403);
  expect(
    (await client.send(history, { ...storyForm(), account: "bob" })).status,
  ).toBe(400);
  expect((await client.send(history, storyForm(story, "RD"))).status).toBe(403);
  const details = await client.send(history, storyForm());
  expect(details.body).toMatchObject({
    nativeStatus: "draft",
    history: [],
    actions: expect.arrayContaining([
      expect.objectContaining({
        action: "edit",
        enabled: true,
        fields: ["plan", "version"],
      }),
      expect.objectContaining({
        action: "change",
        enabled: false,
        reason: expect.any(String),
      }),
      expect.objectContaining({ action: "comment", enabled: true }),
    ]),
  });
  expect(JSON.stringify(details.body)).not.toContain(
    "synthetic-upstream-private",
  );
  expect(details.body).toMatchObject({ links: [{ id: 102, type: "story" }] });
  const { actions } = z
    .object({
      actions: z.array(z.record(z.string(), z.unknown())),
    })
    .parse(details.body);
  expect(
    actions.find(({ action }) => action === "submit-review"),
  ).toMatchObject({
    enabled: false,
    code: "CAPABILITY_UNVERIFIED",
  });
  expect(
    actions.find(({ action, kind }) => action === "unlink" && kind === "story"),
  ).toMatchObject({
    enabled: false,
    code: "CAPABILITY_UNVERIFIED",
  });
  for (const [action, input] of [
    ["submit-review", story],
    ["unlink", { ...story, kind: "story", targetId: 102 }],
  ] as const) {
    const disabled = await client.send(
      "/api/lifecycle/story/" + action,
      storyForm(input),
    );
    expect(disabled.body).toMatchObject({ code: "CAPABILITY_UNVERIFIED" });
  }
  const plan = await client.send(
    storyCatalog,
    storyForm({ ...story, kind: "plan" }),
  );
  expect(plan.body).toMatchObject({
    ok: true,
    kind: "plan",
    completeness: "complete",
    gaps: [],
    items: [
      expect.objectContaining({
        id: 81,
        kind: "plan",
        title: "【负责人】模块-2026年11月",
      }),
    ],
  });
  const detailsTask = await client.send(taskDetail, taskForm());
  expect(detailsTask.body).toMatchObject({
    id: 117,
    effort: { estimate: 3, consumed: 2, left: 0, records: [] },
    actions: expect.arrayContaining([
      expect.objectContaining({
        action: "transition",
        transition: "close",
        enabled: true,
      }),
      expect.objectContaining({
        action: "transition",
        transition: "finish",
        enabled: false,
        code: "CAPABILITY_DISABLED",
      }),
      expect.objectContaining({
        action: "record-effort",
        enabled: false,
        code: "CAPABILITY_CLI_ONLY",
      }),
    ]),
  });
  const qa = browser(server);
  await login(qa, "instanceA", "bob");
  expect((await qa.send(taskDetail, taskForm(task, "QA"))).status).toBe(200);
  expect(
    (await client.call({ role: "RM", tool: "get_task_detail", input: task }))
      .status,
  ).toBe(403);
  expect(
    (await client.send(closeTask, taskForm({ ...task, action: "finish" })))
      .body,
  ).toMatchObject({ code: "CAPABILITY_DISABLED" });
  const startTask = {
    ...task,
    action: "start",
    realStarted: "2026-11-26 08:30:00",
    left: 2,
  };
  expect(
    (await client.send(closeTask, taskForm(startTask))).body,
  ).toMatchObject({ code: "CAPABILITY_UNVERIFIED" });
  expect(
    (await client.send(closeTask, taskForm({ ...startTask, consumed: 0 })))
      .body,
  ).toMatchObject({ code: "INVALID_INPUT" });
  expect(
    (
      await client.send(
        "/api/lifecycle/task/record-effort",
        taskForm({
          ...task,
          date: "2026-11-26",
          consumed: 1,
          left: 0,
        }),
      )
    ).body,
  ).toMatchObject({ code: "CAPABILITY_CLI_ONLY" });
  expect(businessWrites()).toEqual([]);
});

it("本机门户登录后走同一生命周期预检与确认，重新登录后旧预检失效", async () => {
  await configure();
  const upstream = fixture.upstream();
  const clock = () => Date.UTC(2026, 10, 26, 1) + offset;
  let offset = 0;
  const portal = await startPortal({
    port: 0,
    clock,
    login: (account, secret) =>
      loginPortal(
        {
          clock,
          logSink: () => {},
          env: {
            BZT_CONFIG: fixture.teamPath("instanceA"),
            BZT_HOME: fixture.root(),
            ZENTAO_BASE_URL: upstream.instances.instanceA.baseUrl,
          },
        },
        account,
        secret,
      ),
  });
  let cookie = "";
  const send = (path: string, input: unknown) =>
    fetchPortal(portal.url + path, {
      method: "POST",
      headers: {
        Origin: portal.url,
        "Content-Type": "application/json",
        Cookie: cookie,
        "X-Bzt-Account": "alice",
      },
      body: JSON.stringify(input),
    });
  const signIn = async () => {
    const response = await send("/api/login", { account: "alice", password });
    expect(response.status).toBe(200);
    cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  };
  try {
    expect((await fetchPortal(portal.url + "/lifecycle-views.js")).status).toBe(
      200,
    );
    await signIn();
    expect((await send(history, storyForm())).status).toBe(200);
    const makePreview = async () =>
      preparedOperationSchema.parse(
        await (await send(comment, storyForm(attempt))).json(),
      );
    const first = await makePreview();
    const confirm = (opId: string) =>
      send("/api/call", { ...confirmation(opId), role: "DM" });
    expect((await send("/api/logout", {})).status).toBe(200);
    await signIn();
    offset += 3001;
    expect((await confirm(first.opId)).status).toBe(403);
    const second = await makePreview();
    offset += 3001;
    expect(await (await confirm(second.opId)).json()).toMatchObject({
      status: "confirmed",
    });
    expect(businessWrites()).toEqual([
      expect.objectContaining({
        account: "alice",
        path: "/api.php/v2/action/comment",
      }),
    ]);
  } finally {
    await portal.close();
  }
});

it("原位预检、人工确认和回执保持登录会话、实例、账号、职责、服务一致", async () => {
  await configure();
  const started = await fixture.start({ readOnly: false });
  const active = browser(started);
  const sameAccount = browser(started);
  const otherInstance = browser(started);
  const otherAccount = browser(started);
  await Promise.all([
    login(active),
    login(sameAccount),
    login(otherInstance, "instanceB"),
    login(otherAccount, "instanceA", "bob"),
  ]);
  const preview = await active.send(comment, storyForm(attempt));
  expect(preview.status).toBe(200);
  const { opId, level } = preparedOperationSchema.parse(preview.body);
  expect(level).toBe("W2");
  const confirm = { ...confirmation(opId), role: "DM" };
  const receipt = { ...operation(opId), role: "DM" };
  expect((await active.call(receipt)).status).toBe(200);
  expect((await active.call(confirm)).body).toMatchObject({
    code: "PREVIEW_TOO_FAST",
  });
  fixture.advance(3001);
  expect((await sameAccount.call(receipt)).status).toBe(403);
  for (const response of await Promise.all([
    active.call({ ...confirm, role: "PM" }),
    sameAccount.call(confirm),
    otherInstance.call(confirm),
    otherAccount.call(confirm),
  ]))
    expect(response.status).toBe(403);
  expect(
    (
      await active.call({
        ...confirm,
        input: { opId, previewAck: true, excludeSteps: [1] },
      })
    ).status,
  ).toBe(400);
  expect(businessWrites()).toEqual([]);
  const applied = await active.call(confirm);
  expect(applied.body).toMatchObject({
    status: "confirmed",
    steps: [{ action: "story.comment", state: "done" }],
  });
  expect((await active.call(receipt)).body).toMatchObject({
    data: { opId, status: "confirmed" },
  });
  const beforeReplay = fixture.upstream().requests.length;
  expect((await active.call(confirm)).body).toMatchObject({
    opId,
    status: "confirmed",
  });
  expect((await sameAccount.call(receipt)).status).toBe(403);
  expect((await sameAccount.call(confirm)).status).toBe(403);
  expect(fixture.upstream().requests).toHaveLength(beforeReplay);
  expect(businessWrites()).toEqual([
    expect.objectContaining({
      account: "alice",
      instanceId: "instanceA",
      path: "/api.php/v2/action/comment",
    }),
  ]);
  const recorded = await active.send(history, storyForm());
  expect(recorded.body).toMatchObject({
    history: [
      expect.objectContaining({
        actor: "alice",
        comment: attempt.comment,
        untrusted: true,
      }),
    ],
  });
});

it("确认在途期间会话登出，生命周期操作零派发", async () => {
  await configure();
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const pending = await client.send(comment, storyForm(attempt));
  const { opId } = preparedOperationSchema.parse(pending.body);
  fixture.advance(3001);
  const paused = fixture.upstream().pauseNextDetail("/api.php/v2/story/view");
  const confirm = client.call({ ...confirmation(opId), role: "DM" });
  try {
    await Promise.race([
      paused.started,
      confirm.then(() => {
        throw new Error("确认在对象回读前意外结束。");
      }),
    ]);
    expect((await client.send("/api/logout", {})).status).toBe(200);
  } finally {
    paused.release();
  }
  const rejected = await confirm;
  expect(rejected.status).toBe(401);
  expect(businessWrites()).toEqual([]);
});

it("任务预检和确认调用任务服务，团队配置失效即拦截", async () => {
  await configure();
  const client = browser(await fixture.start({ readOnly: false }));
  await login(client);
  const first = await client.send(closeTask, taskForm(close));
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  const { opId } = preparedOperationSchema.parse(first.body);
  fixture.advance(3001);
  await configure({ DM: ["alice"], DS: ["bob"], RM: ["bob"] });
  expect((await client.call(confirmation(opId))).status).toBe(403);
  expect(businessWrites()).toEqual([]);
  await configure();
  const second = await client.send(closeTask, taskForm(close));
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  fixture.advance(3001);
  const prepared = preparedOperationSchema.parse(second.body);
  const applied = await client.call(confirmation(prepared.opId));
  expect(applied.body).toMatchObject({
    status: "confirmed",
    steps: [{ action: "task.close", state: "done" }],
  });
  expect(businessWrites()).toEqual([
    expect.objectContaining({
      account: "alice",
      path: "/api.php/v2/task/close",
    }),
  ]);
  expect((await client.send(taskDetail, taskForm())).body).toMatchObject({
    status: "closed",
  });
});

it("只读允许读取生命周期且准确描述写保护，正文标签不能授予他人维护权限", async () => {
  await configure();
  const readonlyServer = await fixture.start({ readOnly: true });
  const readOnly = browser(readonlyServer);
  await login(readOnly);
  expect((await readOnly.send(history, storyForm())).body).toMatchObject({
    actions: expect.arrayContaining([
      expect.objectContaining({
        action: "comment",
        enabled: false,
        code: "PERMISSION_DENIED",
      }),
    ]),
  });
  expect((await readOnly.send(comment, storyForm(attempt))).status).toBe(403);
  expect(
    (await readOnly.send(storyCatalog, storyForm({ ...story, kind: "plan" })))
      .status,
  ).toBe(403);
  await fixture.close(readonlyServer);

  const { story: live } = fixture.upstream().instances.instanceA;
  live.spec += "<p>[bzt:v1 maintainer=bob;receiver=alice]</p>";
  const foreign = browser(await fixture.start({ readOnly: false }));
  await login(foreign, "instanceA", "bob");
  expect((await foreign.send(comment, storyForm(attempt, "DS"))).status).toBe(
    403,
  );
  expect(
    (
      await foreign.send(
        storyCatalog,
        storyForm({ ...story, kind: "plan" }, "DS"),
      )
    ).status,
  ).toBe(403);
  expect(businessWrites()).toEqual([]);
});

it("AI 在正式需求编辑中只收到授权字段，并用该需求目录校验 L3 实体", async () => {
  await configure();
  const keyFile = join(fixture.root(), "master.key");
  await writeFile(keyFile, "35".repeat(32), "utf8");
  const transport = vi.fn<ModelTransport["send"]>(async () => ({
    kind: "ok",
    text: JSON.stringify({
      patches: [
        { field: "plan", value: "81" },
        { field: "title", value: "越权标题" },
        { field: "consumed", value: "5" },
      ],
    }),
  }));
  const client = browser(
    await fixture.start(
      {
        readOnly: false,
        ai: {
          enabled: true,
          masterKeyFile: keyFile,
          allowedGateways: [
            {
              origin: "https://model.invalid",
              pathPrefix: "/v1",
              allowInsecure: false,
              allowPrivateNetwork: false,
            },
          ],
          timeoutMs: 5000,
          maxTokens: 1024,
        },
      },
      { aiTransport: { send: transport } },
    ),
  );
  await login(client);
  expect(
    (
      await client.send("/api/ai/config", {
        baseUrl: "https://model.invalid/v1",
        protocol: "openai-compatible",
        modelId: "fixture",
        token: "fixture-token",
      })
    ).status,
  ).toBe(200);
  expect((await client.send("/api/ai/config/test", {})).status).toBe(200);
  transport.mockClear();
  const form = {
    formId: "story_edit:101",
    tool: "story_edit",
    targetObjectId: 101,
    revision: 1,
    fields: { storyId: "101", title: "不应外发", consumed: "5" },
    userEditedFields: [],
  };
  const request = {
    role: "PM",
    prompt: "帮我核对当前需求的计划",
    context: { view: "stories", selectedStoryId: 101, form },
  };
  const proposed = await client.send("/api/ai/copilot", request);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
  expect(proposed.body).toMatchObject({
    kind: "form_patch",
    proposal: {
      patches: [expect.objectContaining({ field: "plan", value: "81" })],
    },
  });
  expect(transport).toHaveBeenCalledOnce();
  expect(JSON.stringify(transport.mock.calls[0]?.[0].body)).not.toContain(
    "不应外发",
  );
  transport.mockResolvedValueOnce({
    kind: "ok",
    text: JSON.stringify({ patches: [{ field: "plan", value: "99" }] }),
  });
  const invalid = await client.send("/api/ai/copilot", request);
  expect(invalid.body).toMatchObject({
    kind: "form_patch",
    proposal: { patches: [] },
  });
  const wrongTarget = await client.send("/api/ai/copilot", {
    ...request,
    context: { ...request.context, selectedStoryId: 102 },
  });
  expect(wrongTarget.body).toMatchObject({ code: "PLAN_STALE" });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(businessWrites()).toEqual([]);
});
