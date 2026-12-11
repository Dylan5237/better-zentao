import type { Clock } from "../../../core/clock.ts";

/**
 * CR-017 路线 B：受授权约束的数据库直读。
 *
 * 该模块只在 `src/api/internal/` 内使用。调用方必须提供：
 * - 集中授权绑定（实例、账号、职责、产品范围、授权版本、撤权检查）；
 * - 原生正对象或完整原生范围证明；
 * - 明确的读取截止时间。
 * SQL 只做有界候选投影，不承担业务汇总。
 */

/** SQL 绑定值。语句本身全部使用固定模板与 `?` 占位符。 */
export type SqlValue = string | number;

/** 驱动返回的行，先按 unknown 接收，再经 zod 白名单投影。 */
export type SqlRow = Readonly<Record<string, unknown>>;

export interface SqlSession {
  query(
    statement: string,
    params: readonly SqlValue[],
    timeoutMs: number,
  ): Promise<readonly SqlRow[]>;
  close(): Promise<void>;
}

export interface SqlTransport {
  connect(timeoutMs: number, signal?: AbortSignal): Promise<SqlSession>;
}

/**
 * 默认读取预算（CR-017 研究结论）：
 * 单连接、1,250 ms 语句预算、2,000 行扫描、首页最多 100 行。
 * `LIMIT 101 ROWS EXAMINED 2000`：第 101 行用于识别“还有下一页”，
 * 该行不会作为候选交付。
 */
export const sqlReadBudget = Object.freeze({
  maxStatementTimeMs: 1250,
  maxRowsExamined: 2000,
  maxReturnedRows: 100,
  maxProducts: 32,
  maxExecutions: 256,
  maxScopeTtlMs: 5000,
  proofTtlMs: 60000,
  connectTimeoutMs: 2000,
  expectedServerVersionPrefix: "10.6.",
});

export type SqlAuthorizationScope =
  | { readonly kind: "native" }
  | { readonly kind: "self"; readonly account: string }
  | {
      readonly kind: "products";
      readonly productIds: readonly number[];
      readonly selfOnly: boolean;
    };

/**
 * 与 `EffectiveAuthorization` 结构兼容，但不依赖 services 层。
 * 身份只来自请求会话，不能由调用参数覆盖。
 */
export interface SqlAuthorizationBinding {
  readonly instanceId: string;
  readonly account: string;
  readonly role: string;
  readonly operation: string;
  readonly scope: SqlAuthorizationScope;
  readonly version: string;
  readonly assertCurrent: () => void;
}

interface SqlProofBase {
  readonly instanceId: string;
  readonly account: string;
  readonly authorizationVersion: string;
  readonly observedAt: number;
}

/** 原生对象正证明。列表来源必须已经完整分页，`complete` 只能为 true。 */
export interface SqlObjectProof extends SqlProofBase {
  readonly kind: "object";
  readonly objectType: "product" | "productplan";
  readonly objectId: number;
  readonly productId: number;
  readonly source: "native_detail" | "native_list_complete";
  readonly complete: true;
}

/** 原生完整可见产品范围。 */
export interface SqlVisibleProductsProof extends SqlProofBase {
  readonly kind: "range";
  readonly rangeType: "visible_products";
  readonly ids: readonly number[];
  readonly complete: true;
}

/** 原生完整可见执行范围；执行与项目归属成对保存。 */
export interface SqlVisibleExecutionsProof extends SqlProofBase {
  readonly kind: "range";
  readonly rangeType: "visible_executions";
  readonly executions: readonly {
    readonly id: number;
    readonly projectId: number;
  }[];
  readonly complete: true;
}

/**
 * 已经原生详情确认过的需求编号集合及其产品归属。
 * 用于把计划关联读取限定在证明过的对象集合内，避免读取和投影越界。
 */
export interface SqlConfirmedStoriesProof extends SqlProofBase {
  readonly kind: "range";
  readonly rangeType: "confirmed_story_ids";
  readonly stories: readonly {
    readonly id: number;
    readonly productId: number;
  }[];
  readonly complete: true;
}

