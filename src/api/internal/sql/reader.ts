import { z } from "zod";
import { untilAbort } from "../../../core/abort.ts";
import { BztError } from "../../../core/errors.ts";
import { mapSqlError, rethrowOrVerifyError, SqlVerifyError } from "./errors.ts";
import { ReadFailure, failRead, gap } from "./failure.ts";
import { guardSqlSession, parseRowsRead, parseWarningCodes } from "./guard.ts";
import {
  buildAssignedStoriesSql,
  buildAssignedTasksSql,
  buildPlanStoriesSql,
  requiredIndexes,
  sqlGuardStatements,
  type SqlIndexRequirement,
} from "./queries.ts";
import {
  assignedStoryRowSchema,
  planStoryRowSchema,
  taskRowSchema,
  toPlanStoryCandidate,
  toStoryCandidate,
  toTaskCandidate,
} from "./rows.ts";
import { isProofFresh, provenExecutionRange } from "./scope.ts";
import { statementTimeoutMs } from "./time.ts";
import {
  sqlReadBudget,
  type SqlCoverage,
  type SqlPlanStoryCandidate,
  type SqlReadMetrics,
  type SqlReadOutcome,
  type SqlReadScope,
  type SqlRow,
  type SqlSession,
  type SqlStoryCandidate,
  type SqlTaskCandidate,
  type SqlTransport,
  type SqlValue,
} from "./types.ts";

export interface SqlBatchReader {
  planStories(
    scope: SqlReadScope,
    input: {
      readonly productId: number;
      readonly planId: number;
      /** 可选：限定在已经原生详情确认的需求编号集合内。 */
      readonly storyIds?: readonly number[];
    },
  ): Promise<SqlReadOutcome<SqlPlanStoryCandidate>>;
  assignedStories(
    scope: SqlReadScope,
    input: { readonly account: string },
  ): Promise<SqlReadOutcome<SqlStoryCandidate>>;
  assignedTasks(
    scope: SqlReadScope,
    input: { readonly account: string },
  ): Promise<SqlReadOutcome<SqlTaskCandidate>>;
}

interface PreparedRead<T> {
  readonly statement: string;
  readonly params: readonly SqlValue[];
  readonly indexRequirements: readonly SqlIndexRequirement[];
  readonly parse: (rows: readonly SqlRow[]) => readonly T[];
  readonly coverage: (metrics: SqlReadMetrics) => SqlCoverage;
}

function denied(): BztError {
  return new BztError(
    "PERMISSION_DENIED",
    "SQL 读取的账号、产品或对象不属于当前授权范围。",
  );
}

function invalid(message: string): BztError {
  return new BztError("INVALID_INPUT", message);
}

function requirePositive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw invalid(`${label}必须为正整数。`);
  return value;
}

function bindAccount(scope: SqlReadScope, account: string): string {
  if (
    scope.binding.operation !== "get_my_work" ||
    scope.binding.scope.kind !== "self"
  )
    throw denied();
  if (typeof account !== "string" || account.trim() === "")
    throw invalid("SQL 读取账号不能为空。");
  if (account !== scope.binding.account) throw denied();
  return account;
}

function unavailable<T>(
  reason: "missing_proof" | "stale_proof" | "scope_empty" | "scope_too_large",
): SqlReadOutcome<T> {
  return { ok: false, gap: gap("sql_unavailable", reason) };
}

function proofAvailability(
  scope: SqlReadScope,
  matches: (proof: SqlReadScope["proofs"][number]) => boolean,
): "ok" | "missing" | "stale" {
  const candidates = scope.proofs.filter(matches);
  if (candidates.length === 0) return "missing";
  const now = scope.clock();
  return candidates.some((proof) => isProofFresh(proof, now)) ? "ok" : "stale";
}

function planProofAvailability(
  scope: SqlReadScope,
  productId: number,
  planId: number,
): "ok" | "missing" | "stale" {
  return proofAvailability(
    scope,
    (proof) =>
      proof.kind === "object" &&
      proof.objectType === "productplan" &&
      proof.objectId === planId &&
      proof.productId === productId,
  );
}

function productsAvailability(scope: SqlReadScope): "ok" | "missing" | "stale" {
  if (scope.products.length === 0) return "missing";
  const availability = scope.products.map((product) =>
    proofAvailability(scope, (proof) => {
      if (proof.kind === "object")
        return proof.objectType === "product" && proof.objectId === product;
      return (
        proof.rangeType === "visible_products" && proof.ids.includes(product)
      );
    }),
  );
  if (availability.includes("missing")) return "missing";
  if (availability.includes("stale")) return "stale";
  return "ok";
}

