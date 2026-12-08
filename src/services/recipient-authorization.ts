import { normalizeFeedbackMatchText } from "../core/principal.ts";
import { BztError } from "../core/errors.ts";
import {
  extractWecomUserIdFromPrincipalKey,
  isWecomOnlyPrincipalKey,
  makeWecomOnlyPrincipalKey,
} from "../core/principal.ts";
import type {
  RecipientGrant,
  RecipientGrantConfirmation,
  RecipientGrantStore,
  WecomOnlyGrantConfirmation,
} from "../core/store/recipient-grant-store.ts";
import { wecomUserIdSchema } from "../core/wecom-identity.ts";
import {
  resolveBugFeedbackReporters,
  type ExternalFeedbackPrincipal,
} from "../domain/bug-feedback.ts";

export interface RecipientDirectoryEntry {
  readonly account: string;
  readonly realname: string;
  readonly deleted: boolean;
  readonly enabled?: boolean;
  readonly deptId?: number | null;
  readonly deptName?: string | null;
}

export interface WecomRecipientCandidate {
  readonly userId: string;
  readonly account?: string;
  readonly realname: string;
  readonly enabled?: boolean;
  readonly status?: number;
}

export function externalFeedbackPrincipals(
  grants: readonly RecipientGrant[],
): ExternalFeedbackPrincipal[] {
  return grants.flatMap((grant) =>
    grant.principalType === "wecom_only" &&
    grant.mappingStatus === "approved" &&
    grant.matchState === "matched" &&
    grant.displayName !== null
      ? [
          {
            principalKey: grant.account,
            displayName: grant.displayName,
            aliases: grant.feedbackAliases,
          },
        ]
      : [],
  );
}

