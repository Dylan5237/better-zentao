import mariadb from "mariadb";
import type { Pool, PoolConnection } from "mariadb";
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

async function acquire(pool: Pool, timeoutMs: number, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
  waiting.throwIfAborted();
  return new Promise<PoolConnection>((resolve, reject) => {
    const abort = () => reject(waiting.reason);
    waiting.addEventListener("abort", abort, { once: true });
    void pool.getConnection().then(
      (connection) => {
        waiting.removeEventListener("abort", abort);
        if (waiting.aborted) {
          void connection.release().catch(() => connection.destroy());
          return;
        }
        resolve(connection);
      },
      (error: unknown) => {
        waiting.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/**
 * 真实 MariaDB 传输。每个实例部署一条可复用连接：
 * 只读、预算、版本/结构守卫由 provider 在同一连接上执行。
 * 连接配置来自服务端部署配置，不读取进程环境变量。
 */
export function createMariaDbSqlTransport(
  config: MariaDbTransportConfig,
): SqlTransport & { close(): Promise<void> } {
  const parsed = transportConfigSchema.safeParse(config);
  if (!parsed.success) throw invalid("数据库连接配置不合法。");
  const settings = parsed.data;
  const connectionLimitMs = settings.connectTimeoutMs ?? 2000;
  const pool = mariadb.createPool({
    host: settings.host,
    port: settings.port ?? 3306,
    user: settings.user,
    password: settings.password,
    database: settings.database,
    connectTimeout: connectionLimitMs,
    acquireTimeout: connectionLimitMs * 2,
    connectionLimit: 1,
    minimumIdle: 0,
    resetAfterUse: true,
    multipleStatements: false,
    dateStrings: true,
  });
  return {
    close: () => pool.end(),
    async connect(
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<SqlSession> {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        throw invalid("数据库连接超时不合法。");
      const connection = await acquire(
        pool,
        Math.min(timeoutMs, connectionLimitMs),
        signal,
      );
      if (signal?.aborted) {
        await connection.release();
        signal.throwIfAborted();
      }
      let closed = false;
      const abort = () => {
        closed = true;
        connection.destroy();
      };
      signal?.addEventListener("abort", abort, { once: true });
      return {
        async query(
          statement: string,
          params: readonly SqlValue[],
          queryTimeoutMs: number,
        ): Promise<readonly SqlRow[]> {
          if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs <= 0)
            throw invalid("数据库语句超时不合法。");
          signal?.throwIfAborted();
          if (closed) throw invalid("数据库连接已归还。");
          // SET 语句不能使用驱动注入的 max_statement_time 前缀；
          // SET/SHOW 已由服务端会话级配置约束，业务查询才计时。
          const timed = /^(?:SELECT|SHOW)\b/iu.test(statement.trimStart());
          if (!timed) {
            await connection.query<unknown>(
              { sql: statement, dateStrings: true },
              [...params],
            );
            signal?.throwIfAborted();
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
          signal?.throwIfAborted();
          return rowArray.parse(result);
        },
        async close(): Promise<void> {
          signal?.removeEventListener("abort", abort);
          if (closed) return;
          closed = true;
          await connection.release();
        },
      };
    },
  };
}
