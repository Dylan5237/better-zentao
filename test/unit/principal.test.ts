import { expect, it } from "vitest";
import {
  extractWecomUserIdFromPrincipalKey,
  feedbackAliasSchema,
  isWecomOnlyPrincipalKey,
  makeWecomOnlyPrincipalKey,
  normalizeFeedbackAliases,
  principalTypeSchema,
} from "../../src/core/principal.ts";

it("M1-B reserves the exact WeCom prefix and validates a single member", () => {
  expect(principalTypeSchema.options).toEqual(["zentao", "wecom_only"]);
  expect(makeWecomOnlyPrincipalKey("MemberA")).toBe("wecom:MemberA");
  expect(isWecomOnlyPrincipalKey("wecom:")).toBe(true);
  expect(isWecomOnlyPrincipalKey("Wecom:MemberA")).toBe(false);
  expect(extractWecomUserIdFromPrincipalKey("wecom:MemberA")).toBe("MemberA");
  for (const value of ["", "@all", "a|b", "a b"]) {
    expect(() => makeWecomOnlyPrincipalKey(value)).toThrow();
    expect(
      extractWecomUserIdFromPrincipalKey("wecom:" + value),
    ).toBeUndefined();
  }
  expect(extractWecomUserIdFromPrincipalKey("alice")).toBeUndefined();
});

it("M1-B validates aliases by code point and normalizes distinct aliases in order", () => {
  expect(feedbackAliasSchema.parse(" 😀 ")).toBe("😀");
  expect(feedbackAliasSchema.safeParse("😀".repeat(64)).success).toBe(true);
  expect(feedbackAliasSchema.safeParse("😀".repeat(65)).success).toBe(false);
  for (const value of [
    " ",
    "\nA",
    "A\u200b",
    "A/甲",
    "A，甲",
    "A、甲",
    "A；甲",
    "A,甲",
    "A;甲",
    "A&amp;B",
  ])
    expect(feedbackAliasSchema.safeParse(value).success, value).toBe(false);
  expect(normalizeFeedbackAliases([" e\u0301 ", "é", " 第二 "])).toEqual([
    "é",
    "第二",
  ]);
  expect(() =>
    normalizeFeedbackAliases(Array.from({ length: 21 }, (_, i) => "代号" + i)),
  ).toThrow();
});
