import { BztError } from "../core/errors.ts";
import type {
  RecipientGrant,
  RecipientGrantConfirmation,
  RecipientGrantStore,
} from "../core/store/recipient-grant-store.ts";
import { wecomUserIdSchema } from "../core/wecom-identity.ts";

export interface RecipientDirectoryEntry {
  readonly account: string;
  readonly realname: string;
  readonly deleted: boolean;
  readonly enabled?: boolean;
}

export interface WecomRecipientCandidate {
  readonly userId: string;
  readonly account?: string;
  readonly realname: string;
  readonly enabled?: boolean;
  readonly status?: number;
}

interface RecipientMatch {
  readonly account: string;
  readonly mappingStatus: RecipientGrant["mappingStatus"];
  readonly matchState: RecipientGrant["matchState"];
  readonly wecomUserId?: string;
  readonly reason?: "duplicate_wecom_user";
}

function indexed<T>(rows: readonly T[], key: (row: T) => string) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const value = key(row);
    if (!value) continue;
    const group = result.get(value) ?? [];
    group.push(row);
    result.set(value, group);
  }
  return result;
}

export function batchMatchRecipients(
  zentaoUsers: readonly RecipientDirectoryEntry[],
  wecomCandidates: readonly WecomRecipientCandidate[],
  existingGrants: readonly RecipientGrant[],
): RecipientMatch[] {
  const byAccount = indexed(
    wecomCandidates,
    (row) => row.account ?? row.userId,
  );
  const byName = indexed(wecomCandidates, (row) => row.realname.trim());
  const byId = indexed(wecomCandidates, (row) => row.userId.toLowerCase());
  const userNames = indexed(zentaoUsers, (row) => row.realname.trim());
  const userAccounts = indexed(zentaoUsers, (row) => row.account);
  const grants = new Map(existingGrants.map((row) => [row.account, row]));
  const owners = new Map(
    existingGrants
      .filter((row) => row.mappingStatus === "approved" && row.wecomUserId)
      .map((row) => [row.wecomUserId?.toLowerCase(), row.account]),
  );

  const matches = zentaoUsers.map((user): RecipientMatch => {
    const { account } = user;
    const existing = grants.get(account);
    const state = {
      account,
      mappingStatus: existing?.mappingStatus ?? "pending",
    };
    if (user.deleted || user.enabled === false)
      return { ...state, matchState: "disabled" };
    if (userAccounts.get(account)?.length !== 1)
      return { ...state, matchState: "ambiguous" };
    const name = user.realname.trim();
    const exact = byAccount.get(account);
    const named = byName.get(name);
    const eligible = exact ?? named ?? [];
    if (eligible.length === 0) return { ...state, matchState: "missing" };
    if (
      eligible.some(
        (row) => (byId.get(row.userId.toLowerCase())?.length ?? 0) > 1,
      )
    )
      return {
        ...state,
        matchState: "ambiguous",
        reason: "duplicate_wecom_user",
      };
    const candidate = eligible[0];
    if (
      !candidate ||
      eligible.length !== 1 ||
      (!exact &&
        (userNames.get(name)?.length !== 1 ||
          (candidate.account !== undefined && candidate.account !== account)))
    )
      return { ...state, matchState: "ambiguous" };
    if (
      candidate.enabled === false ||
      (candidate.status !== undefined && candidate.status !== 1)
    )
      return { ...state, matchState: "disabled" };
    if (!wecomUserIdSchema.safeParse(candidate.userId).success)
      return { ...state, matchState: "missing" };
    const owner = owners.get(candidate.userId.toLowerCase());
    if (owner && owner !== account)
      return {
        ...state,
        matchState: "ambiguous",
        reason: "duplicate_wecom_user",
      };
    return { ...state, matchState: "matched", wecomUserId: candidate.userId };
  });
  const paired = indexed(
    matches,
    (row) => row.wecomUserId?.toLowerCase() ?? "",
  );
  return matches.map((row) => {
    if (
      !row.wecomUserId ||
      paired.get(row.wecomUserId.toLowerCase())?.length === 1
    )
      return row;
    return {
      account: row.account,
      mappingStatus: row.mappingStatus,
      matchState: "ambiguous",
      reason: "duplicate_wecom_user",
    };
  });
}

