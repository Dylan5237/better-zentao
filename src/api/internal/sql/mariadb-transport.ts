import mariadb from "mariadb";
import { z } from "zod";
import { BztError } from "../../../core/errors.ts";
import type { SqlRow, SqlSession, SqlTransport, SqlValue } from "./types.ts";

const transportConfigSchema = z.strictObject({
  host: z.string().min(1),
  port: z.int().min(1).max(65535).optional(),
  user: z.string().min(1),
  password: z.string(),
  database: z.string().min(1),
  connectTimeoutMs: z.int().positive().max(30000).optional(),
});

export type MariaDbTransportConfig = z.input<typeof transportConfigSchema>;

const rowArray = z.array(z.record(z.string(), z.unknown()));

function invalid(message: string): BztError {
  return new BztError("INVALID_INPUT", message);
}

/**
 * 真实 MariaDB 传输。只做连接、参数化查询与关闭：
 * 只读、预算、版本/结构守卫由 provider 在同一连接上执行。
 * 连接配置来自服务端部署配置，不读取进程环境变量。
 */
export function createMariaDbSqlTransport(
  config: MariaDbTransportConfig,
): SqlTransport {
  const parsed = transportConfigSchema.safeParse(config);
  if (!parsed.success) throw invalid("数据库连接配置不合法。");
  const settings = parsed.data;
  return {
    async connect(timeoutMs: number): Promise<SqlSession> {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        throw invalid("数据库连接超时不合法。");
      const connection = await mariadb.createConnection({
        host: settings.host,
        port: settings.port ?? 3306,
        user: settings.user,
        password: settings.password,
        database: settings.database,
        connectTimeout: Math.min(timeoutMs, settings.connectTimeoutMs ?? 2000),
        multipleStatements: false,
        dateStrings: true,
      });
      return {
        async query(
          statement: string,
          params: readonly SqlValue[],
          queryTimeoutMs: number,
        ): Promise<readonly SqlRow[]> {
          if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs <= 0)
            throw invalid("数据库语句超时不合法。");
          // SET 语句不能使用驱动注入的 max_statement_time 前缀；
          // SET/SHOW 已由服务端会话级配置约束，业务查询才计时。
          const timed = /^(?:SELECT|SHOW)\b/iu.test(statement.trimStart());
          if (!timed) {
            await connection.query<unknown>(
              { sql: statement, dateStrings: true },
              [...params],
            );
            return [];
          }
          const result = await connection.query<unknown>(
            {
              sql: statement,
              timeout: queryTimeoutMs,
              dateStrings: true,
            },
            [...params],
          );
          return rowArray.parse(result);
        },
        async close(): Promise<void> {
          await connection.end();
        },
      };
    },
  };
}
