import { describe, expect, it } from "vitest";
import {
  buildBugAcceptedMessage,
  buildBugReleasedMessage,
  safeBugTitleForNotification,
  evaluateBugReleaseAcceptance,
  extractHistoricalFeedbackHint,
  resolveBugFeedbackReporter,
  resolveBugFeedbackReporters,
} from "../../src/domain/bug-feedback.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const directory = [
  { account: "zhangsan", realname: "张三" },
  { account: "lisi", realname: "李四" },
  { account: "wangwu", realname: "工作五" },
];

it("treats NFC and NFD spellings as the same identity evidence across directories", () => {
  expect(
    resolveBugFeedbackReporters(
      "Cafe\u0301, Café",
      [{ account: "alice", realname: "Café" }],
      false,
      [
        {
          principalKey: "wecom:external",
          displayName: "External",
          aliases: ["Cafe\u0301"],
        },
      ],
    ),
  ).toEqual({
    resolved: [],
    unresolved: [
      {
        token: "Café",
        reason: "ambiguous",
        candidates: ["alice", "wecom:external"],
      },
    ],
  });
  expect(
    resolveBugFeedbackReporter("Cafe\u0301", [
      { account: "alice", realname: "Café" },
    ]),
  ).toEqual({ status: "resolved", account: "alice" });
  expect(
    resolveBugFeedbackReporter(
      "Cafe\u0301",
      [{ account: "alice", realname: "Café" }],
      [{ principalKey: "wecom:external", displayName: "Café", aliases: [] }],
    ),
  ).toEqual({ status: "ambiguous", candidates: ["alice", "wecom:external"] });
});

it("M1-B joins exact identities without preferring any source on collision", () => {
  const users = [...directory, { account: "other", realname: "zhangsan" }];
  const external = [
    {
      principalKey: "wecom:z",
      displayName: "张三",
      aliases: ["共享", "外部一"],
    },
    {
      principalKey: "wecom:a",
      displayName: "企微二",
      aliases: ["共享", "企微二"],
    },
  ];
  expect(
    resolveBugFeedbackReporters(
      "zhangsan/张三、共享,外部一；企微二,未知",
      users,
      false,
      external,
    ),
  ).toEqual({
    resolved: [
      { token: "外部一", account: "wecom:z" },
      { token: "企微二", account: "wecom:a" },
    ],
    unresolved: [
      {
        token: "zhangsan",
        reason: "ambiguous",
        candidates: ["other", "zhangsan"],
      },
      {
        token: "张三",
        reason: "ambiguous",
        candidates: ["wecom:z", "zhangsan"],
      },
      {
        token: "共享",
        reason: "ambiguous",
        candidates: ["wecom:a", "wecom:z"],
      },
      { token: "未知", reason: "unresolved" },
    ],
  });
  expect(
    safeBugTitleForNotification("【外部一】[企微二] 列表加载异常", {
      directory,
      externalPrincipals: external,
    }),
  ).toEqual({ text: "列表加载异常", redacted: false });
});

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

