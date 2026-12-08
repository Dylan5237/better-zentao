import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import { assertNoConfigCredentials, type ConfigEnv } from "../config.ts";
import { BztError } from "../errors.ts";
import { assertSafeNotificationData } from "../notification-privacy.ts";
import {
  extractWecomUserIdFromPrincipalKey,
  feedbackAliasesSchema,
  isWecomOnlyPrincipalKey,
  makeWecomOnlyPrincipalKey,
  principalTypeSchema,
  wecomOnlyPrincipalKeySchema,
  wecomUserIdSchema,
} from "../principal.ts";
import {
  execSql,
  execute,
  queryAll,
  queryOne,
  toStoreError,
} from "./sqlite-support.ts";

const instance = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const zentaoAccount = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const account = z.union([zentaoAccount, wecomOnlyPrincipalKeySchema]);
export const recipientGrantAccountSchema = account;
const productIds = z.array(z.int().positive());
export const recipientGrantProductsSchema = z.union([
  z.literal("*"),
  productIds.max(500),
]);
const storedProducts = z.union([z.literal("*"), productIds]);
const bit = z
  .union([z.literal(0), z.literal(1)])
  .transform((value) => value === 1);
const timestamp = z.int().nonnegative();
const privileges = {
  taskNotifyAuthorized: z.boolean(),
  bugNotifyAuthorized: z.boolean(),
  bugMinimalDisclosureApproved: z.boolean(),
  managerNotifyAuthorized: z.boolean(),
  allowedProducts: recipientGrantProductsSchema,
};
const displayName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const principal = {
  principalType: principalTypeSchema.default("zentao"),
  displayName: displayName.nullable().default(null),
  feedbackAliases: feedbackAliasesSchema.default([]),
};
function validPrincipal(row: {
  principalType: z.infer<typeof principalTypeSchema>;
  account: string;
  wecomUserId: string | null;
  displayName: string | null;
  taskNotifyAuthorized: boolean;
  managerNotifyAuthorized: boolean;
  taskDeadlineAdjustAuthorized: boolean;
}): boolean {
  if (row.principalType === "zentao")
    return !isWecomOnlyPrincipalKey(row.account);
  return (
    row.wecomUserId !== null &&
    extractWecomUserIdFromPrincipalKey(row.account) === row.wecomUserId &&
    row.displayName !== null &&
    !row.taskNotifyAuthorized &&
    !row.managerNotifyAuthorized &&
    !row.taskDeadlineAdjustAuthorized
  );
}
const confirmation = z
  .strictObject({
    account,
    wecomUserId: wecomUserIdSchema,
    ...privileges,
    ...principal,
    taskDeadlineAdjustAuthorized: z.boolean().default(false),
  })
  .refine(validPrincipal, "接收授权与身份类型不符。");
const disabledForExternal = z
  .boolean()
  .refine((enabled) => !enabled)
  .default(false);
export const wecomOnlyGrantConfirmationSchema = z
  .strictObject({
    account: wecomOnlyPrincipalKeySchema.optional(),
    wecomUserId: wecomUserIdSchema,
    displayName,
    feedbackAliases: principal.feedbackAliases,
    bugNotifyAuthorized: privileges.bugNotifyAuthorized,
    bugMinimalDisclosureApproved: privileges.bugMinimalDisclosureApproved,
    allowedProducts: privileges.allowedProducts,
    taskNotifyAuthorized: disabledForExternal,
    managerNotifyAuthorized: disabledForExternal,
    taskDeadlineAdjustAuthorized: disabledForExternal,
  })
  .refine(
    (row) =>
      row.account === undefined ||
      extractWecomUserIdFromPrincipalKey(row.account) === row.wecomUserId,
    "纯企微身份须与成员 ID 一致。",
  );
const grant = z
  .strictObject({
    instanceId: instance,
    account,
    wecomUserId: wecomUserIdSchema.nullable(),
    principalType: principalTypeSchema,
    displayName: displayName.nullable(),
    feedbackAliases: z
      .string()
      .transform((value, context): unknown => {
        try {
          return JSON.parse(value);
        } catch {
          context.addIssue({ code: "custom", message: "反馈别名格式不合法。" });
          return z.NEVER;
        }
      })
      .pipe(feedbackAliasesSchema),
    mappingStatus: z.enum(["pending", "approved", "revoked"]),
    taskNotifyAuthorized: bit,
    bugNotifyAuthorized: bit,
    bugMinimalDisclosureApproved: bit,
    managerNotifyAuthorized: bit,
    taskDeadlineAdjustAuthorized: bit,
    allowedProducts: z.string().transform((value, context) => {
      try {
        return storedProducts.parse(JSON.parse(value));
      } catch {
        context.addIssue({ code: "custom", message: "授权产品格式不合法。" });
        return z.NEVER;
      }
    }),
    matchState: z.enum(["matched", "ambiguous", "missing", "disabled"]),
    approvedBy: account.nullable(),
    approvedAt: timestamp.nullable(),
    revokedAt: timestamp.nullable(),
    updatedAt: timestamp,
  })
  .refine(validPrincipal, "接收授权与身份类型不符。");
