import { expect, it } from "vitest";
import {
  previewManagerRouting,
  resolveExplicitManagers,
  taskResponsibleAccounts,
  type ManagerScopeRule,
} from "../../src/domain/manager-routing.ts";
import {
  defaultTaskPolicy,
  resolveTaskPolicy,
  validateTaskPolicyConfig,
  type TaskPolicyOverride,
} from "../../src/domain/task-notify-policy.ts";

const target = {
  instanceId: "a",
  product: 29,
  module: 4,
  project: 5,
  execution: 6,
  assignedTo: "alice",
};
const scope = { teamKeys: ["design"], deptIds: [12] };
const rule = (
  id: string,
  kind: ManagerScopeRule["scope"],
  managerAccount = "leader",
): ManagerScopeRule => ({
  id,
  instanceId: "a",
  managerAccount,
  enabled: true,
  scope: kind,
});

it.each([
  { mode: "linear", parent: false, assignedTo: "alice", accounts: ["alice"] },
  { mode: "linear", parent: false, assignedTo: "closed", accounts: [] },
  {
    mode: "multi",
    parent: false,
    assignedTo: "closed",
    accounts: ["alice", "bob"],
  },
  {
    mode: "single",
    parent: true,
    assignedTo: null,
    accounts: ["alice", "bob"],
  },
  { mode: "single", parent: false, assignedTo: "alice", accounts: ["alice"] },
] as const)(
  "WP-M1-A routes $mode tasks by active responsibility ($parent, $assignedTo)",
  ({ mode, assignedTo, parent, accounts }) => {
    const team = [
      { account: "alice", status: "doing" },
      { account: "bob", status: "wait" },
      { account: "closed", status: "done" },
      { account: "unknown", status: "" },
    ] as const;
    const responsibleAccounts = taskResponsibleAccounts(
      { mode, assignedTo, team },
      parent,
    );
    expect(responsibleAccounts).toEqual(accounts);
    expect(
      resolveExplicitManagers({ ...target, assignedTo, responsibleAccounts }, [
        rule("bob", { type: "employees", accounts: ["bob"] }),
      ]),
    ).toHaveLength(
      accounts.some((account: string) => account === "bob") ? 1 : 0,
    );
  },
);

it("缺少部门证据、产品不匹配或复用规则编号时保持确定性", () => {
  const dept = rule("dept", { type: "team_or_department", deptIds: [12] });
  const mismatch = rule("other", {
    type: "product_module",
    productId: 1,
    moduleId: 4,
  });
  expect(
    resolveExplicitManagers(target, [dept, mismatch], { teamKeys: ["design"] }),
  ).toEqual([]);
  const team = rule("team", { type: "team_or_department", teamKeys: ["ops"] });
  expect(resolveExplicitManagers(target, [team, dept, dept], scope)).toEqual([
    { managerAccount: "leader", matchedRuleIds: ["dept"] },
  ]);
});

it("项目、执行、团队、嵌套开关和实例的冲突口径", () => {
  const a = override(
    "a",
    { type: "project_or_execution", projectId: 1 },
    { keyEvents: { dueToday: false }, quietHours: ["20:00", "08:30"] },
  );
  const b = override(
    "b",
    { type: "project_or_execution", projectId: 2 },
    { keyEvents: { dueToday: true } },
  );
  const c = override(
    "c",
    { type: "project_or_execution", executionId: 6 },
    { keyEvents: { dueToday: true }, quietHours: ["20:00", "08:30"] },
  );
  const d = override(
    "d",
    { type: "project_or_execution", executionId: 7 },
    { keyEvents: { dueToday: false } },
  );
  const e = override(
    "e",
    { type: "team_or_department", deptIds: [12] },
    { keyEvents: { dueToday: undefined }, quietHours: undefined },
  );
  expect(
    validateTaskPolicyConfig(defaultTaskPolicy, [
      a,
      b,
      c,
      d,
      e,
      { ...a, id: "another", instanceId: "b" },
    ]),
  ).toMatchObject([
    { ruleIds: ["a", "c"], field: "keyEvents.dueToday" },
    { ruleIds: ["b", "d"], field: "keyEvents.dueToday" },
  ]);
  expect(
    resolveTaskPolicy(
      defaultTaskPolicy,
      [a, b, { ...c, instanceId: "b" }],
      target,
    ),
  ).toEqual(defaultTaskPolicy);
  expect(resolveTaskPolicy(defaultTaskPolicy, [e], target, scope)).toEqual(
    defaultTaskPolicy,
  );
});