it("容量边界与 HTML 实体只将可疑片段留待人工确认", () => {
  const accounts = [
    { account: "alice", realname: "甲" },
    { account: "bob", realname: "乙" },
    { account: "x".repeat(94), realname: "丙" },
  ];
  expect(resolveBugFeedbackReporters("alice,bo&amp;b,bob", accounts)).toEqual({
    resolved: [
      { token: "alice", account: "alice" },
      { token: "bob", account: "bob" },
    ],
    unresolved: [{ token: "bo&amp;b", reason: "unresolved" }],
  });
  expect(
    resolveBugFeedbackReporters("alice," + "x".repeat(94), accounts),
  ).toMatchObject({
    resolved: [{ account: "alice" }],
    unresolved: [{ token: "x".repeat(94) }],
  });
  expect(
    resolveBugFeedbackReporters("alice,bob," + "字".repeat(100), accounts)
      .resolved,
  ).toEqual([]);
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

describe("Bug 通知标题与 Markdown", () => {
  const directory = [{ account: "alice", realname: "爱丽丝" }];

  it.each([
    "【反馈人：爱丽丝】 [反馈:alice] 反馈人: alice 导出失败",
    "【爱丽丝】[alice] 导出失败",
  ])("剥离标题开头的反馈人标记 %s", (title) => {
    expect(safeBugTitleForNotification(title, { directory })).toEqual({
      text: "导出失败",
      redacted: false,
    });
  });

  it("保留功能模块前缀，清洗控制字符、标签和换行", () => {
    expect(
      safeBugTitleForNotification("【报表中心】<font>导出\n> 失败\u200b", {
        directory,
      }),
    ).toEqual({
      text: "【报表中心】 font 导出 失败",
      redacted: false,
    });
    expect(safeBugTitleForNotification("【爱丽丝】导出失败")?.text).toBe(
      "【爱丽丝】导出失败",
    );
  });

  it.each([
    "患者信息",
    "编号 123-4567",
    "medical-record",
    "【反馈人：甲】[{code: 1}]",
    "导出 https://example.invalid",
    "转发 a@example.invalid",
  ])("敏感标题仅返回降级文案 %s", (title) => {
    expect(safeBugTitleForNotification(title)).toEqual({
      text: "标题含敏感信息，请到工作台查看",
      redacted: true,
    });
  });

  it("空标题不返回文案，长标题按 60 个 Unicode 码点裁剪", () => {
    expect(safeBugTitleForNotification(undefined)).toBeUndefined();
    expect(safeBugTitleForNotification(" \t ")).toBeUndefined();
    expect(safeBugTitleForNotification("【反馈人：甲】 <> ")).toBeUndefined();
    expect(safeBugTitleForNotification("😀".repeat(61))?.text).toBe(
      "😀".repeat(59) + "…",
    );
  });

  it("受理模板显示安全字段和固定三段文案", () => {
    expect(
      buildBugAcceptedMessage(7001, {
        productName: "<报表平台>",
        title: "【爱丽丝】导出失败",
        moduleName: "日报\n列表",
        directory,
      }),
    ).toEqual({
      type: "markdown",
      content: [
        "**【Bug 已受理】报表平台**",
        "> 问题：#7001 导出失败",
        "> 模块：日报 列表",
        '> 状态：<font color="info">已受理</font>',
        "您反馈的问题已确认为 BUG，已受理。",
        '<font color="comment">后续处理进展可在禅道工作台查看。</font>',
      ].join("\n"),
    });
    expect(buildBugAcceptedMessage(7001)).toEqual({
      type: "markdown",
      content: [
        "**【Bug 已受理】反馈进度更新**",
        "> 编号：Bug #7001",
        '> 状态：<font color="info">已受理</font>',
        "您反馈的问题已确认为 BUG，已受理。",
        '<font color="comment">后续处理进展可在禅道工作台查看。</font>',
      ].join("\n"),
    });
  });

  it("发布模板降级敏感标题和版本名，省略不安全的产品和模块", () => {
    expect(
      buildBugReleasedMessage(7002, "患者版本", {
        productName: "患者服务",
        moduleName: "检索 1234567",
        title: "异常描述",
        isUnsafe: (text) => text === "异常描述",
      }),
    ).toEqual({
      type: "markdown",
      content: [
        "**【Bug 已发布】请协助验收**",
        "> 问题：#7002（标题含敏感信息，请到工作台查看）",
        '> 版本：<font color="info">版本名称请到工作台查看</font>',
        '<font color="comment">请协助验收；如仍有问题请按原渠道反馈。</font>',
      ].join("\n"),
    });
  });

  it("长版本名在 2048 字节内保留验收提示与有效 Unicode", () => {
    const { content } = buildBugReleasedMessage(7002, "😀".repeat(800), {
      productName: "😀".repeat(160),
      moduleName: "😀".repeat(160),
      title: "😀".repeat(60),
    });
    expect(new TextEncoder().encode(content).length).toBeLessThanOrEqual(2048);
    expect(content).toContain('版本：<font color="info">😀');
    expect(content).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(content.endsWith("如仍有问题请按原渠道反馈。</font>")).toBe(true);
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

it("多人反馈处理账号、实名、重复、歧义与未知项，互不污染", () => {
  expect(
    resolveBugFeedbackReporters("alice、离线甲;同名；未登记/bob\n bob,alice", [
      { account: "alice", realname: "离线甲" },
      { account: "bob", realname: "同名" },
      { account: "charlie", realname: "同名" },
    ]),
  ).toEqual({
    resolved: [
      { token: "alice", account: "alice" },
      { token: "bob", account: "bob" },
    ],
    unresolved: [
      { token: "同名", reason: "ambiguous", candidates: ["bob", "charlie"] },
      { token: "未登记", reason: "unresolved" },
    ],
  });
});
