import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { serverConfigSchema } from "../../src/core/server-config.ts";
import { openRecipientGrantStore } from "../../src/core/store/recipient-grant-store.ts";
import {
  assignment,
  browser,
  confirmation,
  externalOrigin,
  login,
  report,
  reportPath,
  useServerFixture,
} from "../helpers/server-fixture.ts";

const fixture = useServerFixture();
const people = "/api/admin/people/";
const options = { readOnly: false, peopleAdminAccounts: ["bob"] };

async function saveRoles(
  admin: ReturnType<typeof browser>,
  roles: string[],
  scopes?: unknown,
) {
  const view = await admin.send(people + "roles", { account: "alice" });
  expect(view.status).toBe(200);
  const revision = z.object({ revision: z.string() }).parse(view.body).revision;
  const result = await admin.send(people + "roles/save", {
    revision,
    account: "alice",
    roles,
    aliases: [],
    scopes,
  });
  expect(result.status).toBe(200);
  return result.body;
}

it("CR-016 兼容旧职责，人员管理员独立维护产品范围，重启后仍按单一职责授权", async () => {
  const server = await fixture.start(options);
  const alice = browser(server);
  const admin = browser(server);
  await Promise.all([login(alice), login(admin, "instanceA", "bob")]);
  expect((await alice.call(report)).status).toBe(200);
  expect(
    (await admin.send(people + "notifications/revoke", { account: "alice" }))
      .status,
  ).toBe(403);
  const scopes = [
    { role: "RM", productIds: [29, 30] },
    { role: "FB", productIds: [30] },
  ];
  expect(await saveRoles(admin, ["RM", "FB"], scopes)).toMatchObject({
    scopes,
  });
  expect((await alice.call(report)).status).toBe(403);
  const scoped = { ...report, input: { product: "29" } };
  expect((await alice.call(scoped)).status).toBe(200);
  const cached = await alice.call({ ...scoped, readMode: "cached" });
  expect(cached.body).toEqual({ ok: false });
  expect(
    fixture
      .upstream()
      .requests.some(({ path }) => path.includes("/products/30/")),
  ).toBe(false);
  expect((await alice.call({ ...assignment, role: "FB" })).status).toBe(403);
  const planned = await alice.call(assignment);
  expect(planned.status).toBe(200);
  expect(fixture.upstream().writes()).toHaveLength(0);
  fixture.advance(3001);
  const opId = z.object({ opId: z.string() }).parse(planned.body).opId;
  const applied = await alice.call(confirmation(opId));
  expect(applied.body).toMatchObject({ status: "confirmed" });
  expect(fixture.upstream().writes()).toHaveLength(1);

  fixture.upstream().fail("instanceA", "alice", reportPath, 403);
  expect((await alice.call(scoped)).status).toBe(403);
  fixture.upstream().fail("instanceA", "alice", reportPath);
  await fixture.close(server);
  const restarted = browser(await fixture.start(options));
  await login(restarted);
  expect((await restarted.call(scoped)).status).toBe(200);
  expect((await restarted.call(report)).status).toBe(403);
  expect(
    fixture.logs.map(
      (line) =>
        z.object({ event: z.string().optional() }).parse(JSON.parse(line))
          .event,
    ),
  ).toContain("people_roles_save");
});