export const notificationAdminActions = [
  "confirm",
  "revoke",
  "manager_save",
  "manager_revoke",
  "policy_save",
  "pilot_save",
  "deadline_remediate",
  "deadline_review_resolve",
  "collector_rotate",
  "collector_revoke",
  "receipt_confirm",
  "unknown_ack",
] as const;
const auditRow = z.strictObject({
  id: z.int().positive(),
  instanceId: instance,
  actorAccount: account,
  action: z.enum(notificationAdminActions),
  targetKey: account,
  summary: z.string(),
  createdAt: timestamp,
});
export type RecipientGrantConfirmation = z.input<typeof confirmation>;
export type WecomOnlyGrantConfirmation = z.input<
  typeof wecomOnlyGrantConfirmationSchema
>;
export type RecipientGrant = z.output<typeof grant>;

const migratedColumns = {
  task_deadline_adjust_authorized:
    "INTEGER NOT NULL DEFAULT 0 CHECK (task_deadline_adjust_authorized IN (0,1))",
  principal_type:
    "TEXT NOT NULL DEFAULT 'zentao' CHECK (principal_type IN ('zentao', 'wecom_only'))",
  display_name: "TEXT",
  feedback_aliases_json:
    "TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feedback_aliases_json) AND json_type(feedback_aliases_json) = 'array')",
};

const schema = `
CREATE TABLE IF NOT EXISTS notification_recipient_grants (
  instance_id TEXT NOT NULL,
  zentao_account TEXT NOT NULL,
  wecom_user_id TEXT,
  mapping_status TEXT NOT NULL CHECK (mapping_status IN ('pending','approved','revoked')),
  task_notify_authorized INTEGER NOT NULL CHECK (task_notify_authorized IN (0,1)),
  bug_notify_authorized INTEGER NOT NULL CHECK (bug_notify_authorized IN (0,1)),
  bug_minimal_disclosure_approved INTEGER NOT NULL CHECK (bug_minimal_disclosure_approved IN (0,1)),
  manager_notify_authorized INTEGER NOT NULL CHECK (manager_notify_authorized IN (0,1)),
  ${Object.entries(migratedColumns)
    .map(([name, declaration]) => `${name} ${declaration}`)
    .join(",\n  ")},
  allowed_products_json TEXT NOT NULL CHECK (
    json_valid(allowed_products_json) AND
    (json_type(allowed_products_json) = 'array' OR allowed_products_json = '"*"')
  ),
  match_state TEXT NOT NULL CHECK (match_state IN ('matched','ambiguous','missing','disabled')),
  approved_by TEXT,
  approved_at INTEGER,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (instance_id, zentao_account),
  CHECK (mapping_status <> 'approved' OR
    (wecom_user_id IS NOT NULL AND match_state = 'matched' AND approved_by IS NOT NULL AND approved_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS notification_recipient_approved_wecom
  ON notification_recipient_grants (instance_id, lower(wecom_user_id))
  WHERE mapping_status = 'approved';
`;
const auditSchema = `CREATE TABLE IF NOT EXISTS notification_admin_audit (
  id INTEGER PRIMARY KEY,
  instance_id TEXT NOT NULL,
  actor_account TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (${notificationAdminActions.map((action) => "'" + action + "'").join(",")})),
  target_key TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (json_valid(summary) AND json_type(summary) = 'object'),
  created_at INTEGER NOT NULL
) STRICT;
`;

