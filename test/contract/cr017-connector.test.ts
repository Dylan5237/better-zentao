import { expect, it, vi } from "vitest";
import { connectorPlanBatches } from "../../poc/cr-017/plan-batch.ts";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { readConnectorPlan } from "../../src/api/cr017-connector.ts";
import { storyDtoFor } from "../../src/core/dto/story.ts";
import { BztError } from "../../src/core/errors.ts";
import { withReadCache } from "../../src/core/read-cache.ts";
import type { EffectiveAuthorization } from "../../src/services/effective-authorization.ts";
import { mockReadClient } from "./read-fixture.ts";

const plan = { productId: 29, planId: 77 };
const row = {
  id: 1,
  product: 29,
  branch: 0,
  type: "story",
  status: "active",
  title: "合成需求",
  password: "discard",
};
const scope = { account: "acct_fixture", assertCurrent: () => {} };
const result = {
  version: 1,
  completeness: "complete",
  coverage: "planStories",
  scope: plan,
  rows: [row],
};

it("CR-017 连接器使用同一员工的 Token，复核绕过共享索引缓存", async () => {
  let proofReads = 0;
  mockReadClient((url) => {
    expect(url.pathname).toBe("/zentao/api.php/v2/productplan/bztcr017");
    expect(url.searchParams.get("planId")).toBe("77");
    expect(url.searchParams.get("productId")).toBe("29");
    return ++proofReads === 1
      ? Response.json(result)
      : Response.json({}, { status: 403 });
  });
  const client = createZentaoReadClient({
    account: scope.account,
    token: "offline-contract-token",
    baseUrl: "https://zentao.fixture.test/zentao/",
    clock: () => 0,
  });
  await withReadCache(async () => {
    const proof = await readConnectorPlan(client, plan, scope);
    expect(proof).toMatchObject([{ branch: 0, story: { id: 1, product: 29 } }]);
    expect(JSON.stringify(proof)).not.toContain("discard");
    await expect(readConnectorPlan(client, plan, scope)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });
  expect(proofReads).toBe(2);
});

it("CR-017 连接器证明要求完整范围和一致的归属", async () => {
  const { client } = mockReadClient(() =>
    Response.json({ ...result, rows: [{ ...row, product: 30 }] }),
  );
  await expect(readConnectorPlan(client, plan, scope)).rejects.toMatchObject({
    code: "ZENTAO_SCHEMA_MISMATCH",
  });
  await expect(
    readConnectorPlan(client, plan, { ...scope, account: "other" }),
  ).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
});

it("CR-017 混合路线把 SQL 约束到证明集合，回执前拒绝已变化的计划关系", async () => {
  let proofReads = 0;
  const { client } = mockReadClient(() =>
    Response.json({ ...result, rows: ++proofReads < 3 ? [row] : [] }),
  );
  const auth: EffectiveAuthorization = {
    account: scope.account,
    instanceId: "fixture-instance",
    role: "PM",
    operation: "get_plan_progress",
    scope: { kind: "native" },
    version: "v1",
    assertCurrent: vi.fn(),
  };
  const readSql = vi.fn(async () => [
    { branch: 0, story: storyDtoFor("Asia/Shanghai").parse(row) },
  ]);
  expect(() =>
    connectorPlanBatches(
      client,
      { ...auth, role: "QA" },
      {
        productId: plan.productId,
        roundDeadline: 1_000,
        readSql,
      },
    ),
  ).toThrow(BztError);
  const batches = connectorPlanBatches(client, auth, {
    productId: plan.productId,
    roundDeadline: 1_000,
    readSql,
  });
  await expect(
    batches.planStories?.({ ...plan, productId: 30 }),
  ).resolves.toBeUndefined();
  expect(readSql).not.toHaveBeenCalled();
  const authorized = await batches.planStories?.(plan);
  expect(authorized?.items).toHaveLength(1);
  expect(readSql).toHaveBeenCalledWith(
    expect.objectContaining({
      instanceId: auth.instanceId,
      account: auth.account,
      role: auth.role,
      authorizationVersion: auth.version,
      productId: 29,
      planId: 77,
      expiresAt: 1_000,
      objects: [{ id: 1, branch: 0 }],
    }),
  );
  await expect(authorized?.verify()).resolves.toBeUndefined();
  await expect(authorized?.verify()).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
});

it("CR-017 批读等待期间集中授权已撤销时不交付已取得的 SQL 行", async () => {
  const { client } = mockReadClient(() => Response.json(result));
  let revoked = false;
  const auth: EffectiveAuthorization = {
    account: scope.account,
    instanceId: "fixture-instance",
    role: "PM",
    operation: "get_plan_progress",
    scope: { kind: "native" },
    version: "v1",
    assertCurrent() {
      if (revoked) throw new BztError("PERMISSION_DENIED", "职责已撤回。");
    },
  };
  const batches = connectorPlanBatches(client, auth, {
    productId: plan.productId,
    roundDeadline: 1_000,
    readSql: async () => {
      revoked = true;
      return [{ branch: 0, story: storyDtoFor("Asia/Shanghai").parse(row) }];
    },
  });
  await expect(batches.planStories?.(plan)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });
});
