import { afterEach, describe, expect, it, vi } from "vitest";
import { teamConfigSchema } from "../../src/core/config.ts";
import { BztError } from "../../src/core/errors.ts";
import { openLocalStore } from "../../src/core/store/index.ts";
import { DirectoryService } from "../../src/services/directory.ts";
import { IntakeCatalogService } from "../../src/services/intake-catalog.ts";
import type { PortalRole } from "../../src/services/portal-policy.ts";
import {
  createMemoryBusinessProvider,
  type MemoryProviderSeed,
} from "../../src/services/providers/memory-business-provider.ts";
import { TrackingService } from "../../src/services/tracking.ts";

const users = [
  { id: 1, account: "alice", realname: "设计甲", role: "po" },
  { id: 2, account: "bob", realname: "研发甲", role: "dev" },
  {
    id: 3,
    account: "wang.a",
    realname: "王敏",
    pinyin: "wangmin",
    role: "dev",
  },
  {
    id: 4,
    account: "wang.b",
    realname: "王敏",
    pinyin: "wangmin",
    role: "dev",
  },
  { id: 5, account: "retired", realname: "王敏", role: "dev", deleted: true },
];
const config = teamConfigSchema.parse({
  products: {
    29: { name: "协同平台", state: "runtime" },
    30: { name: "运行态引擎", state: "design" },
  },
  moduleDefaults: { 29: { designLead: "alice", devLead: "bob" } },
  modules: { "29:3": { name: "报表中心", team: "report" } },
  teams: {
    report: { name: "报表组", lead: "alice", members: ["wang.a", "retired"] },
  },
  releaseCalendar: [
    { product: 29, version: "V7.1.0", date: "2026-12-20", owner: "alice" },
  ],
});
const clock = () => Date.UTC(2026, 10, 30);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(role: PortalRole = "DM", seed: MemoryProviderSeed = {}) {
  const account = role === "DM" ? "alice" : "bob";
  const provider = createMemoryBusinessProvider({
    currentUser: users.find((person) => person.account === account),
    users,
    products: [
      {
        id: 29,
        name: "协同平台",
        modules: [
          { id: 3, name: "报表中心" },
          { id: 4, name: "审计" },
        ],
      },
      { id: 30, name: "运行态引擎", modules: [{ id: 8, name: "调度" }] },
    ],
    plans: [
      {
        id: 129,
        product: 29,
        parent: 1,
        title: "【设计甲】报表中心-2026年12月",
        begin: "2026-12-01",
        end: "2026-12-31",
      },
      {
        id: 130,
        product: 29,
        parent: 1,
        title: "【设计甲】审计-2026年12月",
        begin: "2026-12-01",
        end: "2026-12-31",
      },
    ],
    stories: [
      {
        id: 44,
        product: 29,
        module: 3,
        title: "审批研发需求",
        openedBy: "bob",
        status: "active",
      },
    ],
    requirements: [
      {
        id: 41,
        product: 29,
        module: 3,
        title: "审批清单按部门导出",
        openedBy: "bob",
        status: "active",
      },
      {
        id: 42,
        product: 29,
        module: 3,
        title: "审批清单增加字段",
        openedBy: "alice",
        status: "active",
      },
      {
        id: 43,
        product: 30,
        module: 8,
        title: "审批调度",
        openedBy: "bob",
        status: "active",
      },
    ],
    ...seed,
  });
  const store = openLocalStore({
    baseUrl: provider.baseUrl,
    account,
    dbPath: ":memory:",
    clock,
  });
  cleanups.push(() => store.close());
  const directory = new DirectoryService({ provider, config, clock });
  const tracking = new TrackingService({
    provider,
    config,
    clock,
    baseUrl: provider.baseUrl,
    store,
    fresh: true,
  });
  const catalog = new IntakeCatalogService({
    directory,
    tracking,
    config,
    role,
    account,
    month: "2026-12",
  });
  return { catalog, directory, tracking, provider };
}

