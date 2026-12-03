import { describe, expect, it } from "vitest";
import { createWecomIdentityResolver } from "../../src/core/wecom-identity.ts";

const approved = {
  instanceId: "primary",
  zentaoAccount: "alice",
  wecomUserId: "wx-alice",
  status: "approved",
} as const;

describe("企微应用独立身份映射", () => {
  it("按实例和准确账号匹配已审批映射", () => {
    const pending = {
      ...approved,
      zentaoAccount: "bob",
      wecomUserId: "wx-bob",
      status: "pending",
    } as const;
    const revoked = {
      ...approved,
      zentaoAccount: "carol",
      wecomUserId: "wx-carol",
      status: "revoked",
    } as const;
    const resolver = createWecomIdentityResolver([
      approved,
      pending,
      revoked,
      { ...approved, instanceId: "backup" },
    ]);
    expect(resolver.resolve("primary", "alice")).toEqual({
      status: "approved",
      mapping: approved,
    });
    expect(resolver.listApprovedForInstance("primary")).toEqual([approved]);
    expect(resolver.hasUniqueMapping("primary", "alice")).toBe(true);
    expect(resolver.hasUniqueMapping("primary", "bob")).toBe(false);
    expect(resolver.resolve("primary", "bob")).toEqual({ status: "pending" });
    expect(resolver.resolve("primary", "carol")).toEqual({ status: "revoked" });
    for (const account of [
      "Alice",
      "alice ",
      "wx-alice",
      "robot-only",
      "13800000000",
    ]) {
      expect(resolver.resolve("primary", account)).toEqual({
        status: "missing",
      });
    }
  });

  it("拒绝同实例的重复账号和共用企微成员", () => {
    expect(() =>
      createWecomIdentityResolver([
        approved,
        { ...approved, wecomUserId: "other" },
      ]),
    ).toThrow(/ambiguous_mapping/u);
    expect(() =>
      createWecomIdentityResolver([
        approved,
        { ...approved, zentaoAccount: "other" },
      ]),
    ).toThrow(/duplicate_wecom_user/u);
  });

  it.each([
    "@all",
    "all",
    "@ALL",
    "alice|bob",
    "alice bob",
    "a\tb",
    "a\u200Bb",
  ])("拒绝非法成员 %s", (wecomUserId) => {
    expect(() =>
      createWecomIdentityResolver([{ ...approved, wecomUserId }]),
    ).toThrow();
  });
});
