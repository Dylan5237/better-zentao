# better-zentao Server 1.0 部署与运维指南

> 对应需求卡：[CR-008](changes/CR-008-server-multi-user.md) ｜ 架构决策：ADR-21、ADR-22、ADR-23（[12-决策与待确认](12-决策与待确认.md)）

## 1. 部署定位与安全边界

- **单进程受控内网部署**：Server 1.0 通过独立命令 `bzt serve --server-config <path>` 启动，复用 Node 24 LTS 与内置 `node:sqlite`（WAL 模式），按 `(instanceHash, canonicalAccountDir)` 物理隔离各账号 `state.db`。
- **禁止公网暴露与多副本共享盘**：仅支持单进程 + 本地持久化磁盘（禁止多副本共用 NFS/SMB）。启动时通过 `<dataDir>/.server.lock` 防止双进程误挂载同一数据目录。
- **HTTPS 与上游网络信任边界**：
  - 生产环境必须经受控内网反向代理终止 HTTPS，并在 `server.json` 中固定 `externalOrigin` 与 `trustedProxies` 白名单。
  - `allowInsecureHttp: true` 仅用于隔离调试或 `fake-zentao` 替身测试，**禁止**在不可信明文链路下使用真实禅道账号密码试跑。
  - 若目标内网禅道本身仅支持 HTTP，部署前须由运维明确服务节点到禅道之间的内网隔离边界与风险。
- **默认只读与最小权限**：
  - 模板配置默认 `readOnly: true`、`notify.enabled: false`。建议先以只读模式完成多用户登录、角色视图与数据隔离验收，再由管理员显式改为 `readOnly: false` 开启两段式受控写入。
  - 集中端永久禁用 `/api/roles` 自助改表、W3 破坏性操作与 `#29` 写能力探查。
  - **授权优先于缓存**：集中端默认禁用未经上游鉴权的历史聚合报表快照复用（`default`/`sync` 实时向上游校验，`cached` 不返回未校验旧业务报表）；产品或需求访问被拒绝时阻断当前读取。读取 401 先复核身份。复核暂不可用时返回可重试的 503，浏览器会话保留。
  - 进程级 `TargetWriteCoordinator` 仅约束经由该 Server 的并发写入，**不是禅道全局锁**；原生禅道或并行 CLI/MCP 的外部修改仍由目标指纹校验（`PLAN_STALE`）、写后回读与 `unknown` 语义兜底。

## 2. 准备配置

1. 复制 [server.example.json](../config/server.example.json) 为运行态 `server.json`（不入库），填写：
   - `externalOrigin`：固定内网 HTTPS 地址（如 `https://bzt.internal.example`）。
   - `trustedProxies`：反向代理的对端 IP 列表。
   - `dataDir`：本地持久化目录（建议权限 `0700`）。
   - `instances`：管理员登记的禅道实例列表及各自 `team.<id>.json` 路径（可使用 `bzt config-ui` 离线编辑后受控发布）。
2. 核对配置文件中**不含任何密码、Token、Cookie 或 Webhook 密钥**（`loadServerConfig` 会按 CFG-10 拒绝疑似凭据与重复 JSON 键）。

## 3. 启动方式

