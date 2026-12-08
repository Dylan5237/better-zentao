import { z } from "zod";

export const principalTypeSchema = z.enum(["zentao", "wecom_only"]);
export const WECOM_ONLY_PRINCIPAL_PREFIX = "wecom:";

export const wecomUserIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u)
  .refine((id) => !/^@?all$/iu.test(id) && !id.includes("|"), {
    message: "企微成员 ID 必须为单一成员。",
  });

export function isWecomOnlyPrincipalKey(key: string): boolean {
  return key.startsWith(WECOM_ONLY_PRINCIPAL_PREFIX);
}

export function makeWecomOnlyPrincipalKey(wecomUserId: string): string {
  return WECOM_ONLY_PRINCIPAL_PREFIX + wecomUserIdSchema.parse(wecomUserId);
}

export function extractWecomUserIdFromPrincipalKey(
  key: string,
): string | undefined {
  if (!isWecomOnlyPrincipalKey(key)) return;
  return wecomUserIdSchema.safeParse(
    key.slice(WECOM_ONLY_PRINCIPAL_PREFIX.length),
  ).data;
}

export const wecomOnlyPrincipalKeySchema = z
  .string()
  .refine((key) => extractWecomUserIdFromPrincipalKey(key) !== undefined);

export function normalizeFeedbackMatchText(value: string): string {
  return value.trim().normalize("NFC");
}

export const feedbackAliasSchema = z
  .string()
  .refine(
    (alias) =>
      !/[\p{Cc}\p{Cf},，、;；/]|&(?:amp|lt|gt|quot|#039);/u.test(alias),
    "反馈别名不能包含控制字符、分隔符或 HTML 实体。",
  )
  .transform((alias) => alias.trim())
  .refine(
    (alias) => alias !== "" && [...alias].length <= 64,
    "反馈别名须为 1 到 64 个字符。",
  );

export const feedbackAliasesSchema = z
  .array(feedbackAliasSchema)
  .transform((aliases) => [...new Set(aliases.map(normalizeFeedbackMatchText))])
  .pipe(z.array(feedbackAliasSchema).max(20));

export function normalizeFeedbackAliases(aliases: readonly string[]): string[] {
  return feedbackAliasesSchema.parse(aliases);
}
