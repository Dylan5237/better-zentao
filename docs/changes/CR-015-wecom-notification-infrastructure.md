# CR-015 企微应用通知基础设施

| 步骤 | 约定                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------- |
| 意图 | 给禅道任务和 Bug 的业务接收人发个人通知，并让后续阶段共用一套身份、发送和回执契约。                      |
| 口径 | 以禅道实例、精确账号、对象 ID 和事件版本识别一次通知。应用接收回执、发送结果未知和业务动作确认分别记录。 |
| 数据 | 使用已投影禅道字段、管理员审批的企微身份配置及企微应用最小回执。                                         |
| 规则 | 沿用 N17 的及时与少打扰原则。发送前核对映射与业务权限，静默期持久化延期，发送结果未知时保留回执供核对。  |
| 能力 | `NotificationHub` 是服务端内部接口。现阶段交付通道、账本和配置，CR-015A、CR-015B 分别接入任务与 Bug。    |
| 验收 | 离线验证拒绝广播、精确身份、权限复核、跨重启去重、静默跨日、模拟零出站、令牌刷新和不确定回执。           |

[业务规则](../specs/wecom-notification-and-collaboration.md) · [技术契约](../specs/wecom-application-channel.md)

## M0 首批真实试用增量（Issue #17）

- **企业微信只读目录同步**：管理员端通过 `agent/get` + `department/list` + `user/list`（缺失详表权限时显式降级 `user/simplelist` 与未展开标签缺口 `partial`）按 DTO 白名单投影应用可见成员，供“人员与授权”匹配预览与人工确认，同步过程不直接落盘自动审批且过滤非法/空白姓名候选。
- **工作台直达深链校验**：`verifiedWorkbenchUrl` 基址保持严格禁止查询参数与片段；出站通知卡片 URL 额外仅放行受控深链 `?view=task-deadline`（可选正整数 `taskId`）与 `?view=notifications-preview`，在 `URL.parse()` 前拒绝 `%`、片段 `#`、开放重定向及公网域名 `erp.zoesoft.com.cn`。
- **O-11 实时读与 TD-02 运维一致**：集中工作台默认开启实时目录与跟踪读取（不读写业务 `cache_kv`）；`server.json` 强制使用绝对 `dataDir` 且 `--restore-data` 下显式 `"dataDir": null` 直接拒绝，`backup.sh`/`rollback.sh`/`bootstrap.sh`/`probe.sh` 统一以受控 `${APP_ROOT}/data` 绝对子目录为基准并生成与核验 `data.manifest.json` 逐库校验清单；`rollback.sh` 停服前核验 `SHA256SUMS` 必需清单并通过 `tarfile` 预检拦截链接、重名与越界成员后再解包及逐库 `quick_check`，严格确认服务停止（不可验证时直接失败退出）；若具备现行 `data.manifest.json` 的旧版快照早于 `notifications.db` 创建则通过 `file:` URI 全库拷贝保留现库所有表后再对账，并在事务内补齐缺失表（仅放行表名匹配的 `CREATE TABLE`/`CREATE INDEX` DDL）与旧版 `task_deadline_changes` 缺失列，再对 `notification_outbox`、`task_deadline_changes`、`task_deadline_change_scopes`（保留初次派发归属）及 `task_deadline_change_notifications` 四表完成防重对账（禁止 `failed`/`cancelled`/`skipped` 覆盖 `accepted`/`unknown`/`remediated`/`confirmed`，未决发送与备注转入 `unknown` / `rollback_pending_review`；无 `data.manifest.json` 的早期无清单归档仍 fail-closed 拒绝），且数据目录校验失败时保持拒绝不回落默认数据目录。
