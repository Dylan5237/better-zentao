import { assertNoConfigCredentials, type ConfigEnv } from "./config.ts";
import { BztError } from "./errors.ts";

const privateField =
  /^(?:raw(?:body|response|payload)|patient(?:id|name|record)?|medical(?:record|history)|clinical(?:record|note)|病人|患者|姓名|手机号|身份证(?:号)?|病历(?:号)?|诊断(?:结果)?)$/iu;
const labelledPrivateText =
  /(?:患者(?:姓名|编号)?|病人(?:姓名|编号)?|病历号|身份证号|手机号|诊断结果|patient(?:[\s_-]*(?:name|id|record))|medical[\s_-]*record)\s*["']?\s*[:：=]/iu;
export const privateNotificationLabel =
  /患者|病历|病人|诊疗|诊断|病例|身份证|医保|手机号|住院号|门诊号|姓名|patient|medical\.record/iu;

export function sanitizeNotificationInlineText(
  text: string | null | undefined,
  maxChars: number,
  env?: ConfigEnv,
): string | undefined {
  if (!text?.trim() || maxChars < 1) return;
  try {
    assertSafeNotificationData(text, env);
  } catch {
    return;
  }
  if (
    privateNotificationLabel.test(text) ||
    /(?:\d[\s-]*){7,}|https?:|@|medical.record/iu.test(text)
  )
    return;
  const cleaned = text
    .replace(/[\p{Cc}\p{Cf}<>\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return [...cleaned].slice(0, maxChars).join("") || undefined;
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
      (labelledPrivateText.test(value) ||
        /^\s*(?:\{|\[\s*[\[{]|[\x60]{3}(?:json|xml)\b)/iu.test(value))
    )
      throw new BztError("INVALID_INPUT", "通知字段含疑似业务原文或个人资料。");
    if (value === null || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (privateField.test(key.replace(/[_-]/gu, "")))
        throw new BztError(
          "INVALID_INPUT",
          "通知字段含疑似业务原文或个人资料。",
        );
      pending.push(child);
    }
  }
}
