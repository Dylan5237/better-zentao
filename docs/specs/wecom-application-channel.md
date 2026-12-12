# 企微应用通道与通知契约

## 配置和通道

使用现有「禅道应用」。`notify.enabled` 默认 `false`，任务截止日调整默认关闭，通用服务 `readOnly` 默认 `true`。任务和 Bug 的场景配置可分别设为 `off`、`dry-run` 或 `send`。Phase 1 提供库接口，实际调度和服务端入口由场景阶段接入。

`corpId`、`agentId` 优先读取 `notify.wecomApp`，缺失时分别读取 `BZT_WECOM_CORP_ID`、`BZT_WECOM_AGENT_ID`。应用密钥只从 `BZT_WECOM_APP_SECRET` 读取，变量未设置时才读取 `WECOM_APP_SECRET`。配置加载会拒绝凭据字段和两种应用密钥的值。通道和通知账本应传入同一环境，供凭据扫描使用。

`text` 和 `markdown` 可用纯文字，支持已有 HTTP 工作台配置。`textcard` 需明确配置并已现场验证 `verifiedWorkbenchUrl`，发送链接须同源且位于该路径下。带凭据、查询、片段、编码路径、OA 域 `erp.zoesoft.com.cn` 及其子域均拒绝。HTTP 仅允许显式开启 `allowInsecureWorkbenchHttp` 后的环回、私有 IPv4 或内部域名（`.internal`、`.lan`、`.local`）。不满足条件的卡片返回 `invalid_workbench_url`，便于调用者显式切换为纯文字。

已验证的基准地址不带查询参数。任务卡片由服务端在其下生成 `?view=notifications-preview` 或 `?view=task-deadline&taskId=<正整数>`。后者限已开通且本人当前可改期的任务，进入后再核对本人和当前状态。不能把链接当作授权凭证。

## 发送与回执

1. `gettoken` 的令牌只存在内存，按 `max(0, min(expires_in, 7200) - 60)` 秒计有效期。并发预检共享令牌请求。
2. `agent/get` 核对 `agentid` 与 `close === 0`。`user/get` 比对 `userid` 时忽略大小写，并核对 `status === 1` 和应用可见性。同一实例的企微成员映射也按此口径去重，禅道账号仍精确匹配。明确不可见或无效分别返回 `not_visible` 或 `invalid_user`。瞬时预检故障可以重试。
3. `message/send` 只提交单成员 `touser`，保留配置中的原始成员 ID。HTTP 200、`errcode === 0`、非空 `msgid` 且没有无效或未许可接收者时记录 `accepted`。应用鉴权失效使缓存失效，预检可刷新后复核一次；发送返回明确鉴权拒绝时由账本安排重试。企微明确的忙碌、限流和鉴权失效可退避重试；无效成员、未许可成员等明确拒绝终止。
4. 发送端遇 5xx、断连、超时、中止、重定向、无法解析或缺 `msgid` 时记录 `unknown`，保留人工核对证据。回执只暴露状态和原因码。

## 持久化与接入契约

单个运行中的服务实例拥有 `dataDir/notifications.db`。账本使用 SQLite 严格表，部署目录应只授予服务账号读写。`notification_outbox` 按模式和业务键去重并原子领取。静默期写入真实恢复时间。重试初始退避一分钟，按尝试次数翻倍，封顶一小时。进程启动把遗留 `sending` 统一转为 `unknown`。`notification_baselines` 保存各场景白名单快照。`task_deadline_changes` 保存按请求 ID 去重的改期记录，可按实例和操作者查询。

CR-015A 与 CR-015B 共用 [NotificationHub](../../src/services/notification-hub.ts)、[WecomIdentityResolver](../../src/core/wecom-identity.ts) 和 [ServerConfig](../../src/core/server-config.ts)。

- `enqueueAndDeliver(request, options?)` 接受场景、实例、精确禅道账号、对象类型和 ID、事件版本、消息、去重键及模式，静默策略和尝试上限可选。返回当前状态、原因码、账本 ID、尝试次数，待发时还返回下次尝试时间。
- `flushPending({ signal, limit, revalidate, scenarios })` 领取到期记录，调用方用 `scenarios` 限定所属业务来源。回调按记录重新检查 ACL 和事件有效性。缺少回调时待发记录保持 `pending`。回调抛错时延迟再复核。每条记录按持久化时的模式执行，切换场景运行模式前，调用方应停止旧调度并取消已失效的待发项。
- `cancelPendingForRecipient`、`cancelPendingForObject` 取消对应待发项。`getBaseline` 通过调用方的 zod schema 回读，`saveBaseline` 接收已投影的 JSON 快照。`recordDeadlineChange`、`findDeadlineChangeByRequestId`、`updateDeadlineChange`、`listDeadlineChangesForOperator` 管理独立改期回执。
- `summary()` 返回各状态数量。关闭时中止执行中任务，回收账本连接。审计只记录 `event`、`scenario`、`instanceId`、`objectType`、`objectId`、`state`、`reasonCode`。

任务读取可通过 `signal`、`isAuthorized`、`roundDeadline` 限制轮次，用 `maxPages` 限制单执行分页。绝对截止时间以注入时钟的 UTC 毫秒计。页数耗尽或分页元数据、总数、记录 ID 不一致时，调用者按不完整处理。并发读取共享的会话复核继续处理 ADR-24 的确定性鉴权结论。
