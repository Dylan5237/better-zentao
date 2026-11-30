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
