import type { BztError } from "../core/errors.ts";

const authRecheckReasons = {
  ZENTAO_UNAVAILABLE: "禅道身份复核暂不可用，请稍后重试。",
  ZENTAO_TIMEOUT: "禅道身份复核超时，请稍后重试。",
} as const;

export function authRecheckGapCode(reason: string) {
  if (reason === authRecheckReasons.ZENTAO_UNAVAILABLE)
    return "ZENTAO_UNAVAILABLE";
  if (reason === authRecheckReasons.ZENTAO_TIMEOUT) return "ZENTAO_TIMEOUT";
  return undefined;
}

export function readGapReason(source: string, error: BztError) {
  if (
    error.details?.phase === "auth_recheck" &&
    (error.code === "ZENTAO_UNAVAILABLE" || error.code === "ZENTAO_TIMEOUT")
  )
    return authRecheckReasons[error.code];
  if (source.startsWith("tasks:") && error.code === "PERMISSION_DENIED")
    return "当前账号没有该迭代的查看权限。需纳入统计时，请联系项目负责人在禅道核对迭代访问授权。";
  return `读取失败（${error.code}）。`;
}
