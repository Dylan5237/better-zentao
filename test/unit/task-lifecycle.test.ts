import { describe, expect, it } from "vitest";
import {
  assertEffortInput,
  assertSingleAssignee,
  assertTaskAccess,
  assertTaskDates,
  taskTransition,
} from "../../src/domain/task-lifecycle.ts";

const invalid = expect.objectContaining({ code: "INVALID_INPUT" });
const denied = expect.objectContaining({ code: "PERMISSION_DENIED" });

const transitions = [
  ["wait", "start", "doing"],
  ["wait", "cancel", "cancel"],
  ["doing", "pause", "pause"],
  ["doing", "cancel", "cancel"],
  ["doing", "finish", "done"],
  ["pause", "restart", "doing"],
  ["pause", "cancel", "cancel"],
  ["done", "close", "closed"],
  ["done", "activate", "doing"],
  ["cancel", "close", "closed"],
  ["cancel", "activate", "wait"],
  ["closed", "activate", "doing"],
] as const;

describe("B-01 任务状态和事实字段边界", () => {
  it.each(transitions)("%s + %s → %s", (status, action, target) => {
    expect(taskTransition(status, action)).toBe(target);
  });

  it("取消的任务允许显式恢复进行中，其他非法边拒绝", () => {
    expect(taskTransition("cancel", "activate", "doing")).toBe("doing");
    for (const apply of [
      () => taskTransition("done", "activate", "wait"),
      () => taskTransition("wait", "close"),
      () => taskTransition("changed", "start"),
      () => taskTransition("doing", "start"),
    ])
      expect(apply).toThrow(
        expect.objectContaining({ code: "RULE_VIOLATION" }),
      );
  });

  it("N08 单账号、有效日期、同日起止", () => {
    expect(assertSingleAssignee("acct_1")).toBe("acct_1");
    for (const account of [" ", "a,b", "a；b", "a、b", "a b"])
      expect(() => assertSingleAssignee(account)).toThrow(invalid);
    assertTaskDates("2028-02-29", "2028-02-29");
    assertTaskDates(null, "2028-02-29");
    expect(() => assertTaskDates("2027-02-29", null)).toThrow(invalid);
    expect(() => assertTaskDates(null, "2028-22-01")).toThrow(invalid);
    expect(() => assertTaskDates("2028-03-01", "2028-02-29")).toThrow(invalid);
  });

  it("实际工时和剩余须为正数且至多两位小数，禁止 AI 代填", () => {
    const input = { date: "2028-02-29", consumed: 0.25, left: 1 };
    assertEffortInput("cli", input);
    expect(() => assertEffortInput("ai", input)).toThrow(denied);
    for (const patch of [
      { date: "2027-02-29" },
      { consumed: 0 },
      { consumed: 0.005 },
      { consumed: Infinity },
      { left: -1 },
      { left: 0 },
      { left: NaN },
    ]) {
      expect(() => assertEffortInput("cli", { ...input, ...patch })).toThrow(
        invalid,
      );
    }
  });
});

describe("B-02 任务角色和对象范围", () => {
  const own = { own: true, team: false, design: false, designModule: false };
  it("开发人员只在本人范围，管理者只在对应团队或设计模块", () => {
    assertTaskAccess("RD", "subtasks", own);
    assertTaskAccess("RD", "transition", own);
    assertTaskAccess("RM", "assign", { ...own, own: false, team: true });
    assertTaskAccess("DM", "assign", {
      ...own,
      design: true,
      designModule: true,
    });
    assertTaskAccess("DS", "edit", { ...own, design: true });
    assertTaskAccess("QA_LEAD", "read", own);
    expect(() => assertTaskAccess("RD", "assign", own)).toThrow(denied);
    expect(() =>
      assertTaskAccess("RD", "edit", { ...own, own: false }),
    ).toThrow(denied);
    expect(() => assertTaskAccess("RM", "subtasks", own)).toThrow(denied);
    expect(() =>
      assertTaskAccess("DM", "assign", { ...own, designModule: true }),
    ).toThrow(denied);
    expect(() => assertTaskAccess("DS", "edit", own)).toThrow(denied);
    expect(() => assertTaskAccess("QA", "transition", own)).toThrow(denied);
    expect(() => assertTaskAccess("FB", "read", own)).toThrow(denied);
  });
});
