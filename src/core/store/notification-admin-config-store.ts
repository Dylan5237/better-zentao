import { isWecomOnlyPrincipalKey } from "../principal.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { ConfigEnv } from "../config.ts";
import {
  managerScopeRuleSchema,
  legacyTaskNotifyPolicySchema,
  taskNotifyPolicySchema,
  type ManagerScopeRule,
  type TaskNotifyPolicyConfig,
} from "../dto/task-notification.ts";
import { BztError } from "../errors.ts";
import {
  assertSafeNotificationData,
  sanitizeNotificationInlineText,
} from "../notification-privacy.ts";
import {
  ensureNotificationAdminAudit,
  notificationAdminActions,
  recipientGrantAccountSchema,
} from "./recipient-grant-store.ts";
import { execSql, execute, queryAll, queryOne } from "./sqlite-support.ts";

const key = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const instance = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const jsonRow = z.object({ payload: z.string() });
const action = z.enum(notificationAdminActions);
export const notificationPilotScopeSchema = z.strictObject({
  enabled: z.boolean(),
  accounts: z.array(recipientGrantAccountSchema),
  products: z.array(z.int().positive()),
  includeParentTasks: z.boolean(),
  maxSendCount: z.int().nonnegative().max(1000).nullable().optional(),
});
export type NotificationPilotScope = z.infer<
  typeof notificationPilotScopeSchema
>;
const schema = `
CREATE TABLE IF NOT EXISTS notification_pilot_scopes (
  instance_id TEXT PRIMARY KEY, payload TEXT NOT NULL
    CHECK (json_valid(payload) AND json_type(payload) = 'object')
) STRICT;
CREATE TABLE IF NOT EXISTS notification_manager_scopes (
  instance_id TEXT NOT NULL, rule_id TEXT NOT NULL, payload TEXT NOT NULL
    CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  PRIMARY KEY(instance_id, rule_id)
) STRICT;
CREATE TABLE IF NOT EXISTS notification_task_policies (
  instance_id TEXT PRIMARY KEY, payload TEXT NOT NULL
    CHECK (json_valid(payload) AND json_type(payload) = 'object')
) STRICT;
CREATE TABLE IF NOT EXISTS notification_collector_protection (
  instance_id TEXT PRIMARY KEY, rejections INTEGER NOT NULL CHECK (rejections BETWEEN 0 AND 2)
) STRICT;
`;

function validated<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new BztError("INVALID_INPUT", "通知管理配置字段不合法。");
  return parsed.data;
}

