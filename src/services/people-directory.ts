import type { TeamConfig } from "../core/config.ts";
import type { RecipientGrant } from "../core/store/recipient-grant-store.ts";
import { effectiveRoleGrants } from "./effective-authorization.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import { productBoundPortalTools } from "./portal-authorization.ts";

export interface PersonRoleView {
  readonly id: string;
  readonly label: string;
  readonly actions: readonly string[];
  readonly products: readonly number[] | "native";
}

export interface PersonNotificationView {
  readonly mappingStatus: "pending" | "approved" | "revoked";
  readonly matchState: "matched" | "ambiguous" | "missing" | "disabled";
  readonly principalType: "zentao" | "wecom_only";
  readonly scenarios: Readonly<{
    task: boolean;
    bug: boolean;
    bugMinimalDisclosure: boolean;
    manager: boolean;
    deadlineAdjust: boolean;
  }>;
  readonly products: number[] | "*";
}

export interface PersonView {
  readonly key: string;
  displayName: string;
  readonly kind: "zentao" | "wecom_only";
  zentaoAccount?: string;
  wecomUserId?: string;
  roles: PersonRoleView[];
  readonly aliases: string[];
  notification: PersonNotificationView | null;
}

function zentaoKey(account: string): string {
  return "zentao:" + account;
}

/**
 * M2 统一人员档案（读模型）：把团队角色、别名、通知接收授权合并到同一人员视图。
 * 只聚合现有权威来源，不写入、不改变任何权限判断；写路径仍走既有管理接口。
 */
export function buildPeopleDirectory(
  team: Pick<TeamConfig, "roles" | "aliases" | "roleProductScopes">,
  grants: readonly RecipientGrant[],
): PersonView[] {
  const people = new Map<string, PersonView>();
  const ensure = (
    key: string,
    displayName: string,
    kind: PersonView["kind"],
  ): PersonView => {
    let person = people.get(key);
    if (!person) {
      person = {
        key,
        displayName,
        kind,
        roles: [],
        aliases: [],
        notification: null,
      };
      people.set(key, person);
    }
    return person;
  };
  const addAlias = (person: PersonView, alias: string) => {
    if (!person.aliases.includes(alias)) person.aliases.push(alias);
  };

  for (const accounts of Object.values(team.roles)) {
    for (const account of accounts ?? []) {
      if (!account || isWecomOnlyPrincipalKey(account)) continue;
      const person = ensure(zentaoKey(account), account, "zentao");
      person.zentaoAccount = account;
    }
  }
  for (const [alias, account] of Object.entries(team.aliases)) {
    if (!account || isWecomOnlyPrincipalKey(account)) continue;
    const person = ensure(zentaoKey(account), account, "zentao");
    person.zentaoAccount = account;
    addAlias(person, alias);
  }
  for (const grant of grants) {
    const key =
      grant.principalType === "wecom_only"
        ? grant.account
        : zentaoKey(grant.account);
    const displayName = grant.displayName ?? grant.account;
    const person = ensure(
      key,
      displayName,
      grant.principalType === "wecom_only" ? "wecom_only" : "zentao",
    );
    if (grant.principalType !== "wecom_only") {
      person.zentaoAccount = grant.account;
    }
    if (grant.wecomUserId) person.wecomUserId = grant.wecomUserId;
    for (const alias of grant.feedbackAliases) addAlias(person, alias);
    person.notification = {
      mappingStatus: grant.mappingStatus,
      matchState: grant.matchState,
      principalType: grant.principalType,
      scenarios: {
        task: grant.taskNotifyAuthorized,
        bug: grant.bugNotifyAuthorized,
        bugMinimalDisclosure: grant.bugMinimalDisclosureApproved,
        manager: grant.managerNotifyAuthorized,
        deadlineAdjust: grant.taskDeadlineAdjustAuthorized,
      },
      products: grant.allowedProducts,
    };
  }
  for (const person of people.values()) {
    if (person.kind === "zentao" && person.zentaoAccount) {
      person.roles = effectiveRoleGrants(team, person.zentaoAccount).map(
        ({ role: id, label, actions, productIds }) => ({
          id,
          label,
          actions: productIds
            ? actions.filter((action) => productBoundPortalTools.has(action))
            : actions,
          products: productIds ?? "native",
        }),
      );
    }
  }
  return [...people.values()].sort((first, second) =>
    first.displayName.localeCompare(second.displayName, "zh-CN"),
  );
}
