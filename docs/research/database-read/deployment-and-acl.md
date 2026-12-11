# 禅道部署、数据模型与原生权限

2026-12-11 · WP-DB-A / WP-DB-B · 现场只读探查与脱敏源码对照

## 部署与数据库

| 核验项 | 观察 |
| --- | --- |
| 禅道与 PHP | 容器标签及实际程序版本均为 22.6，容器内 CLI PHP 为 8.1.31 |
| 数据库 | MariaDB 10.6.20。43 张目标表，858 个非凭据字段，194 项索引列位置，相关外键元数据为 0 |
| 会话授权 | `SHOW GRANTS` 返回全局 `USAGE` 和目标库 `SELECT`。无授予权限、无活跃角色。全局 `read_only` 为关闭，连接使用会话级只读事务 |
| 连接 | 应用和数据库端点在同一 Linux 宿主可达。数据库连接经本轮固定 SSH 主机公钥后的加密通道。数据库协议本身未协商 TLS。SSH 首次取得的主机公钥由本轮固定，未通过独立台账核验 |
| 拓扑证据 | 宿主机观察到 Docker 端口转发。应用容器内存在 MariaDB 进程，查询连接的引擎主机名与应用容器一致。也用原生应用会话和数据库中的账号、计划、需求及任务证据交叉核验 |
| 复制与容量 | 当前凭据和小样本没有建立复制拓扑或主库并发容量基准。正式评估由 DBA 提供只读复制关系及负载数据 |

权限核对只检查授权元数据。所有数据库业务语句为参数化读取。代表性运行使用一条连接、1,250 ms 语句预算、固定范围和有限次数。正式查询需要权限核验和独立的读取行限额。 [MariaDB SHOW GRANTS](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/show/show-grants)

InnoDB 表行数为估算。计划约 649，计划关联约 1,581，需求约 5,187，任务约 6,274，多人任务成员约 125，Bug 约 8,006，动作约 85,962，字段历史约 126,192。用户和部门表只核对结构、键及估算规模。已有记录中，项目产品关系存在 13 个关联多产品的项目或执行根对象。

## 关系与关键索引

| 对象 | 表与关系 | 读取要点 |
| --- | --- | --- |
| 产品、模块、分支 | `zt_product.id`，`zt_module.root/type/parent/path`，`zt_branch.product` | 产品 `acl` 和逻辑删除。模块树需按产品和用途解析 |
| 项目集、项目、执行 | `zt_project` 同表，通过 `type` 区分。执行 `project` 指向所属项目，`parent/path` 保存树关系 | `zt_projectproduct(project,product,branch)` 表示关联。项目、执行与产品彼此多对多，任务无产品字段时需要可信的归属解析 |
| 计划 | `zt_productplan(product,parent,branch)` 与 `zt_planstory(plan,story,order)` | `plan_story(plan,story)` 唯一键。计划详情走独立的关系表。需求行的 `plan` 字符串是另一条数据入口，既有现场对照已见集合差异 |
| 需求 | `zt_story.type` 区分研发需求、用户需求等，`parent/isParent/root/path` 表示层级 | `zt_projectstory(project,story)` 保存项目和执行上的需求关联及版本。对象关联还用 `zt_relation(AType,AID,BType,BID,relation)` 以及原生详情的展开逻辑。正文版本在 `zt_storyspec`，评审以 `zt_storyreview(story,version,reviewer)` 对准当前版本 |
| 任务 | `zt_task.execution/project/story/parent/isParent/mode` | `assignedTo`、`execution`、`story`、`parent` 各有索引。多人任务用 `zt_taskteam(task,account,status,order,transfer)`。通用项目团队 `zt_team(root,type,account)` 表达成员关系 |
| 测试 | `zt_testtask` 关联 product、project、execution、build。 `zt_testrun(task,case)` 联接测试单与用例，`zt_testresult` 保存执行结果 | 任务的测试阶段由 better-zentao 的业务规则识别。原生测试单及用例执行保留独立语义 |
| Bug、构建、发布 | `zt_bug(product,project,execution,story,task,testtask)`，`zt_build`，`zt_release` | 有 `product_status_deleted`。解决构建需要和发布关联、删除与发布状态一起校验。发布测试用例与实例发布能力继续分开验证 |
| 人员、权限 | `zt_user`、`zt_dept(parent,path)`、`zt_group`、`zt_usergroup`、`zt_grouppriv`、`zt_acl`、`zt_stakeholder`、`zt_projectadmin`、`zt_userview` | 用户状态、功能、对象和组织层级各自参与。 `zt_acl` 有 `idx_object(objectType,objectID,account)`，用户可见范围缓存有 `account` 索引 |
| 动作与历史 | `zt_action(objectType,objectID,date,vision)` 与 `zt_history.action` | 动作有 `objectID` 和 `vision_date` 索引。限定对象类型、编号和时间。动作评论、字段旧值、字段新值需各自的白名单与业务授权 |

