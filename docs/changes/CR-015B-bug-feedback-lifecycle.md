# CR-015B Bug 反馈与发布验收生命周期

| 步骤 | 约定 |
| --- | --- |
| ① 意图 | 反馈人在禅道 Bug 的 `feedbackBy` 留下反馈身份后，想知道反馈是否被受理、修复是否真正随版本发布；研发与测试主管需要一条可核对的个人通知链路，不依赖群消息。 |
| ② 口径 | **受理** = 首次完整基线之后，显式配置的产品 Bug 列表中首次出现的未删除 Bug。**发布** = 四道门同时成立：Bug 未删除且 `resolution=fixed`；`resolvedBuild` 为正整数（`null`、空串、`trunk` 均不算）；存在同产品、未删除、`buildIds` 含该构建的发布；发布 `status=normal`（`wait`、`fail`、`terminate`、缺失都不算）。计划日期不能推断为已发布。 |
| ③ 数据 | `GET /api.php/v1/products/{id}/bugs` 的 `status` 是浏览类型白名单，一律用 `status=all` 发现生命周期；产品不存在时禅道会静默换成首个可见产品，必须核对每行 `product`。列表里的 `resolvedBuild` 已被改写成构建名称，发布关联一律以 `GET /api.php/v1/bugs/{id}` 为准。`GET /api.php/v1/products/{id}/releases` 按构建展开，同一发布 `id` 会重复出现，必须按 `id` 去重并合并 `builds`；`GET /api.php/v1/releases/{id}` 用于发送前复核。22.6 没有 `GET /api.php/v1/products/{id}/builds`，不为构建单独建能力。 |
| ④ 规则 | 沿用 N17 的及时与少打扰原则。只通过已审批的一对一企微映射发送，发送前由通道复核 `user/get` 可见性；没有映射、不可见、身份冲突一律在通知账本记录不可投递，**不回落群消息、不扩大可见范围**。`feedbackBy` 只接受结构化文本：精确账号，或全目录严格唯一的中文姓名；不做模糊或子串匹配。模板只含 Bug 编号与发布名称，不含标题、步骤、正文、患者信息、处理人或研发流程。 |
| ⑤ 能力 | 服务端内部接口，复用冻结的 `NotificationHub`、`WecomIdentityResolver`、`assertSafeNotificationData` 与 `ServerConfig.bugLifecycleNotify`。新增内部事件 `bug_accepted`、`bug_released`；不新增 MCP 工具。`release.read` 保持 `unverified`，`bug.create` 保持 `disabled`。 |
| ⑥ 验收 | 首次完整基线零历史通知；受理通知跨重启去重；Bug 离开未关闭列表后仍经详情与发布对象复核；四道门逐项拦住未修复、未发布、发布缺构建、已终止；不可见反馈人不落群消息；列表/详情/发布读取不完整时置 `completeness: partial` 并暂停基线推进与发送；含患者姓名的标题不会进入模板、账本或审计。 |

## 历史回填

- **原生入口（推荐）**：继续使用禅道 Bug 表单自带的 `feedbackBy` 自由文本字段，由提交人按约定填写反馈人。该字段已在 22.6 实测可回读，不需要改禅道核心、插件或数据库结构；解析与通知均在 better-zentao 内完成。
- **历史标题提示**：`extractHistoricalFeedbackHint` 只解析 `【反馈人：张三】`、`[反馈:张三]`、`反馈人: 张三` 等历史标题约定，输出 `needs_manual_confirm` 候选文本。它是离线提示，**永不触发通知**；需要人工核对后，把确认身份写入对应 Bug 的 `feedbackBy`（或按人工结论补录），再交给后续扫描。

[业务规则](../specs/wecom-notification-and-collaboration.md) · [技术契约](../specs/wecom-application-channel.md)

服务端的启用条件、会话复核和默认关闭配置见 [配置说明 §7](../08-配置说明.md#7-server-10-企微应用配置)。发布日期与既有就绪视图的口径见 [风险登记 O-12](../12-决策与待确认.md#5-未决问题与风险登记)。