type RecipientScenario =
  | "task_due_soon"
  | "task_due_today"
  | "task_overdue"
  | "task_assigned"
  | "task_daily_summary"
  | "task_daily_digest"
  | "task_deadline_changed"
  | "bug_accepted"
  | "bug_released";

export interface RecipientDeliveryInput {
  readonly instanceId: string;
  readonly recipientAccount: string;
  readonly scenario: RecipientScenario;
  readonly productId: number;
  readonly directoryEntry?: RecipientDirectoryEntry;
}

export type RecipientAuthorizationDecision =
  | { readonly valid: true; readonly wecomUserId: string }
  | {
      readonly valid: false;
      readonly reasonCode:
        | "recipient_inactive"
        | "recipient_not_approved"
        | "recipient_product_denied"
        | "recipient_scenario_denied";
    };

function scenarioAuthorized(
  grant: RecipientGrant,
  scenario: RecipientScenario,
): boolean {
  switch (scenario) {
    case "bug_accepted":
    case "bug_released":
      return grant.bugNotifyAuthorized && grant.bugMinimalDisclosureApproved;
    case "task_deadline_changed":
      return grant.managerNotifyAuthorized;
    case "task_due_soon":
    case "task_due_today":
    case "task_overdue":
    case "task_assigned":
    case "task_daily_summary":
    case "task_daily_digest":
      return grant.taskNotifyAuthorized;
  }
}

export function createRecipientAuthorization(options: {
  readonly store: RecipientGrantStore;
  readonly cancelPending: (
    instanceId: string,
    account: string,
    reason: string,
  ) => unknown;
}) {
  const { store } = options;
  return {
    confirmRecipientGrants(
      instanceId: string,
      actor: string,
      confirmations: readonly RecipientGrantConfirmation[],
      users: readonly RecipientDirectoryEntry[],
      candidates: readonly WecomRecipientCandidate[],
    ): void {
      const matches = new Map(
        batchMatchRecipients(users, candidates, store.list(instanceId)).map(
          (row) => [row.account, row],
        ),
      );
      for (const { account, wecomUserId } of confirmations) {
        const match = matches.get(account);
        if (
          match?.matchState !== "matched" ||
          match.wecomUserId !== wecomUserId
        )
          throw new BztError(
            "PERMISSION_DENIED",
            "存在未确认或冲突的接收身份。",
          );
      }
      store.confirm(instanceId, actor, confirmations);
    },
    async revokeRecipientGrant(
      instanceId: string,
      actor: string,
      account: string,
    ): Promise<void> {
      store.revoke(instanceId, actor, account);
      // 先撤销权限，再撤待发，即使撤队列失败，投递前实时授权仍会拒绝。
      await options.cancelPending(instanceId, account, "mapping_revoked");
    },
    authorizeDelivery(
      input: RecipientDeliveryInput,
    ): RecipientAuthorizationDecision {
      const {
        instanceId,
        recipientAccount,
        directoryEntry,
        productId,
        scenario,
      } = input;
      if (
        directoryEntry?.account !== recipientAccount ||
        directoryEntry.deleted ||
        directoryEntry.enabled === false
      )
        return { valid: false, reasonCode: "recipient_inactive" };
      const grant = store.get(instanceId, recipientAccount);
      if (
        grant?.mappingStatus !== "approved" ||
        grant.matchState !== "matched" ||
        !grant.wecomUserId
      )
        return { valid: false, reasonCode: "recipient_not_approved" };
      if (
        !Number.isSafeInteger(productId) ||
        productId <= 0 ||
        (grant.allowedProducts !== "*" &&
          !grant.allowedProducts.includes(productId))
      )
        return { valid: false, reasonCode: "recipient_product_denied" };
      if (!scenarioAuthorized(grant, scenario))
        return { valid: false, reasonCode: "recipient_scenario_denied" };
      return { valid: true, wecomUserId: grant.wecomUserId };
    },
  };
}
