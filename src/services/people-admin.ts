import { z } from "zod";
import type { ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { writeServerEvent } from "../core/logger.ts";
import { assertSafeNotificationData } from "../core/notification-privacy.ts";
import {
  readTeamRoleAdmin,
  saveTeamRoleAdmin,
  teamRoleAdminSaveInput,
} from "./team-role-admin.ts";

export const peopleAdminRoutes = {
  directory: "directory",
  roles: "roles",
  "roles/save": "roles/save",
  "notifications/confirm": "recipients/confirm",
  "notifications/wecom-only/confirm": "recipients/wecom-only/confirm",
  "notifications/revoke": "recipients/revoke",
} as const;

export async function editPersonRoles(options: {
  readonly action: "roles" | "roles/save";
  readonly body: unknown;
  readonly path: string;
  readonly instanceId: string;
  readonly actor: string;
  readonly env: ConfigEnv;
  readonly authorize: () => void;
  readonly verifyActiveAccount: (account: string) => Promise<void>;
  readonly onCommitted: (account: string) => void;
  readonly logSink?: ((line: string) => void) | undefined;
}) {
  const { action, body, path, env, authorize } = options;
  authorize();
  if (action === "roles") {
    const input = z
      .strictObject({ account: teamRoleAdminSaveInput.shape.account })
      .safeParse(body);
    if (!input.success) throw new BztError("INVALID_INPUT", "请核对账号。");
    const view = await readTeamRoleAdmin(path, input.data.account);
    authorize();
    return view;
  }
  const input = teamRoleAdminSaveInput.safeParse(body);
  if (!input.success)
    throw new BztError("INVALID_INPUT", "请核对角色、别名和产品范围。");
  const { revision, ...changes } = input.data;
  assertSafeNotificationData(changes, env);
  const before = await readTeamRoleAdmin(path, changes.account, revision);
  authorize();
  const extendsExistingGrant =
    changes.roles.some(
      (role) => !before.roles.some((current) => current === role),
    ) ||
    changes.aliases.some((alias) => !before.aliases.includes(alias)) ||
    (changes.scopes !== undefined &&
      before.scopes.some(({ role, productIds }) => {
        if (!changes.roles.includes(role)) return false;
        const next = changes.scopes?.find((scope) => scope.role === role);
        return !next || next.productIds.some((id) => !productIds.includes(id));
      }));
  if (extendsExistingGrant) await options.verifyActiveAccount(changes.account);
  const view = await saveTeamRoleAdmin(path, { ...changes, revision }, env, {
    authorize,
    onCommitted: () => options.onCommitted(changes.account),
  });
  try {
    writeServerEvent(
      {
        event: "people_roles_save",
        instanceId: options.instanceId,
        actorAccount: options.actor,
        targetAccount: changes.account,
        beforeRoles: before.roles,
        afterRoles: view.roles,
        beforeAliases: before.aliases,
        afterAliases: view.aliases,
        beforeProductScopes: before.scopes,
        afterProductScopes: view.scopes,
        outcome: "saved",
      },
      options.logSink,
      env,
    );
  } catch {
    // 已落盘的改动即使日志传输异常也不能被报告为可重试的失败。
  }
  return view;
}
