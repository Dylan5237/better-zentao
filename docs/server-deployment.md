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

CR-015A 启用时，升级前备份整个 `dataDir`。个人通知与改期账本统一保存在 `notifications.db`，由单个集中服务进程持有。首次启用时会创建账本，重启时恢复已有记录。把企微应用密钥配置到服务环境，JSON 保存应用编号和授权登记。上线前检查 SSO 反代、工作台来源及应用可见人员范围。用 `dry-run` 试跑任务风险提醒时须关闭改期。启用改期须开启企微通知并使用 `send` 模式，实际调期仍须有 #29 验证与写后回读依据。

升级时按 [配置说明](08-配置说明.md#7-server-10-企微应用配置) 登记显式主管范围和离线产品授权。主管在线时用本人会话复核禅道权限。改期开关和企微模式独立，保持 `dry-run` 或关闭通知时，已确认改期的通知明细可由授权管理员在启用正式发送后补救。

CR-015B 共用 `notifications.db`，并在同一 `dataDir` 下使用 `bug-lifecycle.db` 保存按实例和产品划分的基线与跟踪状态。备份与恢复要同时包含这两个文件。`notify.bugLifecycleNotify` 默认关闭，现场先按 [配置说明](08-配置说明.md) 为受控产品配置 `dry-run`。确认扫描会话拥有产品读取权限，反馈人本人能读 Bug，企微成员映射审批完成且应用可见，再单独验收 `send`。Bug 受理和发布沿用静默时段，重启后保留待复核项，未确认回执保留 `unknown` 待人工核对。启用 Bug 通知时可保持 `readOnly: true`。

按 O-14，个人试运行建议登记有完整产品读取权限的 `scannerAccounts`，并通过这些账号的有效工作台会话建立基线。只有名单外账号在线时后台记录缺口。项目负责人可在工作台「通知预览」用本人禅道权限检查任务提醒、Bug 反馈统计与人工线索。正式团队方案需单独审批独立只读采集身份与最小状态披露授权。后者只覆盖「已受理」「已发布」，不得从采集身份继承 Bug 正文或患者资料访问权。[O-14 决策登记](12-决策与待确认.md#5-未决问题与风险登记)

回滚前保存当前账本供核对，避免丢失已派发、结果未知或已确认的改期。回滚应用版本不回滚禅道业务截止日期。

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
