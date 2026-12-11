/**
 * CR-017 路线 B 的内部组合入口。仅供 `src/api` 公共门面使用；
 * services/adapters 不能直接导入本目录。
 */
export {
  createMariaDbSqlTransport,
  type MariaDbTransportConfig,
} from "./mariadb-transport.ts";
export { createSqlBatchReader, type SqlBatchReader } from "./reader.ts";
export { createSqlReadScope } from "./scope.ts";
export { SqlVerifyError } from "./errors.ts";
export { sqlReadBudget } from "./types.ts";
export type {
  SqlAuthorizationBinding,
  SqlAuthorizationScope,
  SqlCoverage,
  SqlGapCode,
  SqlGapReason,
  SqlNativeProof,
  SqlObjectProof,
  SqlPlanStoryCandidate,
  SqlReadGap,
  SqlReadMetrics,
  SqlReadOutcome,
  SqlReadScope,
  SqlRow,
  SqlSession,
  SqlStoryCandidate,
  SqlTaskCandidate,
  SqlTransport,
  SqlValue,
  SqlVisibleExecutionsProof,
  SqlVisibleProductsProof,
} from "./types.ts";
