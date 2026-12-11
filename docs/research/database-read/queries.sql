-- MariaDB 10.6。隔离 POC 的只读模板。
-- ? 由调用方绑定。对象 ID 列表先经过原生授权，再展开成有限个绑定位置。
-- 运行前对实际参数 EXPLAIN。每条语句后立即读取 SHOW WARNINGS。
-- 正常结果还需核对逻辑删除、跨对象权限、分页和行预算。

SET SESSION TRANSACTION READ ONLY;
SET SESSION max_statement_time = 1.25;
SET SESSION lock_wait_timeout = 2;

-- PM 计划关联。参数依次为已核验的计划和产品编号。
-- 实测使用 plan_story 和两个 PRIMARY 访问。
SELECT SQL_NO_CACHE s.id, s.status, s.type, s.parent, s.isParent, s.product
FROM zt_productplan AS p
JOIN zt_planstory AS link ON link.plan = p.id
JOIN zt_story AS s ON s.id = link.story
WHERE p.id = ? AND p.product = ? AND p.deleted = '0' AND s.deleted = '0'
ORDER BY link.order DESC, s.id DESC
LIMIT 101 ROWS EXAMINED 2000;

-- PM 对照。参数依次为产品和计划。仅用于观察冗余列的差异和开销。
SELECT SQL_NO_CACHE s.id, s.status, s.type, s.parent, s.isParent, s.product
FROM zt_story AS s
WHERE s.product = ? AND s.deleted = '0' AND FIND_IN_SET(?, s.plan) > 0
ORDER BY s.id DESC
LIMIT 101 ROWS EXAMINED 2000;

-- 执行范围内本人任务候选。参数依次为已授权执行、已授权产品和两次本人账号。
-- 正式调用须先解决执行与产品歧义。此模板覆盖有明确关联需求的任务。
-- 当前原生 my/work 采用两个未暂停状态的 OR 条件。
SELECT SQL_NO_CACHE t.id, t.status, t.type, t.story, t.parent, t.isParent, t.mode, t.deadline
FROM zt_task AS t
JOIN zt_project AS e ON e.id = t.execution AND e.deleted = '0'
JOIN zt_project AS p ON p.id = e.project AND p.deleted = '0'
JOIN zt_story AS s ON s.id = t.story AND s.deleted = '0'
WHERE t.execution = ? AND s.product = ? AND t.deleted = '0'
  AND t.vision = 'rnd' AND e.vision = 'rnd'
  AND (e.status <> 'suspended' OR p.status <> 'suspended')
  AND t.status NOT IN ('closed', 'cancel')
  AND (t.assignedTo = ? OR (
      t.mode = 'multi' AND EXISTS (
          SELECT 1 FROM zt_taskteam AS m
          WHERE m.task = t.id AND m.account = ? AND m.status <> 'done'
      )
  ))
ORDER BY t.id DESC
LIMIT 101 ROWS EXAMINED 2000;

-- 本人指派需求。参数为已授权产品、需求类型和本人账号。
SELECT SQL_NO_CACHE s.id, s.status, s.type, s.parent, s.isParent, s.product
FROM zt_story AS s
JOIN zt_product AS p ON p.id = s.product AND p.deleted = '0'
WHERE s.product = ? AND s.type = ? AND s.assignedTo = ? AND s.deleted = '0'
  AND FIND_IN_SET('rnd', s.vision) > 0
ORDER BY s.id DESC
LIMIT 101 ROWS EXAMINED 2000;

-- 本人评审。参数为已授权产品、需求类型和本人账号。
SELECT SQL_NO_CACHE DISTINCT s.id, s.status, s.type, s.parent, s.isParent
FROM zt_story AS s
JOIN zt_storyreview AS r ON r.story = s.id AND r.version = s.version
JOIN zt_product AS p ON p.id = s.product AND p.deleted = '0'
WHERE s.product = ? AND s.type = ? AND s.deleted = '0'
  AND s.status = 'reviewing' AND r.reviewer = ? AND r.result = ''
  AND FIND_IN_SET('rnd', s.vision) > 0
ORDER BY s.id DESC
LIMIT 101 ROWS EXAMINED 2000;

-- 原生测试单。参数为已授权产品和两次本人账号。
SELECT SQL_NO_CACHE tt.id, tt.status, tt.type, tt.execution, tt.build
FROM zt_testtask AS tt
JOIN zt_product AS p ON p.id = tt.product AND p.deleted = '0'
WHERE tt.product = ? AND tt.deleted = '0' AND tt.auto <> 'unit' AND tt.status <> 'done'
  AND (tt.owner = ? OR FIND_IN_SET(?, tt.members) > 0)
ORDER BY tt.id DESC
LIMIT 51 ROWS EXAMINED 2000;

-- 反馈者首页的原生候选。参数为已授权产品、时间下界和两次已确认反馈者账号。
-- 本地来源关系、别名、文本标签及评论由现有业务逻辑处理。
SELECT SQL_NO_CACHE s.id, s.type, s.status, s.stage, s.openedDate
FROM zt_story AS s FORCE INDEX (product)
WHERE s.product = ? AND s.deleted = '0' AND s.type IN ('story','requirement')
  AND s.openedDate >= ?
  AND (s.openedBy = ? OR FIND_IN_SET(?, s.feedbackBy) > 0)
ORDER BY s.openedDate DESC, s.id DESC
LIMIT 51 ROWS EXAMINED 2000;

-- 任务时效。参数为已授权执行及日期区间 [from, to)。
-- 跨产品执行需要额外限定已确认的任务/需求集合。
SELECT SQL_NO_CACHE t.id, t.story, t.parent, t.isParent, t.status,
       t.estStarted, t.deadline, t.realStarted, t.finishedDate
FROM zt_task AS t
WHERE t.execution = ? AND t.deleted = '0' AND t.isParent = '0'
  AND t.deadline >= ? AND t.deadline < ?
ORDER BY t.deadline, t.id
LIMIT 51 ROWS EXAMINED 2000;

-- Bug 生命周期候选。参数为已授权产品和向后翻页的编号下界。
-- 链接对象和构建与正式发布仍需后续核验。提交候选前复核 Bug 实际产品。
SELECT SQL_NO_CACHE b.id, b.status, b.severity, b.story, b.task, b.execution,
       b.openedDate, b.resolvedDate, b.resolvedBuild, b.closedDate, b.activatedCount
FROM zt_bug AS b
WHERE b.product = ? AND b.id < ? AND b.deleted = '0'
  AND b.status IN ('active','resolved','closed')
ORDER BY b.id DESC
LIMIT 51 ROWS EXAMINED 2000;

-- 单对象动作证据。参数为已授权对象类型、编号和时间窗口。
SELECT SQL_NO_CACHE a.id, a.objectType, a.objectID, a.action, a.date
FROM zt_action AS a
WHERE a.objectType = ? AND a.objectID = ? AND a.date >= ? AND a.date < ?
ORDER BY a.id DESC
LIMIT 51 ROWS EXAMINED 2000;
