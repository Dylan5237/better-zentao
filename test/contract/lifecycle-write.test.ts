import { describe, expect, it } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { linkRequirementStory } from "../../src/api/requirement-write.ts";
import { writeStory } from "../../src/api/story-write.ts";
import { writeTaskLifecycle } from "../../src/api/task-write.ts";
import { actionDtoFor } from "../../src/core/dto/action.ts";
import {
  storyActionReceiptDto,
  storyLinkReceiptDto,
} from "../../src/core/dto/story-write.ts";
import {
  subtaskReceiptDto,
  taskCommentReceiptDto,
} from "../../src/core/dto/task-write.ts";

// Deliberately unregistered: transport would fail if the capability gate were skipped.
const unreachable = {
  ...createZentaoReadClient({
    baseUrl: "https://lifecycle.invalid/",
    account: "synthetic",
    token: "synthetic",
    clock: () => 0,
  }),
};

describe("B-04 API candidates are fail-closed before HTTP client use", () => {
  it.each([
    "story.edit.fields",
    "story.change",
    "story.review",
    "story.reopen",
  ])("%s remains gated", async (capability) => {
    await expect(
      writeStory(unreachable, capability, 29, 1, {}),
    ).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
      details: { capability },
    });
  });
  it.each([
    "task.create.subtask",
    "task.edit",
    "task.assign",
    "task.start",
    "task.pause",
    "task.restart",
    "task.cancel",
    "task.activate",
    "task.comment",
    "task.recordEffort",
  ])("%s remains gated", async (capability) => {
    await expect(
      writeTaskLifecycle(unreachable, capability, 1, {}, { channel: "cli" }),
    ).rejects.toMatchObject({
      code: "CAPABILITY_UNVERIFIED",
      details: { capability },
    });
  });
  it("blocks requirement links and unconditionally disables task.finish", async () => {
    await expect(
      linkRequirementStory(
        unreachable,
        1,
        {},
        { opId: "fixture", instanceVersion: "22.6" },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNVERIFIED" });
    await expect(
      writeTaskLifecycle(unreachable, "task.finish", 1, {}, { channel: "cli" }),
    ).rejects.toMatchObject({ code: "CAPABILITY_DISABLED" });
  });
});

it("projects only exact singleton creation receipts and allowlisted action evidence", () => {
  expect(
    subtaskReceiptDto.parse({
      changes: { objectList: ["81"], credential: "hidden" },
      password: "hidden",
    }),
  ).toEqual({ id: 81 });
  expect(
    subtaskReceiptDto.safeParse({ changes: { objectList: [] } }).success,
  ).toBe(false);
  expect(
    subtaskReceiptDto.safeParse({ changes: { objectList: [1, 2] } }).success,
  ).toBe(false);
  expect(
    taskCommentReceiptDto.parse({
      status: "success",
      data: 4,
      token: "hidden",
    }),
  ).toEqual({ id: 4 });
  expect(
    storyLinkReceiptDto.parse({ status: "success", password: "hidden" }),
  ).toEqual({ status: "success" });
  expect(
    storyActionReceiptDto.parse({ result: "success", secret: "hidden" }),
  ).toBeUndefined();
  expect(storyActionReceiptDto.safeParse({ status: "fail" }).success).toBe(
    false,
  );
  const dto = actionDtoFor("Asia/Shanghai");
  const row = {
    id: 1,
    date: null,
    actor: { account: "synthetic", password: "hidden" },
    action: "Reviewed",
    extra: "pass",
    history: [
      { field: "status", old: "reviewing", new: "active", password: "hidden" },
      { field: "password", old: "hidden" },
    ],
  };
  expect(dto.parse(row)).toEqual({
    id: 1,
    date: null,
    actor: "synthetic",
    action: "Reviewed",
    reviewResult: "pass",
    history: [{ field: "status", old: "reviewing", new: "active" }],
  });
  expect(
    dto.parse({ ...row, action: "commented", extra: "reject", history: [] }),
  ).not.toHaveProperty("reviewResult");
  for (const extra of ["Pass|superReviewer", "Clarify|superReviewer", "PASS"])
    expect(dto.parse({ ...row, extra })).not.toHaveProperty("reviewResult");
});
