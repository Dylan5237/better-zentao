import { expect, it } from "vitest";
import { taskDeadlineReason } from "../../src/core/task-deadline.ts";
import { taskNotifyPolicySchema } from "../../src/core/dto/task-notification.ts";
import {
  escapeHtmlField,
  escapeMarkdownField,
  sanitizeNotificationInlineText,
  sanitizeReviewEvidenceNote,
} from "../../src/core/notification-privacy.ts";
import { buildBugAcceptedMessage } from "../../src/domain/bug-feedback.ts";
import { taskPolicyConflicts } from "../../src/services/notification-admin.ts";

it("按实际归属隔离人员级冲突并校验继承的跨午夜静默区间", () => {
  const policy = taskNotifyPolicySchema.parse({
    global: { digestRunAt: "09:00", quietHours: ["22:00", "07:00"] },
    scopedOverrides: [
      {
        id: "project-one",
        instanceId: "one",
        scope: { type: "project_or_execution", projectId: 1 },
        policy: { digestRunAt: "06:00" },
      },
    ],
  });
  expect(
    taskPolicyConflicts(policy, [
      { account: "alice", instanceId: "one", project: 1 },
      { account: "alice", instanceId: "one", project: 2 },
      { account: "bob", instanceId: "one", project: 2 },
    ]),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        field: "digestRunAt_quiet_hours",
        accounts: ["alice"],
      }),
      expect.objectContaining({
        field: "digestRunAt",
        accounts: ["alice"],
        ruleIds: expect.arrayContaining(["global", "project-one"]),
      }),
    ]),
  );
});

it("兼容字符无法绕过隐私检查，受理模板使用当前进展说明", () => {
  expect(
    sanitizeNotificationInlineText("患\u0301者姓名：张三", 100),
  ).toBeUndefined();
  expect(
    sanitizeNotificationInlineText("号码１３８００１３８０００", 100),
  ).toBeUndefined();
  expect(escapeMarkdownField("*[甲]", 7)).toBe("\\*\\[甲");
  expect(escapeHtmlField("a&<", 8)).toBe("a&amp;");
  expect(buildBugAcceptedMessage(1).content).toContain(
    "后续处理进展可在禅道工作台查看。",
  );
});

it("screens zero-width characters and composed Latin accents", () => {
  expect(
    sanitizeNotificationInlineText("患\u200B者姓\u200B名：张三", 100),
  ).toBeUndefined();
  expect(
    sanitizeNotificationInlineText("Pátiént name: sample", 100),
  ).toBeUndefined();
});

it("validates a trimmed single-line deadline reason by code point", () => {
  expect(taskDeadlineReason.parse(" 😀好\n")).toBe("😀好");
  expect(taskDeadlineReason.safeParse("😀").success).toBe(false);
  expect(taskDeadlineReason.safeParse("前\n后").success).toBe(false);
  expect(taskDeadlineReason.safeParse("😀".repeat(500)).success).toBe(true);
  expect(taskDeadlineReason.safeParse("😀".repeat(501)).success).toBe(false);
});

it("accepts dates and line breaks in evidence while rejecting risky content", () => {
  expect(
    sanitizeReviewEvidenceNote(" 2026-12-07 电话核对\r\n\n2026/12/8 收到 "),
  ).toBe("2026-12-07 电话核对 2026/12/8 收到");
  for (const value of [
    "2026-12-07 123-4567",
    "<b>已收</b>",
    "患者姓名：张三",
    "a@example.invalid",
    "https://example.invalid",
    "已\u200B收",
    "已\t收",
  ])
    expect(() => sanitizeReviewEvidenceNote(value)).toThrow();
});
