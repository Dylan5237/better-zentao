import { describe, expect, it } from "vitest";
import {
  buildBugAcceptedMessage,
  buildBugReleasedMessage,
  evaluateBugReleaseAcceptance,
  extractHistoricalFeedbackHint,
  resolveBugFeedbackReporter,
} from "../../src/domain/bug-feedback.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const directory = [
  { account: "zhangsan", realname: "张三" },
  { account: "lisi", realname: "李四" },
  { account: "wangwu", realname: "工作五" },
];

describe("resolveBugFeedbackReporter（反馈人只认结构化文本）", () => {
  it.each([undefined, null, "", "   ", "\t\n"])(
    "空白反馈（%s）返回 missing",
    (feedbackBy) => {
      expect(resolveBugFeedbackReporter(feedbackBy, directory)).toEqual({
        status: "missing",
      });
    },
  );

  it("精确账号优先于同名显示名", () => {
    expect(
      resolveBugFeedbackReporter("zhangsan", [
        { account: "zhangsan", realname: "张三" },
        { account: "other", realname: "zhangsan" },
      ]),
    ).toEqual({ status: "resolved", account: "zhangsan" });
  });

  it("唯一精确显示名解析为对应账号，并去除首尾空白", () => {
    expect(resolveBugFeedbackReporter(" 张三 ", directory)).toEqual({
      status: "resolved",
      account: "zhangsan",
    });
  });

  it("同一显示名对应多个不同账号时按候选账号列为 ambiguous", () => {
    expect(
      resolveBugFeedbackReporter("张三", [
        { account: "b", realname: "张三" },
        { account: "a", realname: "张三" },
        { account: "c", realname: "张三" },
        { account: "a", realname: "张三" },
      ]),
    ).toEqual({ status: "ambiguous", candidates: ["a", "b", "c"] });
  });

  it("目录重复登记同一账号不算歧义", () => {
    expect(
      resolveBugFeedbackReporter("张三", [
        { account: "a", realname: "张三" },
        { account: "a", realname: "张三" },
        { account: "b", realname: "李四" },
      ]),
    ).toEqual({ status: "resolved", account: "a" });
  });

  it.each(["张三丰", "张", "xiaozhang", "Zhang San", "人员010"])(
    "未知或相似文本（%s）不做模糊匹配，返回 unresolved",
    (feedbackBy) => {
      expect(resolveBugFeedbackReporter(feedbackBy, directory)).toEqual({
        status: "unresolved",
      });
    },
  );

  it("账号比较区分大小写", () => {
    expect(resolveBugFeedbackReporter("ZhangSan", directory)).toEqual({
      status: "unresolved",
    });
  });
});

describe("extractHistoricalFeedbackHint（离线提示，永不发送）", () => {
  it("普通括号只采用有效目录唯一实名且保留显式反馈标记优先级", () => {
    const people = [
      { account: "alice", realname: "爱丽丝" },
      { account: "bob", realname: "同名" },
      { account: "carol", realname: "同名" },
    ];
    expect(
      extractHistoricalFeedbackHint("【同名】【闲聊】 [爱丽丝] 示例", people),
    ).toEqual({ status: "needs_manual_confirm", candidateText: "爱丽丝" });
    expect(
      extractHistoricalFeedbackHint("【爱丽丝】 反馈人: bob", people),
    ).toMatchObject({ candidateText: "bob" });
    expect(extractHistoricalFeedbackHint("【同名】【alice】", people)).toEqual({
      status: "none",
    });
    expect(extractHistoricalFeedbackHint("【爱丽丝】")).toEqual({
      status: "none",
    });
  });
  it.each([
    ["【反馈人：张三】页面异常", "张三"],
    ["[反馈:张三] 导出失败", "张三"],
    ["反馈人: 张三 复核", "张三"],
    ["反馈人： 李四", "李四"],
  ])("解析历史标题 %s", (title, candidateText) => {
    expect(extractHistoricalFeedbackHint(title)).toEqual({
      status: "needs_manual_confirm",
      candidateText,
    });
  });

  it.each([
    ["无反馈标记的标题", "页面异常"],
    ["空标题", ""],
    ["括号内为空", "【反馈人：】页面异常"],
    ["不是反馈人的括号", "【研发】页面异常"],
  ])("%s 返回 none", (_label, title) => {
    expect(extractHistoricalFeedbackHint(title)).toEqual({ status: "none" });
  });
});

const resolvedBug = {
  id: 7001,
  product: 42,
  status: "resolved",
  resolution: "fixed",
  resolvedBuildId: 3001,
  deleted: false,
};

