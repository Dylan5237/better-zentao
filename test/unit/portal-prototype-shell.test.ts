import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
// @ts-expect-error Native browser module.
import * as guide from "../../web/review-page.js";
// @ts-expect-error Native browser module.
import * as shared from "../../web/notification-admin-shared.js";

it("按原型保留个人待办、五个业务入口与独立的评审入口，操作受当前职责与集中只读限制", () => {
  const nav = guide.sectionsFor({
    id: "FB",
    actions: ["get_my_work", "query_stories", "create_story"],
  });
  expect(nav.map((entry: { id: string }) => entry.id)).toEqual([
    "workbench",
    "intake",
  ]);
  expect(
    guide
      .sectionsFor(
        { id: "FB", actions: ["get_my_work", "query_stories", "create_story"] },
        false,
        true,
      )
      .map((entry: { id: string }) => entry.id),
  ).toEqual(["home", "workbench", "intake"]);
  expect(
    nav.find((entry: { id: string }) => entry.id === "intake").recommended,
  ).toBe(true);

  const readonlyNav = guide.sectionsFor(
    {
      id: "DM",
      actions: [
        "get_my_work",
        "query_stories",
        "create_story",
        "handoff_story",
      ],
    },
    true,
  );
  expect(
    readonlyNav.find((entry: { id: string }) => entry.id === "workbench"),
  ).toMatchObject({ readOnly: false, access: "edit" });
  for (const id of [
    "intake",
    "stories",
    "schedule",
    "release-risks",
    "review-board",
  ]) {
    expect(
      readonlyNav.find((entry: { id: string }) => entry.id === id),
    ).toMatchObject({ readOnly: true, access: "readonly" });
  }
});

it("真实入口使用原型角色标签、侧栏与原型样式，加载业务页面", async () => {
  const html = await readFile("web/index.html", "utf8");
  expect(html).toContain('class="role-switcher"');
  expect(html).toContain('class="bzt-sidebar"');
  expect(html).toContain('class="bzt-main"');
  expect(html).toContain("/meridian.css");
});

it("导出的结果区分待讨论和用户在本次会议记录的意见", () => {
  const minutes = guide.meetingMarkdown(
    new Map([["D-01", { status: "需调整", note: "保留月度目标" }]]),
  );
  expect(minutes).toContain("保留月度目标");
  expect(minutes).toMatch(/D-01[^\n]*需调整/u);
  expect(minutes).toMatch(/D-02[^\n]*待讨论/u);
  expect(minutes).toContain("D-16");
});

it("固定 1.0 产品化外壳、账号浮层、关于弹窗、命令检索、折叠及深浅主题", async () => {
  const html = await readFile("web/index.html", "utf8");
  expect(html).not.toContain("脉序 × better-zentao");
  expect(html).not.toContain("v3.1");
  expect(html).not.toContain("sidebar-role-card");
  for (const value of [
    "better-zentao",
    "brand-sub",
    "toolbar-data-group",
    "account-menu-wrap",
    "account-popover",
    "about-dialog",
    "login-mode-note",
    "sidebar-scroll",
    "theme-button",
    "command-button",
  ])
    expect(html).toContain(value);
});

it("载入伏羲 mwskyptfsv2y4a 第 11 版的两段原始样式", async () => {
  const css = (await readFile("web/meridian.css", "utf8")).replaceAll(
    "\r\n",
    "\n",
  );
  // 伏羲 v11 正式入口的两个 style 按原顺序拼接并用项目 Prettier 格式化。
  expect(createHash("sha256").update(css).digest("hex")).toBe(
    "35ce5dbf2e1bc48939d08563cdaada3ce6c38d15d24777dda65a28b30e450ae2",
  );
});

it("通知界面将技术状态与原因码映射为中文业务说明，且唯一姓名不附带原始账号", async () => {
  expect(shared.collectorStateLabel("ready")).toBe("连接正常");
  expect(shared.collectorStateLabel("suspended")).toBe("认证已暂停");
  expect(shared.collectorStateLabel("unknown_custom_state")).toBe("状态待核对");
  expect(shared.reasonCodeLabel("recipient_scenario_denied")).toBe(
    "接收人未获该场景通知授权",
  );
  expect(shared.reasonCodeLabel("manager_notify_not_live")).toBe(
    "当前为试运行模式，未执行真实外发",
  );
  expect(shared.reasonCodeLabel("unregistered_code")).toBe("待进一步核对");
  expect(shared.reasonCodeLabel(null)).toBe("—");

  const nameOf = shared.createMemberNameResolver([
    { account: "demo_rd", realname: "示例研发甲" },
    { account: "demo_hm1", realname: "示例同名" },
    { account: "demo_hm2", realname: "示例同名" },
  ]);
  expect(nameOf("demo_rd")).toBe("示例研发甲");
  expect(nameOf("demo_hm1")).toBe("示例同名（demo_hm1）");
  expect(nameOf("demo_hm2")).toBe("示例同名（demo_hm2）");
  expect(nameOf("unknown_user")).toBe("unknown_user");

  const forbiddenTokens = [
    "（outboxId）",
    "（requestId）",
    "（recipientKey）",
    "（wecomUserId）",
    "（reasonCode）",
    "（incomplete）",
    "（departmentUnavailable）",
    "诊断原因 ",
  ];
  for (const file of [
    "web/notification-admin-bugs.js",
    "web/notification-admin-records.js",
    "web/notification-admin-policy.js",
    "web/notification-admin-scopes.js",
    "web/notification-admin-overview.js",
    "web/notification-preview.js",
  ]) {
    const content = await readFile(file, "utf8");
    for (const token of forbiddenTokens) expect(content).not.toContain(token);
  }
});