function confirmedStoriesAvailability(
  scope: SqlReadScope,
  productId: number,
  storyIds: readonly number[],
): "ok" | "missing" | "stale" | "conflict" {
  const candidates = scope.proofs.filter(
    (proof) =>
      proof.kind === "range" && proof.rangeType === "confirmed_story_ids",
  );
  if (candidates.length === 0) return "missing";
  const now = scope.clock();
  const fresh = candidates.filter((proof) => isProofFresh(proof, now));
  if (fresh.length === 0) return "stale";
  const products = new Map<number, number>();
  for (const proof of fresh) {
    if (proof.kind !== "range" || proof.rangeType !== "confirmed_story_ids")
      continue;
    for (const entry of proof.stories) {
      const existing = products.get(entry.id);
      if (existing !== undefined && existing !== entry.productId)
        return "conflict";
      products.set(entry.id, entry.productId);
    }
  }
  return storyIds.every((id) => products.get(id) === productId)
    ? "ok"
    : "missing";
}

function executionsAvailability(
  scope: SqlReadScope,
): "ok" | "missing" | "stale" | "conflict" {
  const availability = proofAvailability(
    scope,
    (proof) =>
      proof.kind === "range" && proof.rangeType === "visible_executions",
  );
  if (availability !== "ok") return availability;
  return provenExecutionRange(scope, scope.clock()) === undefined
    ? "conflict"
    : "ok";
}

function dedupeById<T extends { readonly id: number }>(
  items: readonly T[],
): readonly T[] {
  const byId = new Map<number, T>();
  for (const item of items) {
    const previous = byId.get(item.id);
    if (previous !== undefined) {
      if (JSON.stringify(previous) !== JSON.stringify(item))
        failRead("sql_incomplete", "duplicate_row");
      continue;
    }
    byId.set(item.id, item);
  }
  return Object.freeze([...byId.values()]);
}

function checkBranch(scope: SqlReadScope, branch: number): void {
  if (scope.branches !== undefined && !scope.branches.includes(branch))
    failRead("sql_incomplete", "row_scope_mismatch");
}

const storyIdsSchema = z
  .array(z.int().positive())
  .min(1)
  .max(sqlReadBudget.maxReturnedRows);

function normalizeStoryIds(
  value: readonly number[] | undefined,
): readonly number[] | undefined {
  if (value === undefined) return undefined;
  const parsed = storyIdsSchema.safeParse(value);
  if (!parsed.success) throw invalid("SQL 需求编号集合不合法。");
  return [...new Set(parsed.data)].sort((left, right) => left - right);
}

function parsePlanRows(
  scope: SqlReadScope,
  productId: number,
  storyIds: ReadonlySet<number> | undefined,
  rows: readonly SqlRow[],
): readonly SqlPlanStoryCandidate[] {
  const parsed = z.array(planStoryRowSchema).safeParse(rows);
  if (!parsed.success) failRead("sql_schema_mismatch", "schema");
  const items = parsed.data.map(toPlanStoryCandidate);
  for (const item of items) {
    if (
      item.product !== productId ||
      (storyIds !== undefined && !storyIds.has(item.id))
    )
      failRead("sql_incomplete", "row_scope_mismatch");
    checkBranch(scope, item.branch);
  }
  const distinct = dedupeById(items);
  if (storyIds !== undefined && distinct.length !== storyIds.size)
    failRead("sql_incomplete", "reconciliation_failed");
  return distinct;
}

function parseAssignedStoryRows(
  scope: SqlReadScope,
  account: string,
  rows: readonly SqlRow[],
): readonly SqlStoryCandidate[] {
  const parsed = z.array(assignedStoryRowSchema).safeParse(rows);
  if (!parsed.success) failRead("sql_schema_mismatch", "schema");
  const items = parsed.data.map(toStoryCandidate);
  for (const [index, item] of items.entries()) {
    const row = parsed.data[index];
    if (!scope.products.includes(item.product) || row?.assignedTo !== account)
      failRead("sql_incomplete", "row_scope_mismatch");
    checkBranch(scope, item.branch);
  }
  return dedupeById(items);
}

function parseTaskRows(
  scope: SqlReadScope,
  account: string,
  executions: ReadonlyMap<number, number>,
  rows: readonly SqlRow[],
): readonly SqlTaskCandidate[] {
  const parsed = z.array(taskRowSchema).safeParse(rows);
  if (!parsed.success) failRead("sql_schema_mismatch", "schema");
  const items = parsed.data.map(toTaskCandidate);
  for (const [index, candidate] of items.entries()) {
    const row = parsed.data[index];
    if (
      row === undefined ||
      row.assignedTo !== account ||
      executions.get(candidate.execution) !== candidate.project ||
      !scope.products.includes(row.product) ||
      candidate.status === "closed" ||
      candidate.status === "cancel"
    )
      failRead("sql_incomplete", "row_scope_mismatch");
  }
  return dedupeById(items);
}

