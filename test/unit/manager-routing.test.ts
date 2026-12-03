import { expect, it } from "vitest";
import { resolveTaskDeadlineManager } from "../../src/domain/manager-routing.ts";

const task = {
  product: 29,
  module: 2,
  type: "devel",
  name: "开发工作",
  assignedTo: "alice",
};
const leaders = { devLead: "dev", testLead: "qa", designLead: "design" };
const config = {
  modules: { "29:2": { name: "模块", ...leaders } },
  moduleDefaults: { "29": { devLead: "fallback" } },
  teams: {},
};

it.each([
  ["test", "qa"],
  ["qa", "qa"],
  ["ui", "design"],
  ["handoff", "design"],
  ["interface", "dev"],
  ["unknown", "dev"],
])("按类别 %s 选择主管", (type, account) => {
  expect(resolveTaskDeadlineManager({ ...task, type }, config)).toEqual({
    account,
  });
});

it("显式阶段优先，其次前缀、任务类型和配置层级", () => {
  expect(
    resolveTaskDeadlineManager(
      { ...task, name: "【设计】工作", desc: "[bzt:stage=test]" },
      config,
    ),
  ).toEqual({ account: "qa" });
  expect(
    resolveTaskDeadlineManager({ ...task, name: "【评审】工作" }, config),
  ).toEqual({ account: "design" });
  expect(
    resolveTaskDeadlineManager({ ...task, name: "[测试]工作" }, config),
  ).toEqual({ account: "qa" });
  expect(
    resolveTaskDeadlineManager({ ...task, name: "review: 工作" }, config),
  ).toEqual({ account: "design" });
  expect(resolveTaskDeadlineManager({ ...task, module: null }, config)).toEqual(
    { account: "fallback" },
  );
  expect(
    resolveTaskDeadlineManager(
      { ...task, module: null, product: null },
      config,
    ),
  ).toEqual({ reasonCode: "manager_not_configured" });
});

it("团队兜底必须匹配成员和类别，并拒绝两个不同主管", () => {
  const dev = {
    name: "甲",
    lead: "lead1",
    members: ["alice"],
    executionKinds: ["dev" as const],
  };
  const teams = {
    dev,
    other: { ...dev, lead: "lead2" },
    design: { ...dev, lead: "wrong", executionKinds: ["design" as const] },
    outside: { ...dev, lead: "wrong", members: ["bob"] },
  };
  const empty = { modules: {}, moduleDefaults: {} };
  expect(
    resolveTaskDeadlineManager(task, {
      ...empty,
      teams: { ...teams, other: dev },
    }),
  ).toEqual({ account: "lead1" });
  expect(resolveTaskDeadlineManager(task, { ...empty, teams })).toEqual({
    reasonCode: "manager_ambiguous",
  });
  expect(
    resolveTaskDeadlineManager(
      { ...task, type: "test" },
      {
        ...empty,
        teams: { qa: { lead: "qa", members: ["alice"] } },
      },
    ),
  ).toEqual({ account: "qa" });
  expect(
    resolveTaskDeadlineManager(task, {
      ...empty,
      teams: { dev: { ...dev, members: [], lead: "alice" } },
    }),
  ).toEqual({ account: "alice" });
});