## 实际源码路径

SSH 检查覆盖 72 个相关文件，并同公开 22.6 标签 `zentaopms_22.6_20260917`、提交 `d5bfff8c91cea48018275381e0a127ed6fa5c79f` 比对。19 份文件字节一致。部署包在多处去掉了参数或返回类型声明，逐方法对照显示下列主要查询和对象视图方法体一致。限定模块的扩展目录抽查未发现额外 PHP 文件。版本规则仍需绑定部署摘要，后续升级重新对照。 [公开 22.6 源码](https://github.com/easysoft/zentaopms/tree/d5bfff8c91cea48018275381e0a127ed6fa5c79f)

| 语义 | 实际路径 | 数据与计算 |
| --- | --- | --- |
| 本人任务 | `my::work -> my::task -> taskModel::getUserTasks -> taskTao::fetchUserTasksByType` | 任务、执行、项目未删除。匹配 vision 和当前可见执行；匹配直接指派或本人未完成的多人步骤。在该原生路径，项目与执行的未暂停条件使用 OR，排除 closed/cancel。上层 better-zentao 还有自己的阶段、可开始、到期和叶子筛选 |
| 本人需求、贡献与评审 | `my::story/requirement/contribute -> storyModel::getUserStories -> storyTao::mergePlanTitleAndChildren` | 赋值、创建、评审分别取对应条件，按 vision、需求类型及逻辑删除过滤。评审连接当前版本与未处理结果。PHP 继续计算优先级标记、计划与子需求展开 |
| 原生测试单 | `my::testtask -> testtaskModel::getByUser` | 本人 owner 或 members；排除单位自动测试及已删除产品，work 分支排除 done。PHP 转换展示状态、名称和成员。 `my::testcase` 是另一条测试读路径 |
| 计划详情 | `productplan::view -> commonAction -> productModel::checkAccess -> storyModel::getPlanStories` | 先判产品。DAO 连接 `zt_planstory` 与未删除需求并按序分页，PHP 计算父级列表、模块、Bug、分支和页面汇总。M2 还要运行月度归属和业务阶段汇总 |
| 功能权限 | `commonModel::checkPriv/hasPriv/getUserPriv` 与 `userModel` 的授权路径 | 检查会话身份、用户组、模块/方法、项目/执行上下文和例外；`grouppriv` 中相同方法名还需匹配具体模块与作用域 |
| 对象视图 | `userModel::computeUserView/grantUserView`，`checkProgramPriv/checkProjectPriv/checkProductPriv` | 公开策略、创建者、负责人、评审者、项目团队、干系人、白名单、委派管理员和父层继承共同生效。分别计算项目集、产品、项目、执行。运行时还有公开对象补入和动态分组规则 |
| 逐对象访问 | `productModel::checkPriv/checkAccess`，`projectModel::checkPriv/checkAccess`，`executionModel::checkPriv/checkAccess`，对应 v1/v2 详情入口 | 列表可见集合只是候选，详情入口可能采用更具体的判断。须识别业务拒绝、找不到和 fallback 到其他对象，核对返回编号、类型与归属 |

## 给 SQL 的授权契约

1. 集中层解析已验证的实例和账号，核对单次选定职责、功能和数据边界，形成带授权版本的范围。个人查看本人身份和调用的目标身份分别核对。通知采集者范围与接收人范围分别核对。
2. 原生层核验该账号的功能与适用的产品、项目、执行、对象权限。优先采用经过验证的原生批量证据。只有列表证据的对象，在需要详情级授权时继续按对象核验。
3. SQL 同时限制对象 ID、产品、项目/执行、分支和删除状态。关系跳转后再核对关联对象可见性。单次读取无权、无证明、超时或范围歧义时，停止交付该部分数据并记录缺口。
4. 返回前检查集中授权版本和原生会话状态。撤权驱逐缓存并阻断迟到结果发布。缓存按实例、账号、职责、范围、授权版本和查询版本隔离。

直接对比显示，同一非管理员会话的执行列表第一页返回 100 条，`zt_userview.sprints` 当时为空。该页可能截断，仍可证明两种来源的集合不同。未登录访问测试产品返回 401，新建零分组测试用户访问产品与个人待办均返回 403。将数据库用户权限、产品 ACL 字段、运行时身份和集中职责分别作为证据。本轮仅批准隔离 POC。
