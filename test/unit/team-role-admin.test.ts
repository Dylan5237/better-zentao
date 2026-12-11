import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BztError } from "../../src/core/errors.ts";
import { editPersonRoles } from "../../src/services/people-admin.ts";
import {
  readTeamRoleAdmin,
  saveTeamRoleAdmin,
} from "../../src/services/team-role-admin.ts";

const dirs: string[] = [];

function fixture(document: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bzt-team-role-"));
  dirs.push(dir);
  const path = join(dir, "team.json");
  writeFileSync(
    path,
    JSON.stringify(
      {
        products: { "29": { name: "离线产品", state: "runtime" } },
        ...document,
      },
      null,
      2,
    ) + "\n",
  );
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it("读取并保存角色与别名，保留其他团队配置", async () => {
  const path = fixture({
    roles: { FB: ["alice"], RD: ["bob"] },
    aliases: { 老艾: "alice", 小博: "bob" },
  });
  const view = await readTeamRoleAdmin(path, "alice");
  expect(view.roles).toEqual(["FB"]);
  expect(view.aliases).toEqual(["老艾"]);
  const saved = await saveTeamRoleAdmin(
    path,
    {
      account: "alice",
      roles: ["RD", "QA"],
      aliases: ["小艾"],
      revision: view.revision,
    },
    {},
  );
  expect(saved.roles).toEqual(["RD", "QA"]);
  expect(saved.aliases).toEqual(["小艾"]);
  expect((await readTeamRoleAdmin(path, "alice")).roles).toEqual(["RD", "QA"]);
  const document = JSON.parse(readFileSync(path, "utf8"));
  expect(document.roles.RD).toEqual(["bob", "alice"]);
  expect(document.roles.FB).toBeUndefined();
  expect(document.products["29"].name).toBe("离线产品");
});

it("最终提交前复核失败时不覆盖团队配置，也不留下临时文件", async () => {
  const path = fixture({ roles: { FB: ["alice"] } });
  const view = await readTeamRoleAdmin(path, "alice");
  let checks = 0;
  await expect(
    saveTeamRoleAdmin(
      path,
      { account: "alice", roles: ["RD"], aliases: [], revision: view.revision },
      {},
      {
        authorize: () => {
          checks += 1;
          throw new BztError("PERMISSION_DENIED", "已撤权");
        },
      },
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(checks).toBe(1);
  expect((await readTeamRoleAdmin(path, "alice")).roles).toEqual(["FB"]);
  expect(
    readdirSync(dirname(path)).filter((name) => name.includes(".tmp")),
  ).toEqual([]);
});

it("过期修订号拒绝保存，不覆盖其他管理员更新", async () => {
  const path = fixture({ roles: { FB: ["alice"] } });
  const view = await readTeamRoleAdmin(path, "alice");
  await saveTeamRoleAdmin(
    path,
    {
      account: "alice",
      roles: ["RD"],
      aliases: [],
      revision: view.revision,
    },
    {},
  );
  await expect(
    saveTeamRoleAdmin(
      path,
      {
        account: "alice",
        roles: ["QA"],
        aliases: [],
        revision: view.revision,
      },
      {},
    ),
  ).rejects.toMatchObject({ code: "PLAN_STALE" });
});

it("测试主管保留测试人员入口，且不能通过保存移除", async () => {
  const path = fixture({ roles: { QA_LEAD: ["alice"] } });
  const view = await readTeamRoleAdmin(path, "alice");
  expect(view.roles).toEqual(["QA"]);
  expect(view.locked).toEqual(["QA"]);
  await expect(
    saveTeamRoleAdmin(
      path,
      {
        account: "alice",
        roles: ["RD"],
        aliases: [],
        revision: view.revision,
      },
      {},
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const saved = await saveTeamRoleAdmin(
    path,
    {
      account: "alice",
      roles: ["QA", "RD"],
      aliases: [],
      revision: view.revision,
    },
    {},
  );
  expect(saved.roles).toEqual(["RD", "QA"]);
  const document = JSON.parse(readFileSync(path, "utf8"));
  expect(document.roles.QA_LEAD).toEqual(["alice"]);
});

it("拒绝占用其他成员的反馈别名", async () => {
  const path = fixture({
    roles: { FB: ["alice"] },
    aliases: { 小博: "bob" },
  });
  const view = await readTeamRoleAdmin(path, "alice");
  await expect(
    saveTeamRoleAdmin(
      path,
      {
        account: "alice",
        roles: ["FB"],
        aliases: ["小博"],
        revision: view.revision,
      },
      {},
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

it("产品范围随角色保存和撤销，旧客户端编辑不会清除已配范围", async () => {
  const path = fixture({ roles: { FB: ["alice"], RM: ["alice"] } });
  const view = await readTeamRoleAdmin(path, "alice");
  const saved = await saveTeamRoleAdmin(
    path,
    {
      account: "alice",
      roles: ["FB", "RM"],
      aliases: [],
      revision: view.revision,
      scopes: [
        { role: "RM", productIds: [29] },
        { role: "FB", productIds: [30] },
      ],
    },
    {},
  );
  const restarted = await readTeamRoleAdmin(path, "alice");
  expect(restarted.scopes).toEqual(saved.scopes);
  expect(restarted.scopes).toHaveLength(2);
  await saveTeamRoleAdmin(
    path,
    {
      account: "alice",
      roles: ["FB"],
      aliases: [],
      revision: restarted.revision,
    },
    {},
  );
  expect((await readTeamRoleAdmin(path, "alice")).scopes).toEqual([
    { role: "FB", productIds: [30] },
  ]);
});

it("扩大权限前核验修订号，并发修改后拒绝保存和旧值审计", async () => {
  const path = fixture({ roles: { FB: ["alice"] } });
  const before = await readTeamRoleAdmin(path, "alice");
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const logs: string[] = [];
  let verifications = 0;
  const edit = (revision: string) =>
    editPersonRoles({
      action: "roles/save",
      body: { account: "alice", roles: ["RM"], aliases: [], revision },
      path,
      instanceId: "fixture",
      actor: "bob",
      env: {},
      authorize: () => {},
      verifyActiveAccount: async () => {
        verifications += 1;
        checking.resolve();
        await release.promise;
      },
      onCommitted: () => {},
      logSink: (line) => logs.push(line),
    }).catch((error: unknown) => error);
  const stale = edit("stale");
  try {
    await Promise.race([checking.promise, stale]);
    expect(verifications).toBe(0);
  } finally {
    release.resolve();
  }
  expect(await stale).toMatchObject({ code: "PLAN_STALE" });

  const secondChecking = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();
  const pending = editPersonRoles({
    action: "roles/save",
    body: {
      account: "alice",
      roles: ["RM"],
      aliases: [],
      revision: before.revision,
    },
    path,
    instanceId: "fixture",
    actor: "bob",
    env: {},
    authorize: () => {},
    verifyActiveAccount: async () => {
      secondChecking.resolve();
      await secondRelease.promise;
    },
    onCommitted: () => {},
    logSink: (line) => logs.push(line),
  }).catch((error: unknown) => error);
  try {
    await Promise.race([secondChecking.promise, pending]);
    await saveTeamRoleAdmin(
      path,
      {
        account: "alice",
        roles: ["RD"],
        aliases: [],
        revision: before.revision,
      },
      {},
    );
  } finally {
    secondRelease.resolve();
  }
  expect(await pending).toMatchObject({ code: "PLAN_STALE" });
  expect((await readTeamRoleAdmin(path, "alice")).roles).toEqual(["RD"]);
  expect(logs).toEqual([]);
});

it("保存并审计包含多码元字符的 64 字别名", async () => {
  const alias = "𠀀".repeat(64);
  const path = fixture({
    roles: { FB: ["alice"] },
    aliases: { [alias]: "alice" },
  });
  const { revision } = await readTeamRoleAdmin(path, "alice");
  const nextAlias = "𠀁".repeat(64);
  const logs: string[] = [];
  await expect(
    editPersonRoles({
      action: "roles/save",
      body: { account: "alice", roles: ["FB"], aliases: [nextAlias], revision },
      path,
      instanceId: "fixture",
      actor: "bob",
      env: {},
      authorize: () => {},
      verifyActiveAccount: async () => {},
      onCommitted: () => {},
      logSink: (line) => logs.push(line),
    }),
  ).resolves.toMatchObject({ aliases: [nextAlias] });
  expect(logs.map((line) => JSON.parse(line))).toMatchObject([
    {
      event: "people_roles_save",
      beforeAliases: [alias],
      afterAliases: [nextAlias],
    },
  ]);
});

it("删除超出当前长度限制的旧别名时保留审计前值", async () => {
  const previous = "𠀀".repeat(65);
  const path = fixture({
    roles: { FB: ["alice"] },
    aliases: { [previous]: "alice" },
  });
  const { revision } = await readTeamRoleAdmin(path, "alice");
  const logs: string[] = [];
  await expect(
    editPersonRoles({
      action: "roles/save",
      body: { account: "alice", roles: ["FB"], aliases: [], revision },
      path,
      instanceId: "fixture",
      actor: "bob",
      env: {},
      authorize: () => {},
      verifyActiveAccount: async () => {},
      onCommitted: () => {},
      logSink: (line) => logs.push(line),
    }),
  ).resolves.toMatchObject({ aliases: [] });
  expect(logs.map((line) => JSON.parse(line))).toMatchObject([
    { event: "people_roles_save", beforeAliases: [previous], afterAliases: [] },
  ]);
});
