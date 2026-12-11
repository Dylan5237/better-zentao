import { z } from "zod";
import type { Clock } from "../../../core/clock.ts";
import { zCount } from "../../../core/dto/common.ts";
import { failRead } from "./failure.ts";
import {
  requiredColumns,
  sqlGuardStatements,
  type SqlIndexRequirement,
} from "./queries.ts";
import { statementTimeoutMs } from "./time.ts";
import {
  sqlReadBudget,
  type SqlRow,
  type SqlSession,
  type SqlValue,
} from "./types.ts";

const versionRow = z.object({
  version: z.string().min(1),
  versionComment: z.string(),
});

const columnRow = z.object({
  tableName: z.string().min(1),
  columnName: z.string().min(1),
});

const indexRow = z.object({
  tableName: z.string().min(1),
  indexName: z.string().min(1),
  columnName: z.string().min(1),
  seqInIndex: zCount,
});

const warningRow = z.object({
  Code: zCount,
});

const rowsReadRow = z.object({
  Value: zCount,
});

async function guardedQuery(
  session: SqlSession,
  clock: Clock,
  deadline: number,
  statement: string,
  params: readonly SqlValue[] = [],
): Promise<readonly SqlRow[]> {
  const timeoutMs = statementTimeoutMs(clock, deadline);
  if (timeoutMs === undefined) failRead("sql_timeout", "deadline_exceeded");
  const rows = await session.query(statement, params, timeoutMs);
  if (clock() >= deadline) failRead("sql_timeout", "deadline_exceeded");
  return rows;
}

export function parseRowsRead(rows: readonly SqlRow[]): number {
  const parsed = rowsReadRow.safeParse(rows[0]);
  if (!parsed.success) failRead("sql_incomplete", "schema");
  return parsed.data.Value;
}

export function parseWarningCodes(rows: readonly SqlRow[]): number[] {
  return rows.map((row) => {
    const parsed = warningRow.safeParse(row);
    if (!parsed.success) failRead("sql_incomplete", "schema");
    return parsed.data.Code;
  });
}

/**
 * 建连后的只读、版本与结构守卫。任何一项不满足都关闭 SQL 路径，
 * 由调用方回退受保护 API；不做“部分可用”猜测。
 */
export async function guardSqlSession(options: {
  readonly session: SqlSession;
  readonly clock: Clock;
  readonly deadline: number;
  readonly indexRequirements: readonly SqlIndexRequirement[];
}): Promise<{ readonly serverVersion: string }> {
  const { session, clock, deadline } = options;

  await guardedQuery(session, clock, deadline, sqlGuardStatements.readOnly);
  await guardedQuery(session, clock, deadline, sqlGuardStatements.lockWait);

  const versionRows = await guardedQuery(
    session,
    clock,
    deadline,
    sqlGuardStatements.version,
  );
  const version = versionRow.safeParse(versionRows[0]);
  if (!version.success) failRead("sql_schema_mismatch", "schema");
  const serverVersion = version.data.version;
  if (
    !serverVersion
      .toLowerCase()
      .startsWith(sqlReadBudget.expectedServerVersionPrefix) ||
    !serverVersion.toLowerCase().includes("mariadb")
  )
    failRead("sql_unavailable", "server_version");

  const columnRows = await guardedQuery(
    session,
    clock,
    deadline,
    sqlGuardStatements.columns,
  );
  const columns = new Set<string>();
  for (const row of columnRows) {
    const parsed = columnRow.safeParse(row);
    if (!parsed.success) failRead("sql_schema_mismatch", "schema");
    columns.add(
      `${parsed.data.tableName.toLowerCase()}.${parsed.data.columnName.toLowerCase()}`,
    );
  }
  for (const [table, required] of Object.entries(requiredColumns)) {
    for (const column of required) {
      if (!columns.has(`${table.toLowerCase()}.${column.toLowerCase()}`))
        failRead("sql_schema_mismatch", "schema");
    }
  }

  const indexRows = await guardedQuery(
    session,
    clock,
    deadline,
    sqlGuardStatements.indexes,
  );
  const indexes = new Map<
    string,
    Map<string, { column: string; seq: number }[]>
  >();
  for (const row of indexRows) {
    const parsed = indexRow.safeParse(row);
    if (!parsed.success) failRead("sql_schema_mismatch", "schema");
    const table = parsed.data.tableName.toLowerCase();
    const name = parsed.data.indexName.toLowerCase();
    let byName = indexes.get(table);
    if (!byName) {
      byName = new Map();
      indexes.set(table, byName);
    }
    const entries = byName.get(name) ?? [];
    entries.push({
      column: parsed.data.columnName.toLowerCase(),
      seq: parsed.data.seqInIndex,
    });
    byName.set(name, entries);
  }
  for (const requirement of options.indexRequirements) {
    const byName = indexes.get(requirement.table.toLowerCase());
    const columnsMatch =
      byName !== undefined &&
      [...byName.values()].some((entries) => {
        const ordered = [...entries]
          .sort((left, right) => left.seq - right.seq)
          .map((entry) => entry.column);
        return requirement.columns.every(
          (column, index) => ordered[index] === column.toLowerCase(),
        );
      });
    if (!columnsMatch) failRead("sql_schema_mismatch", "schema");
  }

  return { serverVersion };
}