describe("CR-009 §13 当前主体的提需目录", () => {
  it("按稳定标识联动产品、模块和所选月份，只返回展示字段；版本保留标签语义", async () => {
    const { catalog } = setup();
    expect(
      await catalog.candidates({ kind: "product", limit: 1 }),
    ).toMatchObject({ truncated: true });
    expect((await catalog.candidates({ kind: "product" })).items).toEqual([
      { kind: "product", id: 29, name: "协同平台", state: "runtime" },
      { kind: "product", id: 30, name: "运行态引擎", state: "design" },
    ]);
    expect(
      (
        await catalog.candidates({
          kind: "module",
          product: "29",
          query: "报表",
        })
      ).items,
    ).toEqual([{ kind: "module", id: 3, productId: 29, path: "报表中心" }]);
    expect(
      (await catalog.candidates({ kind: "plan", product: "29", module: "3" }))
        .items,
    ).toMatchObject([{ id: 129, level: "L3", current: true }]);
    const resolved = await catalog.candidates({
      kind: "resolve",
      product: "29",
      module: "3",
    });
    expect(resolved).toMatchObject({
      completeness: "complete",
      resolve: {
        planState: "resolved",
        plan: { id: 129 },
        maintainer: "alice",
        maintainerSource: "self",
        assignTo: "alice",
        receiver: "bob",
      },
    });
    expect(
      await catalog.candidates({
        kind: "resolve",
        product: "29",
        module: "3",
        plan: "2027-01",
      }),
    ).toMatchObject({
      completeness: "complete",
      resolve: { planState: "missing" },
    });
    expect(
      await catalog.candidates({ kind: "version", product: "29" }),
    ).toMatchObject({
      versionMode: "label",
      items: [{ value: "V7.1.0", source: "releaseCalendar" }],
    });
    expect(
      (
        await setup("RD").catalog.candidates({
          kind: "resolve",
          product: "29",
          module: "3",
          mode: "backfilled",
        })
      ).resolve,
    ).toMatchObject({
      maintainer: "alice",
      maintainerSource: "designLead",
      receiver: "bob",
      assignTo: "alice",
    });
  });

  it("同名人员按稳定账号选择，已删除账号不可选；内部反馈者和指派用途各自受控", async () => {
    const { catalog } = setup();
    const expected = ["wang.a", "wang.b"].map((account) => ({
      kind: "person",
      account,
      realname: "王敏",
      ambiguous: true,
    }));
    for (const query of ["王敏", "wangmin"]) {
      expect(
        (await catalog.candidates({ kind: "person", query })).items,
      ).toEqual(expected);
    }
    expect(
      (await catalog.candidates({ kind: "person", query: "王", limit: 1 }))
        .items,
    ).toEqual(expected.slice(0, 1));
    expect(await catalog.checkField("assignTo", "王敏")).toMatchObject({
      ok: false,
    });
    const primary = { product: "29", module: "3" };
    expect(await catalog.checkField("maintainer", "wang.a", primary)).toEqual({
      ok: true,
    });
    expect(
      await catalog.checkField("maintainer", "wang.a", {
        product: "29",
        module: "4",
      }),
    ).toMatchObject({ ok: false });
    expect(
      await catalog.checkField("maintainer", "wang.a", {
        ...primary,
        "pair.product": "30",
        "pair.module": "8",
      }),
    ).toMatchObject({ ok: false });
    expect(
      await catalog.candidates({
        kind: "person",
        purpose: "assignTo",
        query: "王敏",
        ...primary,
      }),
    ).toMatchObject({ items: [{ account: "wang.a", ambiguous: false }] });
    expect(await catalog.checkField("maintainer", "retired")).toMatchObject({
      ok: false,
    });
    const { catalog: qa } = setup("QA");
    expect(
      await qa.candidates({
        kind: "person",
        purpose: "feedbackBy",
        query: "wang.a",
      }),
    ).toMatchObject({ items: [{ account: "wang.a" }] });
    await expect(
      qa.candidates({ kind: "person", purpose: "assignTo", query: "wang.a" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      qa.candidates({
        kind: "resolve",
        mode: "pair",
        product: "29",
        module: "3",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("FB 按名称与编号查未关联的用户需求都限于本人及当前产品，详情中的研发需求不能冒充来源", async () => {
    const { catalog, tracking } = setup("FB");
    const detail = vi.spyOn(tracking, "getStoryProgress");
    for (const query of ["41", "审批"]) {
      expect(
        (
          await catalog.candidates({
            kind: "requirement",
            product: "29",
            query,
          })
        ).items,
      ).toEqual([
        {
          kind: "requirement",
          id: 41,
          title: "审批清单按部门导出",
          productId: 29,
          status: "active",
        },
      ]);
    }
    expect(
      await catalog.checkField("requirementId", "41", { product: "29" }),
    ).toEqual({ ok: true });
    for (const id of ["42", "43", "44", "999"])
      expect(
        await catalog.checkField("requirementId", id, { product: "29" }),
      ).toMatchObject({ ok: false });
    expect(detail).not.toHaveBeenCalled();
    const changedUser = setup("FB", { currentUser: users[0] }).catalog;
    await expect(
      changedUser.candidates({
        kind: "requirement",
        product: "29",
        query: "41",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("无法确认产品、模块、人员或计划时，两条创建路径都不能采纳提议", async () => {
    const { catalog } = setup();
    const context = { product: "29", module: "3" };
    for (const [field, value, parent] of [
      ["product", "协同平台", context],
      ["module", "8", context],
      ["module", "3", { product: "999" }],
      ["plan", "130", context],
      ["plan", "999", context],
      ["plan", "L3 2026-12", {}],
      ["version", "7.1", context],
    ] as const)
      expect(await catalog.checkField(field, value, parent)).toMatchObject({
        ok: false,
      });
    for (const [field, value] of [
      ["product", "29"],
      ["module", "3"],
      ["plan", "129"],
      ["plan", "L3 2026-12"],
      ["plan", "L3 2027-01"],
      ["version", "V7.1.0"],
    ] as const)
      expect(await catalog.checkField(field, value, context)).toEqual({
        ok: true,
      });
    expect(
      await setup("QA").catalog.checkField("pair.plan", "本月", {}),
    ).toMatchObject({ ok: false });
    const partial = setup("DM", {
      readFaults: { users: { code: "ZENTAO_UNAVAILABLE" } },
    }).catalog;
    expect(
      await partial.candidates({ kind: "person", query: "王敏" }),
    ).toMatchObject({ completeness: "partial", gaps: [{ source: "users" }] });
    expect(await partial.checkField("assignTo", "wang.a")).toMatchObject({
      ok: false,
    });
  });

  it("同名产品保留可见编号，目录中断回报缺口且可重试，不向未确认产品读取子目录", async () => {
    const { catalog, provider } = setup("DM", {
      products: [
        { id: 29, name: "同名产品" },
        { id: 30, name: "同名产品" },
      ],
    });
    const children = vi.spyOn(provider, "listProductModules");
    await expect(
      catalog.candidates({ kind: "module", product: "同名产品" }),
    ).rejects.toMatchObject({
      code: "AMBIGUOUS_ENTITY",
      details: { candidates: [{ id: 29 }, { id: 30 }] },
    });
    const upstream = vi.spyOn(provider, "listProducts");
    upstream.mockRejectedValueOnce(
      new BztError("PERMISSION_DENIED", "读取产品权限已撤销。"),
    );
    await expect(catalog.candidates({ kind: "product" })).rejects.toMatchObject(
      { code: "PERMISSION_DENIED" },
    );
    upstream.mockRejectedValueOnce(
      new BztError("ZENTAO_UNAVAILABLE", "读取中断"),
    );
    expect(
      await catalog.candidates({ kind: "module", product: "29" }),
    ).toMatchObject({
      completeness: "partial",
      items: [],
      gaps: [{ source: "products" }],
    });
    expect(children).not.toHaveBeenCalled();
    expect(
      await catalog.candidates({ kind: "module", product: "29" }),
    ).toMatchObject({ completeness: "complete", items: [] });
  });
});
