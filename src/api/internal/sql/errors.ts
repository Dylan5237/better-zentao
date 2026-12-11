import { z } from "zod";
import { BztError } from "../../../core/errors.ts";
import { gap } from "./failure.ts";
import type { SqlReadGap } from "./types.ts";

const driverError = z.object({
  errno: z.int().optional(),
  code: z.string().optional(),
});

const timeoutCodes = new Set(["ER_STATEMENT_TIMEOUT"]);
const lockTimeoutCodes = new Set(["ER_LOCK_WAIT_TIMEOUT"]);
const rowLimitCodes = new Set([
  "ER_QUERY_EXCEEDED_ROWS_EXAMINED_LIMIT",
  "ER_QUERY_TIMEOUT",
]);
const schemaCodes = new Set([
  "ER_NO_SUCH_TABLE",
  "ER_BAD_FIELD_ERROR",
  "ER_UNKNOWN_TABLE",
  "ER_BAD_DB_ERROR",
  "ER_PARSE_ERROR",
  "ER_UNKNOWN_ERROR",
]);
const connectionCodes = new Set([
  "ER_ACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_ACCESS_DENIED_NO_PASSWORD_ERROR",
  "ER_CON_COUNT_ERROR",
  "ER_TOO_MANY_USER_CONNECTIONS",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "PROTOCOL_CONNECTION_LOST",
]);

/**
 * 驱动错误只按错误号/错误码分类，不回传消息或语句。
 * 数据库访问失败属于可恢复的 SQL 不可用，不冒充用户授权拒绝。
 */
export function mapSqlError(error: unknown): SqlReadGap {
  const parsed = driverError.safeParse(error);
  const errno = parsed.success ? parsed.data.errno : undefined;
  const code = parsed.success ? parsed.data.code?.toUpperCase() : undefined;

  if (errno === 1969 || (code !== undefined && timeoutCodes.has(code)))
    return gap("sql_timeout", "statement_timeout");
  if (errno === 1205 || (code !== undefined && lockTimeoutCodes.has(code)))
    return gap("sql_timeout", "lock_wait_timeout");
  if (errno === 1931 || (code !== undefined && rowLimitCodes.has(code)))
    return gap("sql_rows_examined", "rows_examined");
  if (
    errno === 1146 ||
    errno === 1054 ||
    errno === 1109 ||
    errno === 1049 ||
    (code !== undefined && schemaCodes.has(code))
  )
    return gap("sql_schema_mismatch", "schema");
  if (
    errno === 1045 ||
    errno === 1044 ||
    errno === 1698 ||
    errno === 1040 ||
    errno === 1203 ||
    errno === 1927 ||
    errno === 2002 ||
    errno === 2003 ||
    errno === 2013 ||
    (code !== undefined && connectionCodes.has(code))
  )
    return gap("sql_transport_unavailable", "connection");
  return gap("sql_transport_unavailable", "query_failed");
}

/** 复核阶段：原生/集中授权的 401、403 保持终止性；其余视为可恢复。 */
export class SqlVerifyError extends Error {
  public readonly code:
    | "sql_timeout"
    | "sql_cancelled"
    | "sql_transport_unavailable"
    | "sql_incomplete";
  public readonly retryable = true;

  constructor(
    code:
      | "sql_timeout"
      | "sql_cancelled"
      | "sql_transport_unavailable"
      | "sql_incomplete",
    message: string,
  ) {
    super(message);
    this.name = "SqlVerifyError";
    this.code = code;
  }
}

export function rethrowOrVerifyError(error: unknown): never {
  if (
    error instanceof BztError &&
    (error.code === "AUTH_FAILED" || error.code === "PERMISSION_DENIED")
  )
    throw error;
  throw new SqlVerifyError(
    "sql_transport_unavailable",
    "读取后无法复核授权或原生会话状态，不能交付该段数据。",
  );
}
