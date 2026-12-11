import type { Clock } from "../../../core/clock.ts";
import { sqlReadBudget } from "./types.ts";

export function remainingMs(clock: Clock, deadline: number): number {
  return deadline - clock();
}

/**
 * 每条语句最多使用剩余的读取预算，并且不超过默认 1,250 ms。
 * 返回值同时作为驱动 `timeout` 参数：由 MariaDB 服务端中止语句，
 * 而不是仅让客户端放弃等待。
 */
export function statementTimeoutMs(
  clock: Clock,
  deadline: number,
): number | undefined {
  const remaining = remainingMs(clock, deadline);
  if (remaining <= 0) return undefined;
  return Math.max(
    1,
    Math.min(sqlReadBudget.maxStatementTimeMs, Math.floor(remaining)),
  );
}
