import type { TeamConfig } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import { portalRoles, type PageTool, type PortalRole } from "./portal.ts";

export interface BusinessSubject {
  readonly instanceId: string;
  readonly account: string;
}

// Server-owned data selection. A product ID supplied by a client is only a
// selector until the tool's complete product boundary has been established.
export type AuthorizationSelection =
  | { readonly kind: "self" }
  | { readonly kind: "workspace" }
  | {
      readonly kind: "products";
      readonly productIds: readonly number[];
      readonly self?: boolean;
    };

export type AuthorizationScope =
  | { readonly kind: "native" }
  | { readonly kind: "self"; readonly account: string }
  | {
      readonly kind: "products";
      readonly productIds: readonly number[];
      readonly selfOnly: boolean;
    };

export interface AuthorizationRequest {
  readonly role: string;
  readonly operation: string;
  readonly selection: AuthorizationSelection;
}

export interface BusinessAuthorization extends BusinessSubject {
  readonly role: PortalRole;
  readonly operation: PageTool;
  readonly scope: AuthorizationScope;
}

export interface EffectiveAuthorization extends BusinessAuthorization {
  readonly version: string;
  assertCurrent(): void;
}

type AuthorizationTeam = Pick<TeamConfig, "roles" | "roleProductScopes">;

export function usesPersonalSelection(
  role: PortalRole,
  operation: string,
): boolean {
  return (
    operation === "get_my_work" ||
    (role === "FB" &&
      ["query_stories", "get_story_progress"].includes(operation)) ||
    (role === "RD" && operation === "get_team_work") ||
    (["RD", "QA"].includes(role) && operation === "get_member_schedule") ||
    (["DM", "DS", "RD", "QA"].includes(role) &&
      operation === "scan_workflow_risks")
  );
}

export function effectiveRoleGrants(team: AuthorizationTeam, account: string) {
  if (isWecomOnlyPrincipalKey(account)) return [];
  return portalRoles(team.roles, account).map(
    ({ id: role, label, actions }) => {
      const productIds = team.roleProductScopes?.find(
        (scope) => scope.account === account && scope.role === role,
      )?.productIds;
      return { role, label, actions, productIds };
    },
  );
}

export function resolveEffectiveAuthorization(
  team: AuthorizationTeam,
  subject: BusinessSubject,
  { role, operation, selection }: AuthorizationRequest,
): BusinessAuthorization {
  const grant = effectiveRoleGrants(team, subject.account).find(
    (entry) => entry.role === role,
  );
  const action = grant?.actions.find((allowed) => allowed === operation);
  if (!grant || !action) throw authorizationDenied();
  const selfOnly = usesPersonalSelection(grant.role, action);
  if (
    selfOnly &&
    !(
      selection.kind === "self" ||
      (selection.kind === "products" && selection.self === true)
    )
  )
    throw authorizationDenied();
  let scope: AuthorizationScope;
  if (selection.kind === "products") {
    if (
      selection.productIds.length === 0 ||
      !selection.productIds.every(
        (id) =>
          Number.isSafeInteger(id) &&
          id > 0 &&
          (grant.productIds === undefined || grant.productIds.includes(id)),
      )
    )
      throw authorizationDenied();
    scope = {
      kind: "products",
      productIds: [...new Set(selection.productIds)].sort((a, b) => a - b),
      selfOnly: selfOnly || selection.self === true,
    };
  } else {
    if (grant.productIds) throw authorizationDenied();
    scope =
      selection.kind === "self"
        ? { kind: "self", account: subject.account }
        : { kind: "native" };
  }
  return {
    instanceId: subject.instanceId,
    account: subject.account,
    role: grant.role,
    operation: action,
    scope,
  };
}

function authorizationDenied(): BztError {
  return new BztError(
    "PERMISSION_DENIED",
    "当前职责无权执行该操作或访问所选范围。",
  );
}
