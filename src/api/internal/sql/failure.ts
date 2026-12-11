import type { SqlGapCode, SqlGapReason, SqlReadGap } from "./types.ts";

/** 内部失败信号：只携带已分类的缺口，不携带驱动错误文本。 */
export class ReadFailure extends Error {
  public readonly gap: SqlReadGap;

  constructor(gap: SqlReadGap) {
    super(gap.code);
    this.name = "ReadFailure";
    this.gap = gap;
  }
}

export function gap(
  code: SqlGapCode,
  reason: SqlGapReason,
  metrics?: SqlReadGap["metrics"],
): SqlReadGap {
  return {
    code,
    reason,
    retryable: true,
    ...(metrics === undefined ? {} : { metrics }),
  };
}

export function failRead(
  code: SqlGapCode,
  reason: SqlGapReason,
  metrics?: SqlReadGap["metrics"],
): never {
  throw new ReadFailure(gap(code, reason, metrics));
}