### 3.1 直接进程运行（Node 24.11+）

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
node dist/adapters/cli/bzt.js serve --server-config /etc/bzt/server.json
```

也可通过环境变量 `BZT_SERVER_CONFIG=/etc/bzt/server.json` 传入配置路径。健康检查端点：`GET /healthz` 返回 `{"ok":true,"mode":"server"}`。

### 3.2 内网 Linux 受控部署 Skill（systemd + Nginx，推荐）

若目标内网宿主机已具备 Linux + Nginx + systemd 基础设施，推荐使用仓库内置的脱敏发布 Skill [ops/skills/better-zentao-release/SKILL.md](../ops/skills/better-zentao-release/SKILL.md)：

- **复用 `linux-server-ops` 凭证包装器**：真实主机地址、SSH 主机指纹、运行时 `server.json` / `team.primary.json` 与凭据均保存在 Git 仓库之外的受控本机目录与目标宿主机，绝不入库。
- **隔离运行架构**：独立非特权系统用户 + 隔离 Node 24 运行时 + `systemd` 单进程服务（仅监听 `127.0.0.1`）+ 独立 HTTPS Nginx 反向代理 + 不可变版本目录与原子 `current` 软链切换。
- **完整运维闭环**：覆盖 `bootstrap`（首次初始化）、`probe`（只读巡检）、`verify`（外部 HTTPS 核验）、`logs`（日志诊断）、`build`（`origin/main` 干净构建）、`backup`（SQLite 一致性快照）、`release`（两段式发布与自动回滚）、`rollback`（校验回滚与可选数据恢复）。

### 3.3 Docker Compose（候选交付）

参考 [docker/Dockerfile](../docker/Dockerfile)、[docker/compose.example.yml](../docker/compose.example.yml) 与 [docker/nginx.example.conf](../docker/nginx.example.conf)：

```sh
# 在 docker/ 下准备好只读挂载目录 config-runtime/ 与 certs/ 后启动
docker compose -f docker/compose.example.yml up -d --build
```

### 3.4 审计事件（journald）

服务端在 stderr/journald 输出两类 JSON 行：上游请求日志（`method` / `pathTemplate` / `status` / `durationMs` / `objectId`）与 ADR-24 审计事件（`event`）。每次进入登录处理生成独立的随机 `sessionTraceId`，四类事件借此关联同一次登录和后续会话。

- `login` 记录实例键、账号、结果、门户 HTTP `statusCode`、错误码和耗时。
- `session_end` 记录实例键、账号和结束原因。主动登出记录 `statusCode: 200`，其余原因省略此字段。
- `tool_call` 记录实例键、账号、职责、工具、结果、门户 HTTP `statusCode`、错误码和耗时。业务失败回执可记为 `failed` 并随 HTTP 200 返回。
- `auth_recheck` 记录实例哈希、账号、失败路径模板、对象 ID、是否派发（`probeDispatched`）、复核结论和耗时。`probeStatus` 指禅道 `/user` 的 HTTP 状态码，无状态码时为 `0`。`tokenUsable` 为真表示复核确认本人身份，未确认时由 `outcome` 区分失效、不可用或未派发。

```sh
journalctl -u better-zentao.service --since today | grep '"event"'
```

事件只记录上述白名单字段，不记录密码、Token、Cookie、CSRF 令牌、原始 Session ID、请求或响应正文。`BZT_LOG_LEVEL` 控制输出级别：失败类事件为 `warn`，正常事件为 `info`。

## 4. 备份、升级与回滚

### CR-015 Wave 2 通知候选

1. 用配置示例启动集中服务，先保持 `notify.enabled: false`。在 `notify.adminAccounts` 登记体验管理员，登录后打开「通知配置管理」。
2. 在允许的禅道实例建立专用只读账号，仅授权通知纳管的产品、项目、执行任务、Bug 和必要目录。将对应产品与项目编号填入 `notify.collectorAuth.instances`，选择 `os_credential_file`。
3. Linux 使用 systemd 246 及以上版本的单元覆盖文件。将凭据源文件设为 `root:root`、`0400`，只在运维端写入实际值。服务只读 `CREDENTIALS_DIRECTORY` 中的副本。口令和 Token 均不进入配置 JSON、SQLite、日志及备份。

```ini
[Service]
LoadCredential=collector-auth.json:/etc/better-zentao/collector-auth.json
```

凭据文件结构为 `{"instances":{"primary":{"account":"示例账号","password":"在运维机填写"}}}`。空文件对应的有效 JSON 是 `{"instances":{}}`。空映射或缺失实例键使相应采集器处于 `unconfigured`，`/healthz` 仍返回 200。占位凭据只用于说明结构。

4. 维护授权后先执行「安全模拟试跑」。模拟用独立 SQLite 和 dry-run，一轮结束清理临时账本。即使生产通知开关关闭，也能在采集或管理员本人权限下只读试跑，并看到策略、采集缺口和出箱结果。真实发送须另行确认应用可见范围及数据披露授权。
5. 明确口令拒绝累计两次即 `suspended`。停用计数跨重启保留，防止 systemd 循环锁死禅道账号。429、超时和 5xx 按 5、10、20 秒指数退避，上限 5 分钟。处理凭据后按运维流程重启，再由管理员「轮换并重新连接」解除挂起。撤销会话立即清空内存 Token，真实权限撤销还需管理员在禅道停用或调整账号。

备份同时包含 `notifications.db` 和 `bug-lifecycle.db`，覆盖管理员规则、策略、授权、出箱、上线边界和逐人去重状态。真实发布通知仍暂停，等待 D1 与 O-12 核实。

CR-015A 启用时，升级前备份整个 `dataDir`。个人通知与改期账本统一保存在 `notifications.db`，由单个集中服务进程持有。首次启用时会创建账本，重启时恢复已有记录。把企微应用密钥配置到服务环境，JSON 保存应用编号和授权登记。上线前检查 SSO 反代、工作台来源及应用可见人员范围。用 `dry-run` 试跑任务风险提醒时须关闭改期。启用改期须开启企微通知并使用 `send` 模式，实际调期仍须有 #29 验证与写后回读依据。

升级时按 [配置说明](08-配置说明.md#7-server-10-企微应用配置) 登记显式主管范围和离线产品授权。主管在线时用本人会话复核禅道权限。改期开关和企微模式独立，保持 `dry-run` 或关闭通知时，已确认改期的通知明细可由授权管理员在启用正式发送后补救。

CR-015B 共用 `notifications.db`，并在同一 `dataDir` 下使用 `bug-lifecycle.db` 保存按实例和产品划分的基线与跟踪状态。备份与恢复要同时包含这两个文件。`notify.bugLifecycleNotify` 默认关闭，现场先按 [配置说明](08-配置说明.md) 为受控产品配置 `dry-run`。确认扫描会话拥有产品读取权限，反馈人本人能读 Bug，企微成员映射审批完成且应用可见，再单独验收 `send`。Bug 受理和发布沿用静默时段，重启后保留待复核项，未确认回执保留 `unknown` 待人工核对。启用 Bug 通知时可保持 `readOnly: true`。

个人试运行可登记有完整产品读取权限的 `scannerAccounts`，并通过这些账号的有效工作台会话建立基线。只有名单外账号在线时记录缺口。项目负责人可用「通知预览」按本人禅道权限检查任务和 Bug。独立后台采集需要单独批准只读身份和接收授权。已受理通知仅使用产品、编号、隐私过滤后的标题和状态。独立采集身份不得向接收人传递正文或患者资料访问权。[O-14 决策登记](12-决策与待确认.md#5-未决问题与风险登记)

回滚前保存当前账本供核对，避免丢失已派发、结果未知或已确认的改期。回滚应用版本不回滚禅道业务截止日期。

恢复数据时，合并线上已撤销的主管规则与接收授权。备份早于首次持久化授权时，保留已撤销的授权占位记录，防止恢复旧的静态映射。试点同时启用时取账号和产品交集，沿用更严格的父任务选项和发送上限。只有一方启用时，沿用启用方限制。

Bug 历史静默范围覆盖线上和备份记录的并集。逐反馈人回执按出箱去重键重映射编号，保留已接受和结果未知状态。切换数据目录前对合并后的两个 SQLite 账本执行 `quick_check`。

- **备份**：
  - 配置文件（`server.json` 与 `team.*.json`）纳入受控配置管理。
  - 用户状态库 `<dataDir>/users/<instanceHash>/<accountKey>/state.db` 建议在维护窗口停服后（或执行 SQLite WAL checkpoint 后）打包备份整个 `dataDir`。
  - 会话与禅道 Token 仅存内存，重启自动失效，无需备份。
- **升级**：
  1. 备份当前 `dataDir` 与配置文件；
  2. 停止旧进程，部署新版本产物并启动；
  3. 已有 `state.db` 会在用户重登打开时按 `src/core/store/migrations.ts` 自动幂等向前迁移。
- **回滚**：
  - **版本回滚**：停止新版本，切回旧版本产物；若新版本引入了更高 schema 迁移版本，同步恢复升级前备份的 `dataDir`。
  - **紧急退回本机模式**：直接停止 `bzt serve` 进程，保留 `dataDir` 备份；团队成员可零改动继续使用本机 `bzt web`、CLI 与 `bzt mcp`（共享 `team.json` 完全兼容）。
