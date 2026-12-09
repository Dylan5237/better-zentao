import { z } from "zod";
import { BztError } from "./errors.ts";
import {
  extractWecomUserIdFromPrincipalKey,
  isWecomOnlyPrincipalKey,
  wecomOnlyPrincipalKeySchema,
  wecomUserIdSchema,
} from "./principal.ts";

export { wecomUserIdSchema } from "./principal.ts";

const exactAccount = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const mappingSchema = z
  .strictObject({
    instanceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    zentaoAccount: z.union([exactAccount, wecomOnlyPrincipalKeySchema]),
    wecomUserId: wecomUserIdSchema,
    status: z.enum(["approved", "pending", "revoked"]),
    approvedBy: exactAccount.optional(),
    approvedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    ({ zentaoAccount, wecomUserId }) =>
      !isWecomOnlyPrincipalKey(zentaoAccount) ||
      extractWecomUserIdFromPrincipalKey(zentaoAccount) === wecomUserId,
    { path: ["zentaoAccount"], message: "纯企微身份须与成员 ID 一致。" },
  );

export const wecomIdentityMappingsSchema = z
  .array(mappingSchema)
  .superRefine((mappings, ctx) => {
    const accounts = new Set<string>();
    const users = new Set<string>();
    for (const [index, mapping] of mappings.entries()) {
      const account = JSON.stringify([
        mapping.instanceId,
        mapping.zentaoAccount,
      ]);
      const user = JSON.stringify([
        mapping.instanceId,
        mapping.wecomUserId.toLowerCase(),
      ]);
      if (accounts.has(account))
        ctx.addIssue({
          code: "custom",
          path: [index, "zentaoAccount"],
          message: "ambiguous_mapping",
        });
      if (users.has(user))
        ctx.addIssue({
          code: "custom",
          path: [index, "wecomUserId"],
          message: "duplicate_wecom_user",
        });
      accounts.add(account);
      users.add(user);
    }
  });

export type WecomIdentityMapping = Readonly<z.infer<typeof mappingSchema>>;
export type WecomIdentityResolution =
  | { readonly status: "approved"; readonly mapping: WecomIdentityMapping }
  | { readonly status: "pending" | "revoked" | "missing" | "ambiguous" };

export interface WecomIdentityResolver {
  resolve(instanceId: string, account: string): WecomIdentityResolution;
  listApprovedForInstance(instanceId: string): readonly WecomIdentityMapping[];
  hasUniqueMapping(instanceId: string, account: string): boolean;
}

export function createWecomIdentityResolver(
  mappings: readonly WecomIdentityMapping[],
): WecomIdentityResolver {
  const parsed = wecomIdentityMappingsSchema.safeParse(mappings);
  if (!parsed.success) {
    const issue = parsed.error.issues.find(
      ({ message }) =>
        message === "ambiguous_mapping" || message === "duplicate_wecom_user",
    );
    throw new BztError(
      "INVALID_INPUT",
      "企微应用身份映射不合法。" + (issue ? " " + issue.message : ""),
    );
  }
  const registry = new Map<string, Map<string, WecomIdentityMapping>>();
  for (const mapping of parsed.data) {
    const accounts =
      registry.get(mapping.instanceId) ??
      new Map<string, WecomIdentityMapping>();
    accounts.set(mapping.zentaoAccount, Object.freeze(mapping));
    registry.set(mapping.instanceId, accounts);
  }
  function resolve(
    instanceId: string,
    account: string,
  ): WecomIdentityResolution {
    const mapping = registry.get(instanceId)?.get(account);
    if (!mapping) return { status: "missing" };
    return mapping.status === "approved"
      ? { status: "approved", mapping }
      : { status: mapping.status };
  }
  return {
    resolve,
    listApprovedForInstance: (instanceId) =>
      [...(registry.get(instanceId)?.values() ?? [])].filter(
        ({ status }) => status === "approved",
      ),
    hasUniqueMapping: (instanceId, account) =>
      resolve(instanceId, account).status === "approved",
  };
}