interface RecipientMatch extends RecipientDirectoryEntry {
  readonly candidateOptions: readonly WecomRecipientCandidate[];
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
  const byName = indexed(wecomCandidates, (row) =>
    normalizeFeedbackMatchText(row.realname),
  );
  const byId = indexed(wecomCandidates, (row) => row.userId.toLowerCase());
  const userNames = indexed(zentaoUsers, (row) =>
    normalizeFeedbackMatchText(row.realname),
  );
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
    const exact = byAccount.get(account);
    const name = normalizeFeedbackMatchText(user.realname);
    const named = byName.get(name);
    const eligible = exact ?? named ?? [];
    const state = {
      ...user,
      candidateOptions: eligible,
      mappingStatus: existing?.mappingStatus ?? "pending",
    };
    if (user.deleted || user.enabled === false)
      return { ...state, matchState: "disabled" };
    if (userAccounts.get(account)?.length !== 1)
      return { ...state, matchState: "ambiguous" };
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
      ...row,
      wecomUserId: undefined,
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

export function hasApprovedDeadlineAdjustGrant(
  grant: RecipientGrant | undefined,
): grant is RecipientGrant {
  return (
    grant?.principalType === "zentao" &&
    !isWecomOnlyPrincipalKey(grant.account) &&
    grant.mappingStatus === "approved" &&
    grant.taskDeadlineAdjustAuthorized
  );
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
      confirmations: readonly (RecipientGrantConfirmation & {
        resolutionMode?: "auto" | "explicit_homonym";
      })[],
      users: readonly RecipientDirectoryEntry[],
      candidates: readonly WecomRecipientCandidate[],
    ) {
      const existing = store.list(instanceId);
      const matches = new Map(
        batchMatchRecipients(users, candidates, existing).map((row) => [
          row.account,
          row,
        ]),
      );
      const accounts = indexed(confirmations, ({ account }) => account);
      const ids = indexed(confirmations, ({ wecomUserId }) =>
        wecomUserId.toLowerCase(),
      );
      const candidateIds = indexed(candidates, ({ userId }) =>
        userId.toLowerCase(),
      );
      const owners = new Map(
        existing
          .filter(({ mappingStatus }) => mappingStatus === "approved")
          .map(({ wecomUserId, account }) => [
            wecomUserId?.toLowerCase(),
            account,
          ]),
      );
      const results = confirmations.map(({ resolutionMode, ...row }) => {
        const { account, wecomUserId } = row;
        const key = wecomUserId.toLowerCase();
        const fail = (reasonCode: string) => ({
          account,
          wecomUserId,
          status: "failed" as const,
          reasonCode,
        });
        if (
          isWecomOnlyPrincipalKey(account) ||
          row.principalType === "wecom_only"
        )
          return fail("invalid_grant_payload");
        if (
          accounts.get(account)?.length !== 1 ||
          ids.get(key)?.length !== 1 ||
          (owners.has(key) && owners.get(key) !== account)
        )
          return fail("duplicate_wecom_user");
        const match = matches.get(account);
        if (
          match?.matchState !== "matched" ||
          match.wecomUserId !== wecomUserId
        ) {
          const selected = candidateIds.get(key);
          const candidate = selected?.[0];
          if (
            resolutionMode !== "explicit_homonym" ||
            match?.matchState !== "ambiguous" ||
            match.reason === "duplicate_wecom_user" ||
            users.filter((user) => user.account === account).length !== 1 ||
            selected?.length !== 1 ||
            candidate?.userId !== wecomUserId ||
            candidate.enabled === false ||
            (candidate.status !== undefined && candidate.status !== 1) ||
            (candidate.account !== undefined &&
              candidate.account !== account) ||
            normalizeFeedbackMatchText(candidate.realname) !==
              normalizeFeedbackMatchText(match.realname) ||
            !match.candidateOptions.some(({ userId }) => userId === wecomUserId)
          )
            return fail("recipient_identity_unconfirmed");
        }
        try {
          store.confirm(instanceId, actor, [row]);
          return { account, wecomUserId, status: "succeeded" as const };
        } catch (error) {
          if (error instanceof BztError)
            return fail(
              error.code === "PERMISSION_DENIED"
                ? "duplicate_wecom_user"
                : error.code === "INVALID_INPUT"
                  ? "invalid_grant_payload"
                  : "grant_save_failed",
            );
          throw error;
        }
      });
      const succeeded = results.filter(
        ({ status }) => status === "succeeded",
      ).length;
      return {
        saved: succeeded > 0,
        summary: {
          total: results.length,
          succeeded,
          failed: results.length - succeeded,
          skipped: 0,
        },
        results,
      };
    },
    confirmWecomOnlyGrants(
      instanceId: string,
      actor: string,
      confirmations: readonly WecomOnlyGrantConfirmation[],
      zentaoUsers: readonly RecipientDirectoryEntry[],
      wecomCandidates: readonly WecomRecipientCandidate[],
    ) {
      const candidateIds = indexed(wecomCandidates, ({ userId }) =>
        userId.toLowerCase(),
      );
      const ids = indexed(confirmations, ({ wecomUserId }) =>
        wecomUserId.toLowerCase(),
      );
      const results = confirmations.map((row) => {
        const { wecomUserId } = row;
        const key = wecomUserId.toLowerCase();
        const parsedId = wecomUserIdSchema.safeParse(wecomUserId);
        const account = parsedId.success
          ? makeWecomOnlyPrincipalKey(parsedId.data)
          : "";
        const fail = (reasonCode: string) => ({
          account,
          wecomUserId,
          status: "failed" as const,
          reasonCode,
        });
        if (!parsedId.success) return fail("invalid_grant_payload");
        const candidates = candidateIds.get(key);
        if ((candidates?.length ?? 0) > 1 || ids.get(key)?.length !== 1)
          return fail("duplicate_wecom_user");
        const candidate = candidates?.[0];
        if (
          candidate?.userId !== wecomUserId ||
          candidate.enabled === false ||
          (candidate.status !== undefined && candidate.status !== 1) ||
          !row.displayName.trim() ||
          normalizeFeedbackMatchText(row.displayName) !==
            normalizeFeedbackMatchText(candidate.realname)
        )
          return fail("recipient_identity_unconfirmed");
        try {
          store.confirmWecomOnly(instanceId, actor, [row]);
          return { account, wecomUserId, status: "succeeded" as const };
        } catch (error) {
          if (!(error instanceof BztError)) throw error;
          if (error.code === "PERMISSION_DENIED")
            return fail("duplicate_wecom_user");
          return fail(
            error.code === "INVALID_INPUT"
              ? "invalid_grant_payload"
              : "grant_save_failed",
          );
        }
      });
      const saved = new Set(
        results
          .filter(({ status }) => status === "succeeded")
          .map(({ account }) => account),
      );
      const external = externalFeedbackPrincipals(store.list(instanceId));
      const active = zentaoUsers.filter(
        ({ account, deleted, enabled }) =>
          !deleted && enabled !== false && !isWecomOnlyPrincipalKey(account),
      );
      const collisions = external
        .filter(({ principalKey }) => saved.has(principalKey))
        .flatMap(({ principalKey, displayName, aliases }) =>
          [...new Set([displayName, ...aliases])].flatMap((token) =>
            resolveBugFeedbackReporters(token, active, false, external)
              .unresolved.filter(
                (result) =>
                  result.token === token && result.reason === "ambiguous",
              )
              .map(({ candidates }) => ({
                account: principalKey,
                token,
                candidates,
              })),
          ),
        );
      return {
        saved: saved.size > 0,
        summary: {
          total: results.length,
          succeeded: saved.size,
          failed: results.length - saved.size,
          skipped: 0,
        },
        results,
        collisions,
      };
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
      const wecomOnly = isWecomOnlyPrincipalKey(recipientAccount);
      if (
        wecomOnly &&
        scenario !== "bug_accepted" &&
        scenario !== "bug_released"
      )
        return { valid: false, reasonCode: "recipient_scenario_denied" };
      if (
        !wecomOnly &&
        (directoryEntry?.account !== recipientAccount ||
          directoryEntry.deleted ||
          directoryEntry.enabled === false)
      )
        return { valid: false, reasonCode: "recipient_inactive" };
      const grant = store.get(instanceId, recipientAccount);
      if (
        grant?.mappingStatus !== "approved" ||
        grant.matchState !== "matched" ||
        !grant.wecomUserId ||
        grant.principalType !== (wecomOnly ? "wecom_only" : "zentao") ||
        (wecomOnly &&
          grant.wecomUserId !==
            extractWecomUserIdFromPrincipalKey(recipientAccount))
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
    authorizeTaskDeadlineAdjust(input: {
      instanceId: string;
      recipientAccount: string;
      scenario: "task_deadline_adjust";
      productId: number;
    }): boolean {
      if (isWecomOnlyPrincipalKey(input.recipientAccount)) return false;
      const grant = store.get(input.instanceId, input.recipientAccount);
      return (
        hasApprovedDeadlineAdjustGrant(grant) &&
        Number.isSafeInteger(input.productId) &&
        input.productId > 0 &&
        (grant.allowedProducts === "*" ||
          grant.allowedProducts.includes(input.productId))
      );
    },
  };
}
