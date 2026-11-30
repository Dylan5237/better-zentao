import { describe, expect, it } from "vitest";
import { BztError } from "../../src/core/errors.ts";
import {
  authorizePortalToolInput,
  createStoryPolicy,
  portalRolePage,
  portalRoles,
  type PortalRole,
} from "../../src/services/portal-policy.ts";

const accounts: Record<PortalRole, string> = {
  FB: "fb",
  PM: "pm",
  PJ: "pj",
  DM: "dm",
  DS: "ds",
  RM: "rm",
  RD: "rd",
  QA: "qa",
};

const base = {
  product: "29",
  module: "3",
  title: "审批清单按二级部门导出",
  spec: { background: "运营反馈导出清单难找", scope: "列表增加部门筛选" },
  verify: "筛选后仅显示该部门清单",
};

function authorize(role: PortalRole, input: unknown) {
  const page = portalRolePage(role);
  return authorizePortalToolInput(page, "create_story", input, accounts[role]);
}

function deniedFields(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof BztError)) throw error;
    expect(error.code).toBe("PERMISSION_DENIED");
    return (error.details?.fields as string[] | undefined) ?? [];
  }
  throw new Error("预期拒绝，但调用通过。");
}

describe("提需求职责与字段授权（服务端单一策略）", () => {
  it("八类职责（QA_LEAD 并入 QA）均无需切换职责即可常规提需", () => {
    for (const role of [
      "FB",
      "PM",
      "PJ",
      "DM",
      "DS",
      "RM",
      "RD",
      "QA",
    ] as const) {
      const page = portalRolePage(role);
      expect(page.actions).toContain("create_story");
      expect(createStoryPolicy(role).modes).toContain("standard");
    }
    expect(portalRoles({ QA_LEAD: ["qa-lead"] }, "qa-lead")[0]).toMatchObject({
      id: "QA",
      actions: expect.arrayContaining(["create_story"]),
    });
  });

  it.each(["FB", "PM", "PJ", "DM", "DS", "RM", "RD", "QA"] as const)(
    "%s 常规草稿提需通过服务端字段授权",
    (role) => {
      expect(authorize(role, base).data).toMatchObject(base);
    },
  );

  it("特殊提需方式按原授权收窄：新职责仅常规路径，配对不含 RD", () => {
    expect(createStoryPolicy("PM").modes).toEqual(["standard"]);
    expect(createStoryPolicy("PJ").modes).toEqual(["standard"]);
    expect(createStoryPolicy("RM").modes).toEqual(["standard"]);
    expect(createStoryPolicy("QA").modes).toEqual(["standard"]);
    expect(createStoryPolicy("RD").modes).toEqual([
      "standard",
      "crossModule",
      "backfilled",
    ]);
    expect(createStoryPolicy("DM").modes).toEqual([
      "standard",
      "pair",
      "crossModule",
      "backfilled",
    ]);
    expect(createStoryPolicy("FB").minimalPath).toBe(true);
    expect(createStoryPolicy("FB").modes).toEqual(["standard"]);
    expect(createStoryPolicy("DM").canManageAssignment).toBe(true);
    expect(createStoryPolicy("RD").canManageAssignment).toBe(false);
  });

  it.each([
    ["FB", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["FB", { crossModule: true }, ["crossModule"]],
    ["FB", { backfilled: { actualStartedAt: "2026-11-20" } }, ["backfilled"]],
    ["PM", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["PJ", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["RM", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["QA", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["RD", { pair: { product: "30", module: "8" } }, ["pair"]],
    ["PM", { backfilled: { actualStartedAt: "2026-11-20" } }, ["backfilled"]],
    ["RM", { crossModule: true }, ["crossModule"]],
    ["QA", { derivesFrom: 77 }, ["derivesFrom"]],
  ] as const)("%s 不得通过未授权特殊参数创建", (role, extra, fields) => {
    expect(deniedFields(() => authorize(role, { ...base, ...extra }))).toEqual(
      fields,
    );
  });

  it.each([
    ["FB", { maintainer: "alice" }, ["maintainer"]],
    ["RD", { assignTo: "alice" }, ["assignTo"]],
    [
      "PM",
      { maintainer: "alice", assignTo: "alice" },
      ["maintainer", "assignTo"],
    ],
  ] as const)("%s 不得自行指定维护人/指派对象", (role, extra, fields) => {
    expect(deniedFields(() => authorize(role, { ...base, ...extra }))).toEqual(
      fields,
    );
  });

  it("设计侧保留维护人/指派覆盖与双建、跨模块、补录授权", () => {
    expect(
      authorize("DM", {
        ...base,
        maintainer: "alice",
        assignTo: "alice",
        pair: { product: "30", module: "8" },
      }).data,
    ).toMatchObject({
      maintainer: "alice",
      pair: { product: "30", module: "8" },
    });
    expect(
      authorize("DM", { ...base, crossModule: true, derivesFrom: 77 }).data
        .derivesFrom,
    ).toBe(77);
    expect(() => authorize("DM", { ...base, derivesFrom: 77 })).toThrowError(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    expect(() =>
      authorize("DM", {
        ...base,
        pair: { product: "30", module: "8" },
        crossModule: true,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    expect(
      authorize("DS", {
        ...base,
        maintainer: "alice",
        backfilled: { actualStartedAt: "2026-11-20" },
      }).data,
    ).toMatchObject({ maintainer: "alice" });
  });

  it("B1-C DS 只能导入表格，每行与单条提需执行同一校验，包括 defaults 与 pair", () => {
    const batch = (role: PortalRole, source: unknown, defaults?: unknown) =>
      authorizePortalToolInput(
        portalRolePage(role),
        "import_stories",
        { source, defaults },
        accounts[role],
      );
    expect(
      batch("DS", {
        kind: "table",
        rows: [base, { ...base, pair: { product: "30", module: "8" } }],
      }).tool,
    ).toBe("import_stories");
    for (const role of ["DS", "DM"] as const) {
      expect(() =>
        batch(role, { kind: "file", path: "private.csv", format: "csv" }),
      ).toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
      expect(
        deniedFields(() =>
          batch(role, {
            kind: "table",
            rows: [base, { ...base, states: { activate: true } }],
          }),
        ),
      ).toContain("states");
      expect(
        deniedFields(() =>
          batch(
            role,
            { kind: "table", rows: [base] },
            { states: { activate: true } },
          ),
        ),
      ).toContain("states");
    }
  });

  it("B1-B/C 门户白名单按职责、子动作及字段收窄", () => {
    const auth = (role: PortalRole, tool: string, args: unknown) =>
      authorizePortalToolInput(
        portalRolePage(role),
        tool,
        args,
        accounts[role],
      );
    for (const role of ["DS", "DM", "RM"] as const) {
      expect(
        auth(role, "close_stories", { mode: "story", storyIds: [1] }).tool,
      ).toBe("close_stories");
      const cleanup = { mode: "cleanup", cleanup: { scope: {} } };
      if (role === "RM")
        expect(auth(role, "close_stories", cleanup).tool).toBe("close_stories");
      else
        expect(() => auth(role, "close_stories", cleanup)).toThrowError(
          expect.objectContaining({ code: "PERMISSION_DENIED" }),
        );
    }
    expect(auth("DS", "assign_story", { storyIds: [1], to: "ds" }).tool).toBe(
      "assign_story",
    );
    for (const role of Object.keys(accounts) as PortalRole[]) {
      expect(
        auth(role, "set_story_meta", { storyId: 1, comment: "跟进" }).tool,
      ).toBe("set_story_meta");
      const waiver = (rule: string) =>
        auth(role, "set_story_meta", {
          storyId: 1,
          waiver: { rule, reason: "例外" },
        });
      if (role === "PM") expect(waiver("R13").tool).toBe("set_story_meta");
      else
        expect(() => waiver("R13")).toThrowError(
          expect.objectContaining({ code: "PERMISSION_DENIED" }),
        );
      expect(() => waiver("R06")).toThrowError(
        expect.objectContaining({ code: "PERMISSION_DENIED" }),
      );
    }
  });

  it("门户提需拒绝在创建请求中激活需求", () => {
    expect(
      deniedFields(() =>
        authorize("DM", { ...base, states: { activate: true } }),
      ),
    ).toEqual(["states"]);
  });
});
