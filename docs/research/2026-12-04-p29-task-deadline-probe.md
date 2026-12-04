# #29 任务改期与备注验证记录

2026-12-04，禅道开源版 22.6。使用 PR #20 的 `3c76655d` 在受控产品 #29 验证。项目 #314 与执行 #315 均按产品归属核对，写入对象为探查需求 #5155 和单人任务 #5274。

## 写入与独立回读

| 能力 | 请求与回执 | 回读结论 |
| --- | --- | --- |
| `task.deadline.update` | `PUT /api.php/v1/tasks/5274` 只提交 `{"deadline":"2026-12-10"}`，HTTP 200，回执编号与截止日期一致。 | 通过 `GET /api.php/v1/tasks/5274` 确认截止日期由 `2026-12-08` 更新为 `2026-12-10`。其余 16 个核对字段无意外变化。 |
| `task.comment` | `POST /api.php/v2/action/comment?objectType=task&objectID=5274` 只提交 `{ comment }`，HTTP 200、`status: "success"` 和数值动作 ID。 | 任务详情的 `actions` 回读到 `commented`，备注正文与提交内容一致。 |

改期前后核对的 16 项为 `id`、`name`、`status`、`assignedTo`、`estStarted`、`estimate`、`left`、`consumed`、`mode`、`isParent`、`deleted`、`product`、`project`、`execution`、`module` 和 `story`。任务详情的 `product` 在两次回读中均省略，执行 #315 的任务列表返回 `product: 29`。

## 拦截、幂等和账本

以下五种情形均在派发前被拒绝，任务 PUT 请求为零。

| 验证场景 | 错误码 |
| --- | --- |
| 新截止日期早于预计开始日期 | `INVALID_INPUT` |
| 预期的旧截止日期已失效 | `PLAN_STALE` |
| 操作人不是任务指派人 | `PERMISSION_DENIED` |
| 主管通知处于 `dry-run` 模式 | `RULE_VIOLATION` |
| 主管离线且无该产品的显式授权 | `RULE_VIOLATION` |

使用同一提交编号重放后，任务 PUT 总数仍为 1，通知沿用原出箱记录。SQLite `task_deadline_changes` 保留一条已确认改期及其原因。工作台的默认改期流程仍从账本查询原因。

## 清理与夹具

任务 #5274 及需求 #5155 清理后均回读为 `closed`。本轮写入限制于产品 #29。仓库收录 [脱敏任务详情回读](../../test/fixtures/zentao-22.6/task-detail.5274.json)，并通过夹具脱敏与敏感信息扫描。该回读验证截止日期、缺省产品和备注动作。

本轮将 `task.deadline.update`、`task.comment` 登记为 22.6 已验证。改期仍须通过实例版本、三级需求模式和业务门禁。
