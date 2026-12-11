import { expect, it } from "vitest";
import { teamConfigSchema } from "../../src/core/config.ts";
import {
  effectiveRoleGrants,
  resolveEffectiveAuthorization,
} from "../../src/services/effective-authorization.ts";
import { assertPortalQueryProducts } from "../../src/services/portal-authorization.ts";

const subject = { instanceId: "test", account: "alice" };
const roles = { FB: ["alice"], RM: ["alice"], QA_LEAD: ["bob"] };

it("保留旧角色和测试主管的原生数据边界", () => {
  const team = teamConfigSchema.parse({ roles });
  expect(
    effectiveRoleGrants(team, subject.account).map(({ role }) => role),
  ).toEqual(["FB", "RM"]);
  expect(effectiveRoleGrants(team, "bob")[0]?.role).toBe("QA");
  expect(
    resolveEffectiveAuthorization(team, subject, {
      role: "RM",
      operation: "assign_story",
      selection: { kind: "workspace" },
    }).scope,
  ).toEqual({ kind: "native" });
  expect(() =>
    resolveEffectiveAuthorization(team, subject, {
      role: "FB",
      operation: "query_stories",
      selection: { kind: "workspace" },
    }),
  ).toThrow(expect.objectContaining({ code: "PERMISSION_DENIED" }));
});

it("同一账号的 FB 产品范围不会扩大 RM 的指派权限", () => {
  const team = teamConfigSchema.parse({
    roles,
    roleProductScopes: [
      { account: "alice", role: "RM", productIds: [29, 31] },
      { account: "alice", role: "FB", productIds: [30] },
    ],
  });
  const assign = (role: string, productIds: number[]) =>
    resolveEffectiveAuthorization(team, subject, {
      role,
      operation: "assign_story",
      selection: { kind: "products", productIds },
    });
  expect(assign("RM", [29])).toMatchObject({
    ...subject,
    role: "RM",
    operation: "assign_story",
    scope: { kind: "products", productIds: [29], selfOnly: false },
  });
  for (const call of [
    () => assign("RM", [29, 30]),
    () => assign("RM", []),
    () => assign("FB", [30]),
    () =>
      resolveEffectiveAuthorization(team, subject, {
        role: "RM",
        operation: "assign_story",
        selection: { kind: "workspace" },
      }),
  ])
    expect(call).toThrow(
      expect.objectContaining({ code: "PERMISSION_DENIED" }),
    );
});

it("限定产品后仍保留反馈者的本人约束", () => {
  const team = teamConfigSchema.parse({
    roles,
    roleProductScopes: [{ account: "alice", role: "FB", productIds: [29] }],
  });
  const call = (self: boolean) =>
    resolveEffectiveAuthorization(team, subject, {
      role: "FB",
      operation: "query_stories",
      selection: { kind: "products", productIds: [29], self },
    });
  expect(call(true).scope).toEqual({
    kind: "products",
    productIds: [29],
    selfOnly: true,
  });
  expect(() => call(false)).toThrow(
    expect.objectContaining({ code: "PERMISSION_DENIED" }),
  );
});

it("缓存包装字段不影响复核，其他产品不能随当前选择交付", () => {
  const item = {
    id: 101,
    title: "隔离需求",
    url: "https://fixture.invalid/story/101",
    untrusted: true,
    product: { id: 29, name: "隔离产品", untrusted: true },
    category: "feature",
    status: "draft",
    progress: { value: "草稿", level: "recorded" },
    riskCodes: [],
  };
  const report = {
    ok: true,
    scope: { asOf: "2026-12-11T03:00:00Z", filters: { product: 29 } },
    data: { items: [item], countsByProgress: { 草稿: 1 } },
    completeness: "complete",
    gaps: [],
    inferences: [],
    snapshot: { fromCache: true },
  };
  expect(() => assertPortalQueryProducts(report, [29])).not.toThrow();
  expect(() =>
    assertPortalQueryProducts(
      {
        ...report,
        data: {
          ...report.data,
          items: [
            item,
            { ...item, id: 102, product: { ...item.product, id: 30 } },
          ],
        },
      },
      [29],
    ),
  ).toThrow(expect.objectContaining({ code: "PERMISSION_DENIED" }));
});