it("合并五维显式规则，保留每个匹配编号", () => {
  const rules = [
    rule("1", { type: "product", productId: 29 }),
    rule("2", { type: "product_module", productId: 29, moduleId: 4 }),
    rule("3", { type: "project_or_execution", projectId: 5 }),
    rule("4", { type: "employees", accounts: ["alice"] }),
    rule("5", { type: "team_or_department", teamKeys: ["design"] }),
    rule("6", { type: "team_or_department", deptIds: [12] }, "second"),
    rule(
      "7",
      { type: "project_or_execution", projectId: 7, executionId: 6 },
      "second",
    ),
  ];
  expect(resolveExplicitManagers(target, rules, scope)).toEqual([
    { managerAccount: "leader", matchedRuleIds: ["1", "2", "3", "4", "5"] },
    { managerAccount: "second", matchedRuleIds: ["6", "7"] },
  ]);
});

it("跨实例、失效和未匹配规则不会产生隐含回退", () => {
  const valid = rule("x", { type: "product", productId: 29 });
  const task = {
    ...target,
    title: "[bzt:stage=dev]",
    type: "devel",
    devLead: "hidden",
  };
  expect(
    previewManagerRouting(task, [
      { ...valid, instanceId: "b" },
      { ...valid, enabled: false },
      { ...valid, revokedAt: "revoked" },
      rule("1", { type: "product", productId: 70 }),
      rule("2", { type: "product_module", productId: 29, moduleId: 7 }),
      rule("3", { type: "project_or_execution", executionId: 7 }),
      rule("4", { type: "employees", accounts: ["Alice"] }),
      rule("5", {
        type: "team_or_department",
        teamKeys: ["design"],
        deptIds: [9],
      }),
    ]),
  ).toEqual({ managers: [], unmatched: true });
});

const override = (
  id: string,
  selector: TaskPolicyOverride["scope"],
  policy: TaskPolicyOverride["policy"],
): TaskPolicyOverride => ({ id, instanceId: "a", scope: selector, policy });

it("相交的配置冲突阻止激活，只有全局默认值可由覆盖替代", () => {
  const a = override(
    "a",
    { type: "product", productId: 29 },
    { dueSoonWorkdays: 2, keyEvents: { dueToday: false } },
  );
  const b = override(
    "b",
    { type: "project_or_execution", executionId: 6 },
    { dueSoonWorkdays: 5 },
  );
  expect(validateTaskPolicyConfig(defaultTaskPolicy, [a, b])).toMatchObject([
    {
      ruleIds: ["a", "b"],
      field: "dueSoonWorkdays",
      accounts: [],
      values: { a: 2, b: 5 },
    },
  ]);
  expect(resolveTaskPolicy(defaultTaskPolicy, [a], target)).toMatchObject({
    digestRunAt: "09:00",
    dueSoonWorkdays: 2,
    keyEvents: { dueToday: false, taskAssigned: true },
  });
});

it("同一员工的两个汇总时间冲突，即使产品范围不相交", () => {
  const a = override(
    "a",
    { type: "product", productId: 29 },
    { digestRunAt: "10:00" },
  );
  const b = override(
    "b",
    { type: "product", productId: 30 },
    { digestRunAt: "11:00" },
  );
  expect(validateTaskPolicyConfig(defaultTaskPolicy, [a, b])).toEqual([]);
  expect(
    validateTaskPolicyConfig(
      defaultTaskPolicy,
      [a, b],
      [
        { ...target, account: "alice" },
        { ...target, account: "alice", product: 30 },
      ],
    ),
  ).toMatchObject([
    { ruleIds: ["a", "b"], field: "digestRunAt", accounts: ["alice"] },
  ]);
});
