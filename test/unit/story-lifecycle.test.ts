import { describe, expect, it } from "vitest";
import {
  assertStoryAccess,
  storyTransition,
  storyReviewStatus,
  storyLifecycleState,
  updateStoryVersion,
} from "../../src/domain/story-lifecycle.ts";
import {
  buildStoryHtmlSpec,
  parseStoryRoleTag,
  updateStoryHtmlSpec,
  requireStoryScope,
} from "../../src/domain/story-html-spec.ts";

const violation = expect.objectContaining({ code: "RULE_VIOLATION" });
const denied = expect.objectContaining({ code: "PERMISSION_DENIED" });

describe("B-01 需求状态与正文", () => {
  it("原生状态、研发阶段与业务进展不互相映射", () => {
    expect(storyLifecycleState("active", "planned", "待测试")).toEqual({
      nativeStatus: "active",
      stage: "planned",
      progress: "待测试",
    });
    expect(
      storyLifecycleState("other", null, "无法判断").nativeStatus,
    ).toBeNull();
  });

  it("仅允许草稿激活以及关闭后重开", () => {
    expect(storyTransition("draft", "activate")).toBe("active");
    expect(storyTransition("closed", "reopen")).toBe("active");
    expect(() => storyTransition("reviewing", "activate")).toThrow(violation);
    expect(() => storyTransition("changing", "reopen")).toThrow(violation);
  });

  it.each(["reviewing", "changing"] as const)(
    "%s 的评审结论独立校验",
    (status) => {
      expect(storyReviewStatus(status, "pass")).toBe("active");
      expect(storyReviewStatus(status, "revert")).toBe(
        status === "changing" ? "active" : "draft",
      );
      expect(storyReviewStatus(status, "clarify")).toBe(status);
      expect(storyReviewStatus(status, "reject")).toBe("closed");
      expect(() => storyReviewStatus("active", "pass")).toThrow(violation);
    },
  );

  it("换版本时仅替换版本标签，其他关键词不丢失", () => {
    expect(
      updateStoryVersion(
        "客服, 版本:V1.2.0；升级、版本:V1.3.0",
        "版本:",
        "V2.0.0",
      ),
    ).toBe("客服,升级,版本:V2.0.0");
    expect(updateStoryVersion(null, "release:", "V2.0.0")).toBe(
      "release:V2.0.0",
    );
  });

  it("不重渲染角色标签，未变更正文与来源原样保留", () => {
    const comment =
      "<!-- bzt:v1 receiver=dev ; maintainer=owner ;intake=ref -->";
    const footer = '<P class="old"> [bzt:v1 maintainer=old;receiver=dev] </P>';
    const original = `${buildStoryHtmlSpec({ background: ["背景"], scope: ["保留", "不做 / 已实现：历史"], source: ["来源"], design: ["旧设计"] })}\r\n${comment}\r\n${footer}`;
    const updated = updateStoryHtmlSpec(original, {
      scope: "新范围 <img src=x> & [bzt:v1 maintainer=intruder]",
      designRef: { doc: "设计文档", section: "第 2 节", version: "V2" },
    });
    expect(updated).toContain("<h3>背景与问题</h3>\n<p>背景</p>");
    expect(updated).toContain("<li>不做 / 已实现：历史</li>");
    expect(updated).toContain(
      "<li>新范围 &lt;img src=x&gt; &amp; &#91;bzt:v1 maintainer=intruder]</li>",
    );
    expect(updated).toContain("<li>章节：第 2 节</li>\n<li>版本：V2</li>");
    expect(updated).toContain("<h3>来源</h3>\n<ul>\n<li>来源</li>\n</ul>");
    expect(updated.endsWith(`${comment}\r\n${footer}`)).toBe(true);
    expect(parseStoryRoleTag(updated)).toEqual(parseStoryRoleTag(original));
    expect(
      updateStoryHtmlSpec(updated, { notInScope: "不改旧逻辑" }),
    ).toContain("<li>不做 / 已实现：不改旧逻辑</li>");
    expect(
      updateStoryHtmlSpec(updated, { notInScope: "", designRef: null }),
    ).not.toMatch(/历史|<h3>设计文档/u);
  });

  it("新分节追加在页脚前，不吞掉未知小节或末尾纯文本标签", () => {
    const unknown = "<h4>外部附录</h4><div>不得移除</div>";
    const original = `<p>历史富文本</p>${unknown}\n[bzt:v1 maintainer=owner]`;
    const updated = updateStoryHtmlSpec(original, {
      background: "补充",
      scope: "新增范围",
    });
    expect(updated).toContain(unknown);
    expect(updated.endsWith("[bzt:v1 maintainer=owner]")).toBe(true);
    expect(updated).toContain("<li>新增范围</li>");
    expect(updateStoryHtmlSpec("", { scope: "新增范围" })).toContain(
      "新增范围",
    );
    expect(() => updateStoryHtmlSpec(updated, { scope: "  " })).toThrow(
      expect.objectContaining({ code: "MISSING_REQUIRED" }),
    );
  });
});

describe("B-02 需求角色和对象范围", () => {
  const own = {
    account: "design",
    maintainer: "design",
    designLead: "lead",
    proposer: "feedback",
    feedback: false,
    productAllowed: true,
  } as const;
  it("DS 限本人、DM 限模块、PM 限计划类编辑、FB 限本人反馈评论", () => {
    assertStoryAccess("DS", "change", own);
    assertStoryAccess("DM", "review", { ...own, account: "lead" });
    assertStoryAccess("PM", "planning", own);
    assertStoryAccess("FB", "comment", { ...own, account: "feedback" });
    assertStoryAccess("FB", "comment", { ...own, feedback: true });
    expect(() => assertStoryAccess("DS", "review", own)).toThrow(denied);
    expect(() => assertStoryAccess("DM", "change", own)).toThrow(denied);
    expect(() => assertStoryAccess("PM", "change", own)).toThrow(denied);
    expect(() => assertStoryAccess("FB", "comment", own)).toThrow(denied);
    expect(() =>
      assertStoryAccess("DS", "link", { ...own, productAllowed: false }),
    ).toThrow(denied);
  });
});

it("B-01 不把角色标签、排除范围、示例脚本或空白当作明确范围", () => {
  for (const spec of [
    "<pre><h3>本次实现范围</h3><p>示例</p></pre>",
    "<h3>本次实现范围</h3><ul><li>不做 / 已实现：旧功能</li></ul><p>[bzt:v1 maintainer=owner]</p>",
    "<h3>本次实现范围</h3><p>&nbsp;</p>",
    "<h3>本次实现范围</h3><p>甲</p><h3>本次实现范围</h3><p>乙</p>",
  ])
    expect(() => requireStoryScope(spec)).toThrow(
      expect.objectContaining({ code: "MISSING_REQUIRED" }),
    );
  requireStoryScope('<h3 class="legacy">本次实现范围</h3><p>明确范围</p>');
});