it("CR-016 既有会话撤权立即废弃缓存、待确认写入和在途数据", async () => {
  const server = await fixture.start(options);
  const alice = browser(server);
  const admin = browser(server);
  await Promise.all([login(alice), login(admin, "instanceA", "bob")]);
  expect((await alice.call(report)).status).toBe(200);
  const prepared = await alice.call(assignment);
  expect(prepared.status).toBe(200);
  const opId = z.object({ opId: z.string() }).parse(prepared.body).opId;
  fixture.advance(3001);
  const slow = fixture.upstream().pauseNextDetail();
  const pending = alice.call({ ...report, readMode: "sync" });
  try {
    await Promise.race([
      slow.started,
      pending.then(() => {
        throw new Error("查询未到达暂停点");
      }),
    ]);
    await saveRoles(admin, ["RD"]);
    expect((await alice.call({ ...report, readMode: "cached" })).status).toBe(
      403,
    );
    expect((await alice.call(confirmation(opId))).status).toBe(403);
  } finally {
    slow.release();
  }
  const late = await pending;
  expect(late.status).toBe(403);
  expect(late.body).toMatchObject({ code: "PERMISSION_DENIED" });
  expect(fixture.upstream().writes()).toHaveLength(0);
  expect((await alice.send("/api/session")).body).toMatchObject({
    roles: [{ id: "RD" }],
  });
});

it("CR-016 使用原生对象可见性并在申请预览前核对多对象范围", async () => {
  await writeFile(
    fixture.teamPath("instanceA"),
    JSON.stringify({
      roles: { RM: ["alice"], RD: ["alice"] },
      roleProductScopes: [
        { role: "RM", account: "alice", productIds: [30] },
        { role: "RD", account: "alice", productIds: [29] },
      ],
    }),
  );
  const alice = browser(await fixture.start(options));
  await login(alice);
  expect((await alice.call(assignment)).status).toBe(403);
  expect(fixture.upstream().writes()).toHaveLength(0);
});

it("CR-016 原接收授权、撤权审计和独立企微身份在统一档案里继续有效", async () => {
  const dataDir = join(fixture.root(), "data");
  const open = () =>
    openRecipientGrantStore({ dataDir, clock: () => 1700000000000 });
  const store = open();
  const bugRights = {
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
    allowedProducts: [29],
  };
  const accountRights = {
    ...bugRights,
    taskNotifyAuthorized: true,
    managerNotifyAuthorized: false,
  };
  store.confirm("instanceA", "bob", [
    { ...accountRights, account: "alice", wecomUserId: "wx-alice" },
    { ...accountRights, account: "former", wecomUserId: "wx-former" },
  ]);
  store.confirmWecomOnly("instanceA", "bob", [
    { ...bugRights, displayName: "隔离企微反馈者", wecomUserId: "wx-feedback" },
  ]);
  store.revoke("instanceA", "bob", "former");
  const before = store.list("instanceA");
  const audit = store.audit("instanceA");
  store.close();

  const server = await fixture.start({
    ...options,
    notify: serverConfigSchema.shape.notify.parse({ adminAccounts: ["alice"] }),
  });
  const notifyAdmin = browser(server);
  const peopleAdmin = browser(server);
  await Promise.all([
    login(notifyAdmin),
    login(peopleAdmin, "instanceA", "bob"),
  ]);
  const directory = await peopleAdmin.send(people + "directory", undefined, {
    Origin: externalOrigin,
    "Content-Type": "application/json",
    "X-Bzt-Csrf": peopleAdmin.csrf(),
  });
  expect(directory.status).toBe(200);
  expect(directory.body).toMatchObject({
    canManagePeople: true,
    canManageNotifications: false,
    people: expect.arrayContaining([
      expect.objectContaining({
        key: "zentao:alice",
        notification: expect.objectContaining({
          mappingStatus: "approved",
          products: [29],
        }),
      }),
      expect.objectContaining({
        key: "zentao:former",
        notification: expect.objectContaining({ mappingStatus: "revoked" }),
      }),
      expect.objectContaining({
        key: "wecom:wx-feedback",
        kind: "wecom_only",
        roles: [],
      }),
    ]),
  });
  expect(
    (await notifyAdmin.send(people + "roles", { account: "alice" })).status,
  ).toBe(403);
  await saveRoles(peopleAdmin, ["RD"]);
  await fixture.close(server);
  const reopened = open();
  try {
    expect(reopened.list("instanceA")).toEqual(before);
    expect(reopened.audit("instanceA")).toEqual(audit);
  } finally {
    reopened.close();
  }
});
