import { expect, it } from "vitest";
import type { TeamConfig } from "../../src/core/config.ts";
import type { RecipientGrant } from "../../src/core/store/recipient-grant-store.ts";
import { buildPeopleDirectory } from "../../src/services/people-directory.ts";

const team = {
  roles: { RD: ["alice"], QA_LEAD: ["bob"] },
  aliases: { 小艾: "alice" },
} as Pick<TeamConfig, "roles" | "aliases">;

function grant(overrides: Partial<RecipientGrant> = {}): RecipientGrant {
  return {
    instanceId: "primary",
    account: "alice",
    wecomUserId: "wx-alice",
    principalType: "zentao",
    displayName: "Alice",
    feedbackAliases: ["小艾"],
    mappingStatus: "approved",
    taskNotifyAuthorized: true,
    bugNotifyAuthorized: true,
    bugMinimalDisclosureApproved: true,
    managerNotifyAuthorized: false,
    taskDeadlineAdjustAuthorized: false,
    allowedProducts: [42],
    matchState: "matched",
    approvedBy: "admin",
    approvedAt: 1,
    revokedAt: null,
    updatedAt: 2,
    ...overrides,
  };
}

it("把团队角色、别名和通知授权合并为同一人员", () => {
  const people = buildPeopleDirectory(team, [grant()]);
  expect(people).toHaveLength(2);
  const alice = people.find(({ key }) => key === "zentao:alice");
  expect(alice?.roles.map(({ id }) => id)).toEqual(["RD"]);
  expect(alice?.aliases).toEqual(["小艾"]);
  expect(alice?.notification?.scenarios).toMatchObject({
    task: true,
    bug: true,
    bugMinimalDisclosure: true,
    manager: false,
    deadlineAdjust: false,
  });
  const bob = people.find(({ key }) => key === "zentao:bob");
  expect(bob?.roles.map(({ id }) => id)).toEqual(["QA"]);
  expect(bob?.notification).toBeNull();
});

it("纯企微反馈者保持独立主体且没有禅道角色", () => {
  const people = buildPeopleDirectory(team, [
    grant({
      account: "wecom:wx-chen",
      principalType: "wecom_only",
      wecomUserId: "wx-chen",
      displayName: "陈工",
      feedbackAliases: ["陈工"],
      taskNotifyAuthorized: false,
      managerNotifyAuthorized: false,
      taskDeadlineAdjustAuthorized: false,
      allowedProducts: "*",
    }),
  ]);
  const chen = people.find(({ key }) => key === "wecom:wx-chen");
  expect(chen?.kind).toBe("wecom_only");
  expect(chen?.roles).toEqual([]);
  expect(chen?.notification?.principalType).toBe("wecom_only");
  expect(chen?.notification?.products).toBe("*");
  expect(chen?.notification?.scenarios).toMatchObject({
    task: false,
    bug: true,
    bugMinimalDisclosure: true,
  });
});
