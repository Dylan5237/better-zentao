/**
 * 固定 SQL 模板。所有业务值都通过 `?` 绑定；只有占位符数量随有界集合变化。
 * 禁止在此模块以外拼装 SQL。
 */

export const sqlGuardStatements = Object.freeze({
  readOnly: "SET SESSION TRANSACTION READ ONLY",
  lockWait: "SET SESSION lock_wait_timeout = 2",
  version: "SELECT VERSION() AS version, @@version_comment AS versionComment",
  columns: [
    "SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName",
    "FROM information_schema.COLUMNS",
    "WHERE TABLE_SCHEMA = DATABASE()",
    "AND TABLE_NAME IN ('zt_product','zt_productplan','zt_planstory','zt_story','zt_task','zt_project')",
  ].join(" "),
  indexes: [
    "SELECT TABLE_NAME AS tableName, INDEX_NAME AS indexName,",
    "COLUMN_NAME AS columnName, SEQ_IN_INDEX AS seqInIndex",
    "FROM information_schema.STATISTICS",
    "WHERE TABLE_SCHEMA = DATABASE()",
    "AND TABLE_NAME IN ('zt_planstory','zt_story','zt_task')",
    "ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX",
  ].join(" "),
  warnings: "SHOW WARNINGS",
  rowsRead: "SHOW SESSION STATUS LIKE 'Rows_read'",
});

/** 22.6 部署必须同时具备这些表与列，否则关闭 SQL 路径。 */
export const requiredColumns: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    zt_product: ["id", "deleted"],
    zt_productplan: ["id", "product", "deleted"],
    zt_planstory: ["plan", "story", "order"],
    zt_story: [
      "id",
      "product",
      "status",
      "type",
      "parent",
      "isParent",
      "branch",
      "deleted",
      "assignedTo",
      "vision",
    ],
    zt_task: [
      "id",
      "execution",
      "story",
      "status",
      "type",
      "parent",
      "isParent",
      "mode",
      "deadline",
      "deleted",
      "vision",
      "assignedTo",
    ],
    zt_project: ["id", "project", "deleted", "vision", "status"],
  });

export interface SqlIndexRequirement {
  readonly table: string;
  readonly columns: readonly string[];
}

export const requiredIndexes = Object.freeze({
  planStories: [
    { table: "zt_planstory", columns: ["plan", "story"] },
  ] satisfies readonly SqlIndexRequirement[],
  assignedStories: [
    { table: "zt_story", columns: ["product"] },
  ] satisfies readonly SqlIndexRequirement[],
  assignedTasks: [
    { table: "zt_task", columns: ["execution"] },
    { table: "zt_story", columns: ["product"] },
  ] satisfies readonly SqlIndexRequirement[],
});

function placeholders(count: number): string {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error("SQL 占位符数量不合法。");
  }
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * PM 计划关联：以实际部署的 `zt_planstory` 为准，不复用 `zt_story.plan`。
 * `s.product = p.product` 防止关系表跨产品脏数据。
 */
const planStoriesTemplate = [
  "SELECT SQL_NO_CACHE",
  "s.id AS id, s.status AS status, s.type AS type, s.parent AS parent,",
  "s.isParent AS isParent, s.product AS product, s.branch AS branch",
  "FROM zt_productplan AS p",
  "JOIN zt_planstory AS link ON link.plan = p.id",
  "JOIN zt_story AS s ON s.id = link.story",
  "WHERE p.id = ? AND p.product = ? AND s.product = p.product",
  "AND p.deleted = '0' AND s.deleted = '0' __STORY_FILTER__",
  "ORDER BY link.`order` DESC, s.id DESC",
  "LIMIT 101 ROWS EXAMINED 2000",
].join(" ");

export const planStoriesSql = planStoriesTemplate.replace(
  "__STORY_FILTER__",
  "",
);

/**
 * 可选把计划关联限定在已经原生详情确认的需求编号集合内。
 * 未提供集合时读取整个计划关系段，两种形态都由计划产品证明约束。
 */
export function buildPlanStoriesSql(storyCount?: number): string {
  if (storyCount === undefined) return planStoriesSql;
  return planStoriesTemplate.replace(
    "__STORY_FILTER__",
    `AND s.id IN (${placeholders(storyCount)})`,
  );
}

const assignedStoriesTemplate = [
  "SELECT SQL_NO_CACHE",
  "s.id AS id, s.status AS status, s.type AS type, s.parent AS parent,",
  "s.isParent AS isParent, s.product AS product, s.branch AS branch,",
  "s.assignedTo AS assignedTo",
  "FROM zt_story AS s",
  "JOIN zt_product AS p ON p.id = s.product AND p.deleted = '0'",
  "WHERE s.product IN (__PRODUCTS__) AND s.assignedTo = ?",
  "AND s.deleted = '0' AND s.type = 'story'",
  "AND FIND_IN_SET('rnd', s.vision) > 0",
  "ORDER BY s.id DESC",
  "LIMIT 101 ROWS EXAMINED 2000",
].join(" ");

/**
 * 本人直派任务候选。只覆盖 `assignedTo` 且能通过未删除 story 绑定产品的任务：
 * - 不含仅通过 `zt_taskteam` 参与的多人步骤；
 * - 不含没有 story 的任务；
 * - 不使用 `zt_userview`。
 */
const assignedTasksTemplate = [
  "SELECT SQL_NO_CACHE",
  "t.id AS id, t.status AS status, t.type AS type, t.story AS story,",
  "t.parent AS parent, t.isParent AS isParent, t.mode AS mode,",
  "t.deadline AS deadline, t.execution AS execution, e.project AS project,",
  "s.product AS product, t.assignedTo AS assignedTo",
  "FROM zt_task AS t",
  "JOIN zt_project AS e ON e.id = t.execution AND e.deleted = '0'",
  "JOIN zt_project AS p ON p.id = e.project AND p.deleted = '0'",
  "JOIN zt_story AS s ON s.id = t.story AND s.deleted = '0'",
  "WHERE t.execution IN (__EXECUTIONS__) AND s.product IN (__PRODUCTS__)",
  "AND t.assignedTo = ? AND t.deleted = '0'",
  "AND t.vision = 'rnd' AND e.vision = 'rnd'",
  "AND (e.status <> 'suspended' OR p.status <> 'suspended')",
  "AND t.status NOT IN ('closed', 'cancel')",
  "ORDER BY t.id DESC",
  "LIMIT 101 ROWS EXAMINED 2000",
].join(" ");

export function buildAssignedStoriesSql(productCount: number): string {
  return assignedStoriesTemplate.replace(
    "__PRODUCTS__",
    placeholders(productCount),
  );
}

export function buildAssignedTasksSql(
  executionCount: number,
  productCount: number,
): string {
  return assignedTasksTemplate
    .replace("__EXECUTIONS__", placeholders(executionCount))
    .replace("__PRODUCTS__", placeholders(productCount));
}
