import { normalizeForPrivacyCheck } from "./dto/notification.ts";
import { assertNoConfigCredentials, type ConfigEnv } from "./config.ts";
import { BztError } from "./errors.ts";

const privateField =
  /^(?:raw(?:body|response|payload)|patient(?:id|name|record)?|medical(?:record|history)|clinical(?:record|note)|病人|患者|姓名|手机号|身份证(?:号)?|病历(?:号)?|诊断(?:结果)?)$/iu;
const labelledPrivateText =
  /(?:患者(?:姓名|编号)?|病人(?:姓名|编号)?|病历号|身份证号|手机号|诊断结果|patient(?:[\s_-]*(?:name|id|record))|medical[\s_-]*record)\s*["']?\s*[:：=]/iu;
export const privateNotificationLabel =
  /患者|病历|病人|诊疗|诊断|病例|身份证|医保|手机号|住院号|门诊号|姓名|patient|medical\.record/iu;

export function escapeMarkdownField(text: string, maxBytes: number): string {
  return escapeField(text, maxBytes, (char) =>
    /[\\\x60*_[\]~()<>!|&]/u.test(char) ? "\\" + char : char,
  );
}

const htmlEntities: Record<string, string> = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  '"': "&quot;",
};

export function escapeHtmlField(text: string, maxBytes: number): string {
  return escapeField(text, maxBytes, (char) => htmlEntities[char] ?? char);
}

function escapeField(
  text: string,
  maxBytes: number,
  escape: (char: string) => string,
): string {
  let result = "";
  let remaining = maxBytes;
  for (const char of text) {
    const encoded = escape(char);
    remaining -= Buffer.byteLength(encoded);
    if (remaining < 0) break;
    result += encoded;
  }
  return result;
}

export function sanitizeNotificationInlineText(
  text: string | null | undefined,
  maxChars: number,
  env?: ConfigEnv,
  preserveMarkup = false,
): string | undefined {
  if (!text?.trim() || maxChars < 1) return;
  try {
    assertSafeNotificationData(text, env);
  } catch {
    return;
  }
  if (
    [text, normalizeForPrivacyCheck(text)].some(
      (value) =>
        privateNotificationLabel.test(value) ||
        /(?:\d[\s-]*){7,}|https?:|@|medical.record/iu.test(value),
    )
  )
    return;
  const cleaned = text
    .replace(preserveMarkup ? /[\p{Cc}\p{Cf}]+/gu : /[\p{Cc}\p{Cf}<>]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return [...cleaned].slice(0, maxChars).join("") || undefined;
}

export function sanitizeReviewEvidenceNote(
  input: string,
  env?: ConfigEnv,
): string {
  const value = input.replace(/(?:\r?\n)+/gu, " ").trim();
  const length = [...value].length;
  const withoutDates = value.replace(
    /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/gu,
    "日期",
  );
  assertSafeNotificationData(value, env);
  if (
    /[\p{Cc}\p{Cf}<>]/u.test(input.replace(/\r?\n/gu, "")) ||
    length < 2 ||
    length > 200 ||
    /(?:\bwww\.|\b\w+:\/\/)/iu.test(normalizeForPrivacyCheck(withoutDates)) ||
    !sanitizeNotificationInlineText(withoutDates, 200, env)
  )
    throw new BztError(
      "INVALID_INPUT",
      "复核说明含不安全字符或敏感内容，或长度超限。",
    );
  return value;
}

/** 文本只接收业务服务已最小化的模板。这里额外拒绝可识别的正文和隐私字段。 */
export function assertSafeNotificationData(
  input: unknown,
  env: ConfigEnv = {},
): void {
  assertNoConfigCredentials(input, env);
  const pending = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (
      typeof value === "string" &&
      [value, normalizeForPrivacyCheck(value)].some(
        (text) =>
          labelledPrivateText.test(text) ||
          /^\s*(?:\{|\[\s*[\[{]|[\x60]{3}(?:json|xml)\b)/iu.test(text),
      )
    )
      throw new BztError("INVALID_INPUT", "通知字段含疑似业务原文或个人资料。");
    if (value === null || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (
        [key, normalizeForPrivacyCheck(key)].some((text) =>
          privateField.test(text.replace(/[_-]/gu, "")),
        )
      )
        throw new BztError(
          "INVALID_INPUT",
          "通知字段含疑似业务原文或个人资料。",
        );
      pending.push(child);
    }
  }
}