async function queryWithBudget(
  session: SqlSession,
  scope: SqlReadScope,
  statement: string,
  params: readonly SqlValue[] = [],
): Promise<readonly SqlRow[]> {
  const timeoutMs = statementTimeoutMs(scope.clock, scope.deadline);
  if (timeoutMs === undefined) {
    failRead("sql_timeout", "deadline_exceeded");
  }
  const rows = await session.query(statement, params, timeoutMs);
  if (scope.clock() >= scope.deadline) {
    failRead("sql_timeout", "deadline_exceeded");
  }
  return rows;
}

function gapOutcome<T>(
  code: "sql_rows_examined" | "sql_page_limit" | "sql_incomplete",
  reason:
    | "rows_examined"
    | "page_limit"
    | "unexpected_warning"
    | "reconciliation_failed",
): SqlReadOutcome<T> {
  return { ok: false, gap: gap(code, reason) };
}

export function createSqlBatchReader(options: {
  readonly transport: SqlTransport;
}): SqlBatchReader {
  let inFlight = false;

  async function execute<T>(
    scope: SqlReadScope,
    prepared: PreparedRead<T>,
  ): Promise<SqlReadOutcome<T>> {
    if (inFlight) return { ok: false, gap: gap("sql_busy", "concurrent_read") };
    inFlight = true;
    let session: SqlSession | undefined;
    let deadlineSignal: AbortSignal | undefined;
    try {
      scope.binding.assertCurrent();
      scope.signal?.throwIfAborted();
      const remaining = scope.deadline - scope.clock();
      if (remaining <= 0) failRead("sql_timeout", "deadline_exceeded");
      deadlineSignal = AbortSignal.timeout(Math.ceil(remaining));
      const signal = scope.signal
        ? AbortSignal.any([scope.signal, deadlineSignal])
        : deadlineSignal;

      const connectBudget = Math.max(
        1,
        Math.min(
          sqlReadBudget.connectTimeoutMs,
          scope.deadline - scope.clock(),
        ),
      );
      const leased = await options.transport.connect(connectBudget, signal);
      session = leased;
      const query = (statement: string, params?: readonly SqlValue[]) =>
        untilAbort(queryWithBudget(leased, scope, statement, params), signal);

      const { serverVersion } = await untilAbort(
        guardSqlSession({
          session,
          clock: scope.clock,
          deadline: scope.deadline,
          indexRequirements: prepared.indexRequirements,
        }),
        signal,
      );
      try {
        await untilAbort(scope.revalidate(signal), signal);
      } catch (error) {
        signal.throwIfAborted();
        if (
          error instanceof BztError &&
          (error.code === "AUTH_FAILED" || error.code === "PERMISSION_DENIED")
        )
          throw error;
        failRead("sql_transport_unavailable", "reconciliation_failed");
      }
      scope.binding.assertCurrent();
      signal.throwIfAborted();

      const before = parseRowsRead(await query(sqlGuardStatements.rowsRead));
      const started = scope.clock();
      const rows = await query(prepared.statement, prepared.params);
      const durationMs = Math.max(0, scope.clock() - started);

      const warningCodes = parseWarningCodes(
        await query(sqlGuardStatements.warnings),
      );
      if (warningCodes.length > 0) {
        if (warningCodes.includes(1931))
          return gapOutcome("sql_rows_examined", "rows_examined");
        return gapOutcome("sql_incomplete", "unexpected_warning");
      }

      const after = parseRowsRead(await query(sqlGuardStatements.rowsRead));
      const rowsRead = after - before;
      if (!Number.isSafeInteger(rowsRead) || rowsRead < 0)
        return gapOutcome("sql_incomplete", "reconciliation_failed");
      if (rowsRead > sqlReadBudget.maxRowsExamined)
        return gapOutcome("sql_rows_examined", "rows_examined");
      if (rows.length > sqlReadBudget.maxReturnedRows)
        return gapOutcome("sql_page_limit", "page_limit");

      const items = prepared.parse(rows);
      scope.binding.assertCurrent();
      signal.throwIfAborted();
      if (scope.clock() >= scope.deadline)
        failRead("sql_timeout", "deadline_exceeded");

      const metrics: SqlReadMetrics = {
        rowsRead,
        returned: items.length,
        durationMs,
        serverVersion,
      };
      const checkVerifyDeadline = () => {
        if (scope.signal?.aborted)
          throw new SqlVerifyError("sql_cancelled", "SQL 读取已取消。");
        if (signal.aborted || scope.clock() >= scope.deadline)
          throw new SqlVerifyError(
            "sql_timeout",
            "SQL 读取已超过复核截止时间。",
          );
      };
      const verify = async (): Promise<void> => {
        checkVerifyDeadline();
        scope.binding.assertCurrent();
        try {
          await untilAbort(scope.revalidate(signal), signal);
        } catch (error) {
          checkVerifyDeadline();
          rethrowOrVerifyError(error);
        }
        scope.binding.assertCurrent();
        checkVerifyDeadline();
      };

      return {
        ok: true,
        items,
        coverage: prepared.coverage(metrics),
        verify,
      };
    } catch (error) {
      if (scope.signal?.aborted)
        return { ok: false, gap: gap("sql_cancelled", "cancelled") };
      if (
        deadlineSignal?.aborted ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        return { ok: false, gap: gap("sql_timeout", "deadline_exceeded") };
      if (error instanceof BztError) throw error;
      if (error instanceof ReadFailure) return { ok: false, gap: error.gap };
      return { ok: false, gap: mapSqlError(error) };
    } finally {
      if (session !== undefined) {
        try {
          await session.close();
        } catch {
          // 读取结论已确定；关闭失败不改变候选或缺口。
        }
      }
      inFlight = false;
    }
  }

  return {
    async planStories(scope, input) {
      if (
        scope.binding.operation !== "get_plan_progress" ||
        (scope.binding.role !== "PM" && scope.binding.role !== "PJ") ||
        scope.binding.scope.kind !== "native"
      )
        throw denied();
      const productId = requirePositive(input.productId, "产品编号");
      const planId = requirePositive(input.planId, "计划编号");
      const storyIds = normalizeStoryIds(input.storyIds);
      if (!scope.products.includes(productId)) throw denied();
      const availability = planProofAvailability(scope, productId, planId);
      if (availability !== "ok")
        return unavailable(
          availability === "missing" ? "missing_proof" : "stale_proof",
        );
      if (storyIds !== undefined) {
        const confirmed = confirmedStoriesAvailability(
          scope,
          productId,
          storyIds,
        );
        if (confirmed === "conflict")
          return {
            ok: false,
            gap: gap("sql_incomplete", "reconciliation_failed"),
          };
        if (confirmed !== "ok")
          return unavailable(
            confirmed === "missing" ? "missing_proof" : "stale_proof",
          );
      }
      const idSet = storyIds === undefined ? undefined : new Set(storyIds);
      return execute(scope, {
        statement: buildPlanStoriesSql(storyIds?.length),
        params: [planId, productId, ...(storyIds ?? [])],
        indexRequirements: requiredIndexes.planStories,
        parse: (rows) => parsePlanRows(scope, productId, idSet, rows),
        coverage: (metrics) => ({
          segment: "plan_stories",
          productId,
          planId,
          ...(storyIds === undefined ? {} : { storyIds }),
          metrics,
        }),
      });
    },

    async assignedStories(scope, input) {
      const account = bindAccount(scope, input.account);
      const availability = productsAvailability(scope);
      if (availability !== "ok")
        return unavailable(
          availability === "missing" ? "missing_proof" : "stale_proof",
        );
      return execute(scope, {
        statement: buildAssignedStoriesSql(scope.products.length),
        params: [...scope.products, account],
        indexRequirements: requiredIndexes.assignedStories,
        parse: (rows) => parseAssignedStoryRows(scope, account, rows),
        coverage: (metrics) => ({
          segment: "assigned_stories",
          account,
          assignment: "assignedTo",
          storyType: "story",
          vision: "rnd",
          products: scope.products,
          metrics,
        }),
      });
    },

    async assignedTasks(scope, input) {
      const account = bindAccount(scope, input.account);
      const productAvailability = productsAvailability(scope);
      if (productAvailability !== "ok")
        return unavailable(
          productAvailability === "missing" ? "missing_proof" : "stale_proof",
        );
      const executionAvailability = executionsAvailability(scope);
      if (executionAvailability === "missing")
        return unavailable("missing_proof");
      if (executionAvailability === "stale") return unavailable("stale_proof");
      if (executionAvailability === "conflict")
        return {
          ok: false,
          gap: gap("sql_incomplete", "reconciliation_failed"),
        };
      const range = provenExecutionRange(scope, scope.clock());
      if (range === undefined) return unavailable("missing_proof");
      if (range.ids.length > sqlReadBudget.maxExecutions)
        return unavailable("scope_too_large");
      return execute(scope, {
        statement: buildAssignedTasksSql(
          range.ids.length,
          scope.products.length,
        ),
        params: [...range.ids, ...scope.products, account],
        indexRequirements: requiredIndexes.assignedTasks,
        parse: (rows) => parseTaskRows(scope, account, range.projects, rows),
        coverage: (metrics) => ({
          segment: "assigned_tasks",
          account,
          assignment: "assignedTo",
          teamStepsIncluded: false,
          storylessIncluded: false,
          products: scope.products,
          executions: range.ids,
          metrics,
        }),
      });
    },
  };
}