function release(
  overrides: Partial<{
    id: number;
    name: string;
    product: number;
    status: string | null;
    deleted: boolean;
    buildIds: number[];
  }> = {},
) {
  return {
    id: 501,
    name: "示例版本甲",
    product: 42,
    status: "normal",
    deleted: false,
    buildIds: [3001],
    ...overrides,
  };
}

describe("evaluateBugReleaseAcceptance（四道门）", () => {
  it.each([0, -1])("M19 非正构建 ID %i 即使有发布也不可验收", (id) => {
    expect(
      evaluateBugReleaseAcceptance(
        {
          product: 42,
          status: "resolved",
          resolution: "fixed",
          resolvedBuildId: id,
          deleted: false,
        },
        [
          {
            id: 1,
            name: "离线版本",
            product: 42,
            status: "normal",
            buildIds: [id],
            deleted: false,
          },
        ],
      ),
    ).toEqual({ eligible: false, reason: "missing_resolved_build" });
  });
  it("四道门全部成立时给出发布编号、名称与构建", () => {
    expect(evaluateBugReleaseAcceptance(resolvedBug, [release()])).toEqual({
      eligible: true,
      releaseId: 501,
      releaseName: "示例版本甲",
      resolvedBuildId: 3001,
    });
  });

  it("已删除或未修复的 Bug 被第一道门拦住", () => {
    expect(
      evaluateBugReleaseAcceptance({ ...resolvedBug, deleted: true }, [
        release(),
      ]),
    ).toEqual({ eligible: false, reason: "bug_deleted" });
    expect(
      evaluateBugReleaseAcceptance({ ...resolvedBug, resolution: "wontfix" }, [
        release(),
      ]),
    ).toEqual({ eligible: false, reason: "bug_not_fixed" });
  });

  it("构建为 null 或 trunk 被第二道门拦住", () => {
    expect(
      evaluateBugReleaseAcceptance({ ...resolvedBug, resolvedBuildId: null }, [
        release(),
      ]),
    ).toEqual({ eligible: false, reason: "missing_resolved_build" });
    expect(
      evaluateBugReleaseAcceptance(
        { ...resolvedBug, resolvedBuildId: "trunk" },
        [release()],
      ),
    ).toEqual({ eligible: false, reason: "missing_resolved_build" });
  });

  it("不同产品、已删除或不含该构建的发布不算匹配", () => {
    for (const releases of [
      [release({ product: 43 })],
      [release({ deleted: true })],
      [release({ buildIds: [3002] })],
      [],
    ])
      expect(evaluateBugReleaseAcceptance(resolvedBug, releases)).toEqual({
        eligible: false,
        reason: "release_not_found",
      });
  });

  it.each(["wait", "fail", "terminate", null])(
    "发布状态 %s 不是已发布，第四道门拦住",
    (status) => {
      expect(
        evaluateBugReleaseAcceptance(resolvedBug, [release({ status })]),
      ).toEqual({ eligible: false, reason: "release_not_published" });
    },
  );

  it("同一构建命中多个发布时优先选择状态正常的版本", () => {
    expect(
      evaluateBugReleaseAcceptance(resolvedBug, [
        release({ id: 900, status: "terminate" }),
        release({ id: 700, status: "normal" }),
      ]),
    ).toEqual({
      eligible: true,
      releaseId: 700,
      releaseName: "示例版本甲",
      resolvedBuildId: 3001,
    });
  });

  it("多个正常发布按编号稳定取最小", () => {
    expect(
      evaluateBugReleaseAcceptance(resolvedBug, [
        release({ id: 820, name: "乙" }),
        release({ id: 810, name: "甲" }),
      ]),
    ).toMatchObject({ eligible: true, releaseId: 810, releaseName: "甲" });
  });
});

describe("通知模板只含编号与版本名", () => {
  it("受理模板只出现 Bug 编号", () => {
    expect(buildBugAcceptedMessage(7001)).toEqual({
      type: "text",
      content: "Bug #7001 已受理。",
    });
  });

  it("发布模板只出现 Bug 编号与发布名称", () => {
    expect(buildBugReleasedMessage(7002, "示例版本甲")).toEqual({
      type: "text",
      content:
        "Bug #7002 已在版本「示例版本甲」正式发布，请协助验收；如仍有问题请按原渠道反馈。",
    });
  });

  it("模板不携带标题、步骤或患者资料，且通过隐私扫描", () => {
    const messages = [
      buildBugAcceptedMessage(7003),
      buildBugReleasedMessage(7004, "示例版本乙"),
    ];
    const combined = JSON.stringify(messages);
    expect(combined).not.toContain("患者");
    expect(combined).not.toContain("张三");
    assertNoSensitiveData(messages);
  });
});
