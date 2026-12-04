# CR-015B Bug 反馈与发布验收生命周期

| 步骤 | 约定 |
| --- | --- |
| ① 意图 | 反馈人在禅道 Bug 的 `feedbackBy` 留下反馈身份后，想知道反馈是否被受理、修复是否真正随版本发布；研发与测试主管需要一条可核对的个人通知链路，不依赖群消息。 |
| ② 口径 | **受理** = 首次完整基线之后，显式配置的产品 Bug 列表中首次出现的未删除 Bug。**发布** = 四道门同时成立：Bug 未删除且 `resolution=fixed`；`resolvedBuild` 为正整数（`null`、空串、`trunk` 均不算）；存在同产品、未删除、`buildIds` 含该构建的发布；发布 `status=normal`（`wait`、`fail`、`terminate`、缺失都不算）。计划日期不能推断为已发布。 |
| ③ 数据 | `GET /api.php/v1/products/{id}/bugs` 的 `status` 是浏览类型白名单，一律用 `status=all` 发现生命周期；产品不存在时禅道会静默换成首个可见产品，必须核对每行 `product`。列表里的 `resolvedBuild` 已被改写成构建名称，发布关联一律以 `GET /api.php/v1/bugs/{id}` 为准。`GET /api.php/v1/products/{id}/releases` 按构建展开，同一发布 `id` 会重复出现，必须按 `id` 去重并合并 `builds`；`GET /api.php/v1/releases/{id}` 用于发送前复核。22.6 没有 `GET /api.php/v1/products/{id}/builds`，不为构建单独建能力。 |
| ④ 规则 | 沿用 N17 的及时与少打扰原则。通过反馈人本人有效会话核对 Bug 读取权限，并用已审批的一对一企微映射发送，发送前由通道复核 `user/get` 可见性。`feedbackBy` 按精确账号或目录唯一实名匹配。未解析的反馈人、缺失或待审批映射保留待确认事件。消息内容限于 Bug 编号、版本名称和验收提示。群机器人仅用于原有团队通知。 |
| ⑤ 能力 | 复用 `NotificationHub`、`WecomIdentityResolver`、`assertSafeNotificationData` 与 `notify.bugLifecycleNotify`。内部事件为 `bug_accepted`、`bug_released`。集中工作台通过 `GET /api/notifications/preview` 读取本人权限下的汇总、核对线索和模板，MCP 工具保持 19 个。`release.read` 为 `unverified`，`bug.create` 为 `disabled`。 |
| ⑥ 验收 | 首次完整基线零历史通知，新增受理跨重启去重。Bug 离开未关闭列表后仍经详情及发布对象复核。产品级不完整读暂停该产品的发现，单条详情失败隔离该 Bug，其余待发按对象复核。标题及患者资料不进入模板、账本或审计。 |

## 历史回填

- **原生入口（推荐）**：继续使用禅道 Bug 表单自带的 `feedbackBy` 自由文本字段，由提交人按约定填写反馈人。该字段已在 22.6 实测可回读，不需要改禅道核心、插件或数据库结构；解析与通知均在 better-zentao 内完成。
- **标题线索**：`extractHistoricalFeedbackHint` 优先解析 `【反馈人：姓名】`、`[反馈:姓名]` 和 `反馈人: 姓名`。提供活动目录时，普通 `【姓名】` 或 `[姓名]` 须精确命中唯一有效实名和账号。工作台只展示目录可核对的候选，须人工核对并在禅道填写 `feedbackBy`。标题线索永不直接触发通知。
- **安全补发**：首次完整基线中的历史受理与已发布事件保持已消费。基线之后的新 Bug 可在反馈人补录或企微映射通过审批后补发一次。已达到正式发布验收条件时优先发发布通知并消费未发出的受理事件。发布正文为「Bug #编号 已在版本『版本名』正式发布，请协助验收；如仍有问题请按原渠道反馈。」

## 个人试运行与团队提案

按 O-14，管理员在个人试运行中可配置 `scannerAccounts`，将共享基线的采集限于指定在线账号，防止低权限会话先登录时误建基线。派发仍以反馈人本人会话的 Bug 读取权限为准。对无需员工常开工作台的正式团队方案，需审批独立只读采集身份，并为缺少完整 Bug 读取权限的业务反馈者另行确认最小状态披露授权。最小披露限于「已受理」「已发布」，正文和患者资料均排除。采集授权不能代替接收人授权。[O-14 决策登记](../12-决策与待确认.md#5-未决问题与风险登记)

[业务规则](../specs/wecom-notification-and-collaboration.md) · [技术契约](../specs/wecom-application-channel.md)

服务端的启用条件、会话复核和默认关闭配置见 [配置说明 §7](../08-配置说明.md#7-server-10-企微应用配置)。发布日期与既有就绪视图的口径见 [风险登记 O-12](../12-决策与待确认.md#5-未决问题与风险登记)。