export function ensureNotificationAdminAudit(db: DatabaseSync): void {
  execSql(db, auditSchema, "建立通知管理审计表");
  const declaration = queryOne(
    db,
    "SELECT sql FROM sqlite_master WHERE name = 'notification_admin_audit'",
    [],
    z.object({ sql: z.string() }),
    "读取管理审计表版本",
  )?.sql;
  if (
    notificationAdminActions.every((action) =>
      declaration?.includes("'" + action + "'"),
    )
  )
    return;
  execSql(db, "BEGIN IMMEDIATE", "迁移通知管理审计表");
  try {
    execSql(
      db,
      "ALTER TABLE notification_admin_audit RENAME TO notification_admin_audit_v1",
      "迁移通知管理审计表",
    );
    execSql(
      db,
      auditSchema +
        "INSERT INTO notification_admin_audit SELECT * FROM notification_admin_audit_v1; DROP TABLE notification_admin_audit_v1; COMMIT;",
      "迁移通知管理审计表",
    );
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const columns = `instance_id AS instanceId, zentao_account AS account,
  wecom_user_id AS wecomUserId, mapping_status AS mappingStatus,
  principal_type AS principalType, display_name AS displayName, feedback_aliases_json AS feedbackAliases,
  task_notify_authorized AS taskNotifyAuthorized, bug_notify_authorized AS bugNotifyAuthorized,
  bug_minimal_disclosure_approved AS bugMinimalDisclosureApproved,
  manager_notify_authorized AS managerNotifyAuthorized,
  task_deadline_adjust_authorized AS taskDeadlineAdjustAuthorized,
  allowed_products_json AS allowedProducts, match_state AS matchState,
  approved_by AS approvedBy, approved_at AS approvedAt, revoked_at AS revokedAt, updated_at AS updatedAt`;

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "接收授权字段不合法。");
  return result.data;
}