export function openNotificationAdminConfigStore(options: {
  readonly dataDir: string;
  readonly clock: Clock;
  readonly env?: ConfigEnv;
}) {
  const { clock, env } = options;
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(options.dataDir, "notifications.db"), {
    timeout: 5000,
  });
  try {
    ensureNotificationAdminAudit(db);
    execSql(db, schema, "建立通知管理配置");
  } catch (error) {
    db.close();
    throw error;
  }
  function transaction(run: () => void): void {
    execSql(db, "BEGIN IMMEDIATE", "开始通知配置事务");
    try {
      run();
      execSql(db, "COMMIT", "提交通知配置");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function audit(
    instanceId: string,
    actor: string,
    operation: z.input<typeof action>,
    target: string,
    count = 1,
  ): void {
    execute(
      db,
      `INSERT INTO notification_admin_audit
      (instance_id, actor_account, action, target_key, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        validated(instance, instanceId),
        validated(key, actor),
        validated(action, operation),
        validated(key, target),
        JSON.stringify({ count }),
        clock(),
      ],
      "写入通知配置审计",
    );
  }
  function checkText(input: unknown): void {
    assertSafeNotificationData(input, env);
    const pending: [string, unknown][] = [["", input]];
    while (pending.length > 0) {
      const [field, item] = pending.pop()!;
      if (typeof item === "string") {
        const valid = ["id", "instanceId", "ruleId"].includes(field)
          ? /^[A-Za-z0-9_.:-]{1,100}$/u.test(item)
          : sanitizeNotificationInlineText(item, 100, env) === item;
        if (!valid)
          throw new BztError(
            "INVALID_INPUT",
            "通知配置含敏感文字或不安全字符。",
          );
      }
      if (item && typeof item === "object")
        pending.push(...Object.entries(item));
    }
  }
  function saveRule(rule: ManagerScopeRule, preserveExisting = false): void {
    execute(
      db,
      `INSERT INTO notification_manager_scopes (instance_id, rule_id, payload) VALUES (?, ?, ?)
      ON CONFLICT(instance_id, rule_id)
        ${preserveExisting ? "DO NOTHING" : "DO UPDATE SET payload=excluded.payload"}`,
      [rule.instanceId, rule.id, JSON.stringify(rule)],
      "保存管理范围",
    );
  }
  function savePolicy(
    instanceId: string,
    policy: TaskNotifyPolicyConfig,
  ): void {
    execute(
      db,
      `INSERT INTO notification_task_policies (instance_id,payload) VALUES (?,?)
      ON CONFLICT(instance_id) DO UPDATE SET payload=excluded.payload`,
      [instanceId, JSON.stringify(policy)],
      "保存任务策略",
    );
  }
  function getPolicy(instanceId: string): TaskNotifyPolicyConfig | undefined {
    const row = queryOne(
      db,
      "SELECT payload FROM notification_task_policies WHERE instance_id=?",
      [validated(instance, instanceId)],
      jsonRow,
      "读取任务策略",
    );
    return (
      row && validated(legacyTaskNotifyPolicySchema, JSON.parse(row.payload))
    );
  }
  function listManagerScopes(instanceId: string): ManagerScopeRule[] {
    return queryAll(
      db,
      "SELECT payload FROM notification_manager_scopes WHERE instance_id=? ORDER BY rule_id",
      [validated(instance, instanceId)],
      jsonRow,
      "读取管理范围",
    ).map(({ payload }) =>
      validated(managerScopeRuleSchema, JSON.parse(payload)),
    );
  }
  return {
    seed(
      instanceId: string,
      rules: readonly ManagerScopeRule[],
      policy: TaskNotifyPolicyConfig,
    ): void {
      transaction(() => {
        if (getPolicy(instanceId)) return;
        for (const rule of rules) {
          if (rule.instanceId !== instanceId) continue;
          // 历史时间戳由服务产生，只校验业务配置中的自由文字。
          const { id, managerAccount, scope, label } = rule;
          checkText({
            id,
            instanceId: rule.instanceId,
            managerAccount,
            scope,
            label,
          });
          saveRule(validated(managerScopeRuleSchema, rule), true);
        }
        const seed = validated(legacyTaskNotifyPolicySchema, {
          ...policy,
          scopedOverrides: policy.scopedOverrides.filter(
            (rule) => rule.instanceId === instanceId,
          ),
        });
        checkText(seed);
        savePolicy(instanceId, seed);
      });
    },
    listManagerScopes,
    getPolicy,
    getPilotScope(instanceId: string): NotificationPilotScope {
      const row = queryOne(
        db,
        "SELECT payload FROM notification_pilot_scopes WHERE instance_id=?",
        [validated(instance, instanceId)],
        jsonRow,
        "读取通知试点范围",
      );
      if (!row) {
        return {
          enabled: false,
          accounts: [],
          products: [],
          includeParentTasks: false,
        };
      }
      const parsed = validated(
        notificationPilotScopeSchema,
        JSON.parse(row.payload),
      );
      const { maxSendCount, ...base } = parsed;
      return typeof maxSendCount === "number"
        ? { ...base, maxSendCount }
        : base;
    },
    savePilotScope(
      instanceId: string,
      actor: string,
      input: NotificationPilotScope,
    ): void {
      const id = validated(instance, instanceId);
      const parsed = validated(notificationPilotScopeSchema, input);
      const { maxSendCount, ...base } = parsed;
      const scope =
        typeof maxSendCount === "number" ? { ...base, maxSendCount } : base;
      checkText(scope);
      transaction(() => {
        execute(
          db,
          `INSERT INTO notification_pilot_scopes (instance_id,payload) VALUES (?,?)
          ON CONFLICT(instance_id) DO UPDATE SET payload=excluded.payload`,
          [id, JSON.stringify(scope)],
          "保存通知试点范围",
        );
        audit(id, actor, "pilot_save", "pilot_scope");
      });
    },
    saveManagerScopes(
      instanceId: string,
      actor: string,
      rows: readonly ManagerScopeRule[],
    ): void {
      const values = rows.map((row) => validated(managerScopeRuleSchema, row));
      checkText(values);
      if (
        values.some(({ managerAccount }) =>
          isWecomOnlyPrincipalKey(managerAccount),
        )
      )
        throw new BztError("INVALID_INPUT", "主管必须使用禅道账号。");
      if (
        values.some((row) => row.instanceId !== instanceId) ||
        new Set(values.map(({ id }) => id)).size !== values.length
      )
        throw new BztError("INVALID_INPUT", "规则编号重复或超出当前实例。");
      transaction(() => {
        for (const row of values) {
          validated(key, row.id);
          saveRule({ ...row, updatedBy: actor, updatedAt: String(clock()) });
          audit(instanceId, actor, "manager_save", row.id);
        }
      });
    },
    revokeManagerScope(instanceId: string, actor: string, id: string): void {
      transaction(() => {
        const rule = listManagerScopes(instanceId).find(
          (entry) => entry.id === id,
        );
        if (!rule)
          throw new BztError("NOT_FOUND", "未找到当前实例的管理范围。");
        const now = String(clock());
        saveRule({
          ...rule,
          enabled: false,
          revokedAt: now,
          updatedAt: now,
          updatedBy: actor,
        });
        audit(instanceId, actor, "manager_revoke", id);
      });
    },
    saveTaskPolicy(
      instanceId: string,
      actor: string,
      input: TaskNotifyPolicyConfig,
    ): void {
      const policy = validated(taskNotifyPolicySchema, input);
      checkText(policy);
      if (
        policy.scopedOverrides.some((row) => row.instanceId !== instanceId) ||
        new Set(policy.scopedOverrides.map(({ id }) => id)).size !==
          policy.scopedOverrides.length
      )
        throw new BztError("INVALID_INPUT", "策略覆盖编号重复或超出当前实例。");
      transaction(() => {
        savePolicy(instanceId, policy);
        audit(
          instanceId,
          actor,
          "policy_save",
          "task_policy",
          policy.scopedOverrides.length,
        );
      });
    },
    collectorProtection(instanceId: string) {
      const scope = validated(instance, instanceId);
      return {
        read: () =>
          queryOne(
            db,
            "SELECT rejections FROM notification_collector_protection WHERE instance_id=?",
            [scope],
            z.object({ rejections: z.int() }),
            "读取认证保护",
          )?.rejections ?? 0,
        save: (rejections: number) => {
          execute(
            db,
            `INSERT INTO notification_collector_protection VALUES (?,?)
            ON CONFLICT(instance_id) DO UPDATE SET rejections=excluded.rejections`,
            [scope, validated(z.int().min(0).max(2), rejections)],
            "更新认证保护",
          );
        },
      };
    },
    audit,
    close: () => db.close(),
  };
}
export type NotificationAdminConfigStore = ReturnType<
  typeof openNotificationAdminConfigStore
>;
