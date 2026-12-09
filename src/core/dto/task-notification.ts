import { z } from "zod";
import { isWecomOnlyPrincipalKey } from "../principal.ts";
import { notificationTimeSchema, quietHoursSchema } from "./notification.ts";

const text = z.string().trim().min(1);
const positive = z.int().positive();
const instanceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const product = z.strictObject({
  type: z.literal("product"),
  productId: positive,
});
const project = z
  .strictObject({
    type: z.literal("project_or_execution"),
    projectId: positive.optional(),
    executionId: positive.optional(),
  })
  .refine(
    (value) => value.projectId !== undefined || value.executionId !== undefined,
  );
const membership = z
  .strictObject({
    type: z.literal("team_or_department"),
    teamKeys: z.array(text).min(1).optional(),
    deptIds: z.array(positive).min(1).optional(),
  })
  .refine(
    (value) => value.teamKeys !== undefined || value.deptIds !== undefined,
  );

export const managerScopeRuleSchema = z.strictObject({
  id: text,
  instanceId,
  managerAccount: text.refine(
    (value) =>
      value !== "__unrouted__" &&
      value !== "__multiple__" &&
      !isWecomOnlyPrincipalKey(value),
  ),
  scope: z.discriminatedUnion("type", [
    product,
    z.strictObject({
      type: z.literal("product_module"),
      productId: positive,
      moduleId: positive,
    }),
    project,
    z.strictObject({
      type: z.literal("employees"),
      accounts: z.array(text).min(1),
    }),
    membership,
  ]),
  enabled: z.boolean(),
  label: text.optional(),
  revokedAt: text.optional(),
  updatedBy: text.optional(),
  updatedAt: text.optional(),
});
export type ManagerScopeRule = z.output<typeof managerScopeRuleSchema>;

const policyPatch = z
  .strictObject({
    workdaysOnly: z.boolean(),
    digestRunAt: notificationTimeSchema,
    dueSoonWorkdays: z.int().nonnegative(),
    emptyDigestBehavior: z.enum(["skip", "send"]),
    keyEvents: z
      .strictObject({
        firstOverdue: z.boolean(),
        dueToday: z.boolean(),
        taskAssigned: z.boolean(),
      })
      .partial(),
    ongoingOverdueMode: z.enum(["digest_only", "every_n_workdays"]),
    overdueEveryNWorkdays: positive,
    quietHours: quietHoursSchema,
    quietHoursPolicy: z.enum(["defer", "skip"]),
  })
  .partial();
const defaultQuietHours: [string, string] = ["20:00", "08:30"];
const taskPolicy = policyPatch.transform((input) => ({
  workdaysOnly: true,
  digestRunAt: "09:00",
  dueSoonWorkdays: 3,
  emptyDigestBehavior: "skip" as const,
  ongoingOverdueMode: "digest_only" as const,
  overdueEveryNWorkdays: 1,
  quietHours: defaultQuietHours,
  quietHoursPolicy: "defer" as const,
  ...input,
  keyEvents: {
    firstOverdue: true,
    dueToday: true,
    taskAssigned: true,
    ...input.keyEvents,
  },
}));
const policyOverride = z.strictObject({
  id: text.refine((id) => id !== "global"),
  instanceId,
  scope: z.discriminatedUnion("type", [product, project, membership]),
  policy: policyPatch,
});
export const taskNotifyPolicySchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    global: taskPolicy.prefault({}),
    scopedOverrides: z
      .array(policyOverride)
      .default([])
      .refine(
        (rules) =>
          new Set(
            rules.map(({ instanceId, id }) => JSON.stringify([instanceId, id])),
          ).size === rules.length,
      ),
  })
  .prefault({});
export type TaskNotifyPolicy = z.output<typeof taskPolicy>;
export type TaskPolicyOverride = z.output<typeof policyOverride>;
export type TaskNotifyPolicyConfig = z.output<typeof taskNotifyPolicySchema>;

// Existing runtime configuration predates the reserved diagnostic ID.
export const legacyTaskNotifyPolicySchema = z.preprocess((input) => {
  const legacy = z
    .object({
      scopedOverrides: z.array(
        z.object({ id: z.string(), instanceId: z.string() }).passthrough(),
      ),
    })
    .passthrough()
    .safeParse(input);
  if (!legacy.success) return input;
  const rules = legacy.data.scopedOverrides;
  return {
    ...legacy.data,
    scopedOverrides: rules.map((rule) => {
      if (rule.id !== "global") return rule;
      let id = "legacy-global";
      const used = new Set(
        rules
          .filter((other) => other.instanceId === rule.instanceId)
          .map((other) => other.id),
      );
      while (used.has(id)) id += "-old";
      return { ...rule, id };
    }),
  };
}, taskNotifyPolicySchema);