export function openRecipientGrantStore(options: {
  readonly dataDir: string;
  readonly clock: Clock;
  readonly env?: ConfigEnv;
}) {
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(options.dataDir, "notifications.db"), {
    timeout: 5000,
  });
  try {
    execSql(db, schema, "建立通知接收授权表");
    execSql(db, "BEGIN IMMEDIATE", "检查接收授权表版本");
    try {
      const columnExists = db.prepare(
        "SELECT 1 FROM pragma_table_info('notification_recipient_grants') WHERE name = ?",
      );
      for (const [name, declaration] of Object.entries(migratedColumns))
        if (!columnExists.get(name))
          execSql(
            db,
            `ALTER TABLE notification_recipient_grants ADD COLUMN ${name} ${declaration}`,
            "迁移接收授权表",
          );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    ensureNotificationAdminAudit(db);
  } catch (error) {
    db.close();
    throw error;
  }

  function transaction<T>(write: () => T): T {
    execSql(db, "BEGIN IMMEDIATE", "开始接收授权事务");
    try {
      const result = write();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw toStoreError("写入接收授权", error);
    }
  }

  function addAudit(
    instanceId: string,
    actor: string,
    action: "confirm" | "revoke",
    target: string,
    summary: Readonly<Record<string, boolean | number | "*">>,
    now: number,
  ): void {
    execute(
      db,
      `INSERT INTO notification_admin_audit
      (instance_id, actor_account, action, target_key, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
      [instanceId, actor, action, target, JSON.stringify(summary), now],
      "写入接收授权审计",
    );
  }

  const store = {
    hasGrants(instanceId: string): boolean {
      return (
        db
          .prepare(
            "SELECT 1 FROM notification_recipient_grants WHERE instance_id = ? LIMIT 1",
          )
          .get(validate(instance, instanceId)) !== undefined
      );
    },
    get(instanceId: string, target: string): RecipientGrant | undefined {
      return queryOne(
        db,
        "SELECT " +
          columns +
          " FROM notification_recipient_grants WHERE instance_id = ? AND zentao_account = ?",
        [validate(instance, instanceId), validate(account, target)],
        grant,
        "读取接收授权",
      );
    },
    list(instanceId: string): RecipientGrant[] {
      return queryAll(
        db,
        "SELECT " +
          columns +
          " FROM notification_recipient_grants WHERE instance_id = ? ORDER BY zentao_account",
        [validate(instance, instanceId)],
        grant,
        "读取接收授权",
      );
    },
    confirm(
      instanceId: string,
      actor: string,
      inputs: readonly RecipientGrantConfirmation[],
    ): void {
      assertNoConfigCredentials([instanceId, actor, inputs], options.env);
      const scope = validate(instance, instanceId);
      const administrator = validate(account, actor);
      const rows = inputs.map((row) => validate(confirmation, row));
      for (const row of rows)
        assertSafeNotificationData(
          [row.displayName, row.feedbackAliases],
          options.env,
        );
      if (new Set(rows.map((row) => row.account)).size !== rows.length)
        throw new BztError(
          "INVALID_INPUT",
          "同一批接收授权不可重复确认同一账号。",
        );
      const now = validate(timestamp, options.clock());
      transaction(() => {
        const owners = new Map(
          queryAll(
            db,
            "SELECT zentao_account AS account, wecom_user_id AS userId FROM notification_recipient_grants WHERE instance_id = ? AND mapping_status = 'approved'",
            [scope],
            z.object({ account, userId: wecomUserIdSchema }),
            "核对企微映射唯一性",
          ).map(({ account, userId }) => [userId.toLowerCase(), account]),
        );
        for (const { account, wecomUserId } of rows) {
          const key = wecomUserId.toLowerCase();
          const owner = owners.get(key);
          if (owner && owner !== account)
            throw new BztError(
              "PERMISSION_DENIED",
              "企微成员已绑定其他接收账号。",
            );
          owners.set(key, account);
        }
        const save = db.prepare(`INSERT INTO notification_recipient_grants (
            instance_id, zentao_account, wecom_user_id, mapping_status,
            task_notify_authorized, bug_notify_authorized, bug_minimal_disclosure_approved,
            manager_notify_authorized, task_deadline_adjust_authorized, allowed_products_json, match_state,
            approved_by, approved_at, updated_at, principal_type, display_name, feedback_aliases_json)
            VALUES (?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, ?)
            ON CONFLICT(instance_id, zentao_account) DO UPDATE SET
            wecom_user_id=excluded.wecom_user_id, mapping_status='approved',
            task_notify_authorized=excluded.task_notify_authorized,
            bug_notify_authorized=excluded.bug_notify_authorized,
            bug_minimal_disclosure_approved=excluded.bug_minimal_disclosure_approved,
            manager_notify_authorized=excluded.manager_notify_authorized,
            task_deadline_adjust_authorized=excluded.task_deadline_adjust_authorized,
            allowed_products_json=excluded.allowed_products_json, match_state='matched',
            approved_by=excluded.approved_by, approved_at=excluded.approved_at,
            revoked_at=NULL, updated_at=excluded.updated_at,
            principal_type=excluded.principal_type, display_name=excluded.display_name,
            feedback_aliases_json=excluded.feedback_aliases_json`);
        for (const {
          account,
          wecomUserId,
          allowedProducts,
          principalType,
          displayName,
          feedbackAliases,
          ...rights
        } of rows) {
          const scopeIds =
            allowedProducts === "*"
              ? "*"
              : [...new Set(allowedProducts)].sort((a, b) => a - b);
          save.run(
            scope,
            account,
            wecomUserId,
            Number(rights.taskNotifyAuthorized),
            Number(rights.bugNotifyAuthorized),
            Number(rights.bugMinimalDisclosureApproved),
            Number(rights.managerNotifyAuthorized),
            Number(rights.taskDeadlineAdjustAuthorized),
            JSON.stringify(scopeIds),
            administrator,
            now,
            now,
            principalType,
            displayName,
            JSON.stringify(feedbackAliases),
          );
          addAudit(
            scope,
            administrator,
            "confirm",
            account,
            {
              ...rights,
              productCount: scopeIds === "*" ? scopeIds : scopeIds.length,
            },
            now,
          );
        }
      });
    },
    confirmWecomOnly(
      instanceId: string,
      actor: string,
      inputs: readonly WecomOnlyGrantConfirmation[],
    ): void {
      assertNoConfigCredentials(inputs, options.env);
      store.confirm(
        instanceId,
        actor,
        inputs.map((input) => {
          const row = validate(wecomOnlyGrantConfirmationSchema, input);
          return {
            ...row,
            account: makeWecomOnlyPrincipalKey(row.wecomUserId),
            principalType: "wecom_only",
          };
        }),
      );
    },
    revoke(instanceId: string, actor: string, target: string): void {
      assertNoConfigCredentials([instanceId, actor, target], options.env);
      const scope = validate(instance, instanceId);
      const administrator = validate(account, actor);
      const recipient = validate(account, target);
      const now = validate(timestamp, options.clock());
      transaction(() => {
        const changed = execute(
          db,
          `UPDATE notification_recipient_grants
          SET mapping_status = 'revoked', task_notify_authorized = 0,
            bug_notify_authorized = 0, bug_minimal_disclosure_approved = 0,
            manager_notify_authorized = 0, task_deadline_adjust_authorized = 0, revoked_at = ?, updated_at = ?
          WHERE instance_id = ? AND zentao_account = ? AND mapping_status <> 'revoked'`,
          [now, now, scope, recipient],
          "撤销接收授权",
        );
        if (changed)
          addAudit(scope, administrator, "revoke", recipient, {}, now);
      });
    },
    audit(instanceId: string) {
      return queryAll(
        db,
        `SELECT id, instance_id AS instanceId, actor_account AS actorAccount,
        action, target_key AS targetKey, summary, created_at AS createdAt
        FROM notification_admin_audit WHERE instance_id = ? ORDER BY id`,
        [validate(instance, instanceId)],
        auditRow,
        "读取接收授权审计",
      );
    },
    close: (): void => db.close(),
  };
  return store;
}

export type RecipientGrantStore = ReturnType<typeof openRecipientGrantStore>;
