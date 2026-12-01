import { describe, expect, it } from "vitest";
import {
  storyLifecycleContracts,
  taskLifecycleContracts,
} from "../../src/contracts/lifecycle/index.ts";
import { allTools } from "../../src/contracts/tools/index.ts";

describe("B-01 内部动作的严格输入边界", () => {
  it("对外 MCP 工具保持 19 个，内部动作不能补状态、扩字段或伪造渠道", () => {
    expect(Object.keys(allTools)).toHaveLength(19);
    expect(
      storyLifecycleContracts.story_edit.safeParse({
        storyId: 1,
        status: "active",
        title: "新标题",
      }).success,
    ).toBe(false);
    expect(
      storyLifecycleContracts.story_change.safeParse({
        storyId: 1,
        spec: { designRef: { doc: "概要设计" } },
      }).success,
    ).toBe(false);
    expect(
      storyLifecycleContracts.story_review.safeParse({
        storyId: 1,
        result: "pass",
      }).success,
    ).toBe(false);
    expect(
      storyLifecycleContracts.story_review.safeParse({
        storyId: 1,
        result: "pass",
        comment: "符合",
        channel: "gui",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_edit.safeParse({
        taskId: 1,
        name: "新任务",
        consumed: 1,
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_edit.safeParse({
        taskId: 1,
        name: "新任务",
        realStarted: "2026-11-21",
        finishedDate: "2026-11-22",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_transition.safeParse({
        taskId: 1,
        action: "start",
        activateTo: "doing",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_transition.safeParse({
        taskId: 1,
        action: "finish",
      }).success,
    ).toBe(true);
    const actual = {
      taskId: 1,
      realStarted: "2026-11-24 10:12:30",
      left: 1.25,
    };
    expect(
      taskLifecycleContracts.task_transition.safeParse({
        ...actual,
        action: "start",
      }).success,
    ).toBe(true);
    expect(
      taskLifecycleContracts.task_transition.safeParse({
        ...actual,
        action: "restart",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_transition.safeParse({
        ...actual,
        action: "start",
        consumed: 0,
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_record_effort.safeParse({
        taskId: 1,
        date: "2026-11-24",
        consumed: 1,
        left: 0,
        work: "处理联调",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_create_subtasks.safeParse({
        parentId: 1,
        subtasks: [],
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "dev",
        name: "补建任务",
        assignedTo: "dev",
        estStarted: "2026-11-24",
        deadline: "2026-11-28",
      }).success,
    ).toBe(true);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "dev",
        name: "补建任务",
        assignedTo: "dev",
      }).success,
    ).toBe(true);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "dev",
        name: "补建任务",
        assignedTo: "dev",
        estStarted: "2026-11-24",
      }).success,
    ).toBe(true);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "dev",
        name: "补建任务",
        assignedTo: "dev",
        deadline: "2026-11-28",
      }).success,
    ).toBe(true);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "unknown",
        name: "补建任务",
        assignedTo: "dev",
        estStarted: "2026-11-24",
        deadline: "2026-11-28",
      }).success,
    ).toBe(false);
    expect(
      taskLifecycleContracts.task_create.safeParse({
        storyId: 1,
        execution: 2,
        stage: "dev",
        name: "补建任务",
        assignedTo: "dev",
        estStarted: "2026-11-28",
        deadline: "2026-11-24",
      }).success,
    ).toBe(false);
    for (const extra of [
      { type: "devel" },
      { pri: 1 },
      { desc: "<p>[bzt:stage=dev]</p>" },
      { parent: 3 },
      { status: "doing" },
      { consumed: 1 },
    ])
      expect(
        taskLifecycleContracts.task_create.safeParse({
          storyId: 1,
          execution: 2,
          stage: "dev",
          name: "补建任务",
          assignedTo: "dev",
          estStarted: "2026-11-24",
          deadline: "2026-11-28",
          ...extra,
        }).success,
      ).toBe(false);
  });
});
