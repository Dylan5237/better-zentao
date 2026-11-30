import { expect, it } from "vitest";
import { createPortalLifecycle } from "../../src/services/portal-lifecycle.ts";
import { lifecycleHarness, spec } from "./lifecycle-harness.ts";

it("AI 使用正式变更许可的结构化字段，无法预检或确认写操作", async () => {
  const h = lifecycleHarness("memory", "manager", {
    stories: [
      {
        id: 31,
        product: 42,
        module: 2,
        title: "合成需求",
        status: "active",
        category: "feature",
        spec,
      },
    ],
    capabilities: [{ id: "story.change", state: "verified" }],
  });
  const runtime = createPortalLifecycle({ ...h, role: "DM", channel: "ai" });
  await expect(runtime.authorizeForm("story_change", 31)).resolves.toEqual(
    new Set([
      "title",
      "spec.background",
      "spec.scope",
      "spec.notInScope",
      "spec.designRef.doc",
      "spec.designRef.section",
      "spec.designRef.version",
      "verify",
      "comment",
    ]),
  );
  await expect(
    runtime.invoke(
      { kind: "story", action: "change" },
      {
        storyId: 31,
        spec: { scope: "人工表单之外的变更" },
      },
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    runtime.confirm(
      "story",
      { opId: "synthetic", previewAck: true },
      async () => {},
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(
    h.store.operations.listRecent("manager", h.provider.instanceHash, 10),
  ).toEqual([]);
  expect(h.writes()).toBe(0);
});

it("AI 任务改派候选只接受当前任务团队的单个稳定账号", async () => {
  const h = lifecycleHarness("memory", "lead", {
    tasks: [
      {
        id: 11,
        product: 42,
        module: 2,
        story: 31,
        execution: 7,
        name: "合成任务",
        status: "doing",
        assignedTo: "dev",
        type: "devel",
      },
    ],
    capabilities: [{ id: "task.assign", state: "verified" }],
  });
  const runtime = createPortalLifecycle({ ...h, role: "RM", channel: "ai" });
  await expect(runtime.authorizeForm("task_assign", 11)).resolves.toEqual(
    new Set(["assignedTo"]),
  );
  const form = {
    formId: "task_assign:11",
    tool: "task_assign" as const,
    revision: 1,
    targetObjectId: 11,
    fields: {},
    userEditedFields: [],
  };
  await expect(
    runtime.validateFormCandidate(form, "assignedTo", "other"),
  ).resolves.toEqual({ ok: true });
  for (const outside of ["feedback", "other,dev", "同事4"]) {
    await expect(
      runtime.validateFormCandidate(form, "assignedTo", outside),
    ).resolves.toMatchObject({ ok: false });
  }
  expect(
    h.store.operations.listRecent("lead", h.provider.instanceHash, 10),
  ).toEqual([]);
  expect(h.writes()).toBe(0);
});

it("普通任务 AI 按登录职责和激活需求授权，并核对当前执行计划范围", async () => {
  const h = lifecycleHarness("memory", "lead", {
    products: [
      {
        id: 42,
        name: "示例",
        modules: [{ id: 2, name: "查询" }],
        projects: [8],
      },
    ],
    stories: [
      {
        id: 31,
        product: 42,
        module: 2,
        title: "合成需求",
        status: "active",
        category: "feature",
        executions: [7],
      },
    ],
    capabilities: [{ id: "task.create", state: "verified" }],
  });
  const runtime = createPortalLifecycle({ ...h, role: "RM", channel: "ai" });
  await expect(runtime.authorizeForm("task_create", 31)).resolves.toEqual(
    new Set(["name", "estStarted", "deadline", "estimate"]),
  );
  const form = {
    formId: "task_create:31",
    tool: "task_create" as const,
    targetObjectId: 31,
    revision: 1,
    fields: { execution: "7" },
    userEditedFields: [],
  };
  await expect(
    runtime.validateFormCandidate(form, "deadline", "2026-11-20"),
  ).resolves.toEqual({ ok: true });
  for (const execution of ["", "999"]) {
    await expect(
      runtime.validateFormCandidate(
        { ...form, fields: { execution } },
        "deadline",
        "2026-11-20",
      ),
    ).resolves.toMatchObject({ ok: false });
  }
  await expect(
    runtime.validateFormCandidate(form, "deadline", "2026-12-01"),
  ).resolves.toMatchObject({ ok: false });
  await expect(
    runtime.validateFormCandidate(form, "execution", "7"),
  ).resolves.toMatchObject({ ok: false });
  const disabled = createPortalLifecycle({
    ...h,
    config: {
      ...h.config,
      write: { ...h.config.write, disableCapabilities: ["task.create"] },
    },
    role: "RM",
    channel: "ai",
  });
  await expect(disabled.authorizeForm("task_create", 31)).resolves.toEqual(
    new Set(),
  );
  const denied = createPortalLifecycle({ ...h, role: "RD", channel: "ai" });
  await expect(denied.authorizeForm("task_create", 31)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
  await expect(
    runtime.invoke({ kind: "task", action: "create" }, {}),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(
    runtime.confirm(
      "task",
      { opId: "synthetic", previewAck: true },
      async () => {},
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(
    h.store.operations.listRecent("lead", h.provider.instanceHash, 10),
  ).toEqual([]);
  expect(h.writes()).toBe(0);
});