export type SqlNativeProof =
  | SqlObjectProof
  | SqlVisibleProductsProof
  | SqlVisibleExecutionsProof
  | SqlConfirmedStoriesProof;

export interface SqlReadScope {
  readonly binding: SqlAuthorizationBinding;
  readonly products: readonly number[];
  readonly branches?: readonly number[];
  readonly proofs: readonly SqlNativeProof[];
  readonly deadline: number;
  readonly clock: Clock;
  readonly signal?: AbortSignal;
  /** 交付必需的受信任复核：读取完成后再次核对原生会话与对象权限。 */
  readonly revalidate: (signal?: AbortSignal) => Promise<void>;
}

export interface SqlPlanStoryCandidate {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly parentIds: readonly number[];
  readonly isParent: boolean;
  readonly product: number;
  readonly branch: number;
}

export interface SqlStoryCandidate {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly parentIds: readonly number[];
  readonly isParent: boolean;
  readonly product: number;
  readonly branch: number;
}

export interface SqlTaskCandidate {
  readonly id: number;
  readonly status: string;
  readonly type: string;
  readonly story: number;
  readonly parentIds: readonly number[];
  readonly isParent: boolean;
  readonly mode: string;
  readonly deadline: string | null;
  readonly execution: number;
  readonly project: number;
}

/** 只记录计数与版本，不记录语句、参数或行内容。 */
export interface SqlReadMetrics {
  readonly rowsRead: number;
  readonly returned: number;
  readonly durationMs: number;
  readonly serverVersion: string;
}

export type SqlCoverage =
  | {
      readonly segment: "plan_stories";
      readonly productId: number;
      readonly planId: number;
      readonly storyIds?: readonly number[];
      readonly metrics: SqlReadMetrics;
    }
  | {
      readonly segment: "assigned_stories";
      readonly account: string;
      readonly assignment: "assignedTo";
      readonly storyType: "story";
      readonly vision: "rnd";
      readonly products: readonly number[];
      readonly metrics: SqlReadMetrics;
    }
  | {
      readonly segment: "assigned_tasks";
      readonly account: string;
      readonly assignment: "assignedTo";
      readonly teamStepsIncluded: false;
      readonly storylessIncluded: false;
      readonly products: readonly number[];
      readonly executions: readonly number[];
      readonly metrics: SqlReadMetrics;
    };

export type SqlGapCode =
  | "sql_unavailable"
  | "sql_busy"
  | "sql_timeout"
  | "sql_cancelled"
  | "sql_rows_examined"
  | "sql_page_limit"
  | "sql_schema_mismatch"
  | "sql_transport_unavailable"
  | "sql_incomplete";

export type SqlGapReason =
  | "missing_proof"
  | "stale_proof"
  | "scope_empty"
  | "scope_too_large"
  | "deadline_exceeded"
  | "cancelled"
  | "statement_timeout"
  | "lock_wait_timeout"
  | "rows_examined"
  | "row_budget"
  | "page_limit"
  | "server_version"
  | "schema"
  | "connection"
  | "query_failed"
  | "concurrent_read"
  | "reconciliation_failed"
  | "row_scope_mismatch"
  | "duplicate_row"
  | "unexpected_warning";

export interface SqlReadGap {
  readonly code: SqlGapCode;
  readonly reason: SqlGapReason;
  readonly retryable: true;
  readonly metrics?: Partial<SqlReadMetrics>;
}

/**
 * `ok: true` 的 items 在 `verify()` 成功前不能交付。
 * `ok: false` 绝不携带候选；调用方按现有缺口语义回退受保护 API。
 */
export type SqlReadOutcome<T> =
  | {
      readonly ok: true;
      readonly items: readonly T[];
      readonly coverage: SqlCoverage;
      readonly verify: () => Promise<void>;
    }
  | { readonly ok: false; readonly gap: SqlReadGap };
