import { expect, it } from "vitest";
import {
  buildVerifiedWorkbenchLink,
  formatNotificationDateTime,
  isVerifiedWorkbenchBase,
  isVerifiedWorkbenchLink,
} from "../../src/core/notification-contract.ts";
import { sanitizeNotificationInlineText } from "../../src/core/notification-privacy.ts";

it("通知时间按指定时区固定为 YYYY-MM-DD HH:mm，午夜从 00 开始", () => {
  const timestamp = Date.parse("2026-12-03T16:05:59Z");
  expect(formatNotificationDateTime(timestamp, "Asia/Shanghai")).toBe(
    "2026-12-04 00:05",
  );
  expect(formatNotificationDateTime(timestamp, "UTC")).toBe("2026-12-03 16:05");
});

it("通知字段合并空白并移除角括号、换行和不可见字符，按码点截断", () => {
  expect(
    sanitizeNotificationInlineText("  甲\u200B <font>\r\n> 乙\t丙  ", 40),
  ).toBe("甲 font 乙 丙");
  expect(sanitizeNotificationInlineText("甲😀乙", 2)).toBe("甲😀");
  for (const blank of [null, undefined, "", " \n", "<>"])
    expect(sanitizeNotificationInlineText(blank, 40)).toBeUndefined();
});

it.each([
  "患者资料",
  "姓名",
  "medical.record",
  "medical record",
  "123-4567",
  "https://fixture.invalid",
  "任务 @alice",
  '{"payload":true}',
  "内部通知样本密钥",
])("通知字段拒绝敏感标签、联系信息、链接与配置凭据 %#", (text) => {
  expect(
    sanitizeNotificationInlineText(text, 40, {
      BZT_WECOM_APP_SECRET: "内部通知样本密钥",
    }),
  ).toBeUndefined();
});

it("工作台基准地址禁止查询参数，直达链接仅放行白名单深链参数并拒绝开放重定向与公网域名", () => {
  const base = "https://work.internal.example/workbench/";
  expect(isVerifiedWorkbenchBase(base, false)).toBe(true);
  expect(isVerifiedWorkbenchBase(`${base}?view=task-deadline`, false)).toBe(
    false,
  );
  expect(isVerifiedWorkbenchBase(`${base}#task-deadline`, false)).toBe(false);
  expect(
    isVerifiedWorkbenchBase("https://erp.zoesoft.com.cn/workbench", false),
  ).toBe(false);

  const deadlineLink = buildVerifiedWorkbenchLink(base, {
    view: "task-deadline",
    taskId: 37,
  });
  expect(deadlineLink).toBe(
    "https://work.internal.example/workbench/?view=task-deadline&taskId=37",
  );
  expect(isVerifiedWorkbenchLink(deadlineLink!, base, false)).toBe(true);
  expect(
    isVerifiedWorkbenchLink(
      "https://work.internal.example/workbench/?view=task-deadline",
      base,
      false,
    ),
  ).toBe(true);
  expect(
    isVerifiedWorkbenchLink(
      "https://work.internal.example/workbench/?view=notifications-preview",
      base,
      false,
    ),
  ).toBe(true);

  for (const rejected of [
    `${base}?view=task-deadline&next=https://evil.example`,
    `${base}?view=task-deadline&taskId=0`,
    `${base}?view=task-deadline&taskId=37&view=other`,
    `${base}?view=other`,
    `${base}?view=task-deadline%26foo%3D1`,
    `${base}?view=task-deadline#task-deadline`,
    "https://work.internal.example/workbench/%2e%2e/admin",
    "https://work.internal.example/workbench/%2e/",
    "https://work.internal.example/workbench-other/?view=task-deadline&taskId=37",
    "https://erp.zoesoft.com.cn/workbench/?view=task-deadline&taskId=37",
  ]) {
    expect(isVerifiedWorkbenchLink(rejected, base, false), rejected).toBe(
      false,
    );
  }
  expect(
    isVerifiedWorkbenchBase(
      "https://work.internal.example/workbench/%2e%2e/admin",
      false,
    ),
  ).toBe(false);
});
