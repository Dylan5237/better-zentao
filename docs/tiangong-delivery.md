# 天宫设计组 1.0 候选 · 体验和维护

请先看[同事使用指引](tiangong-quickstart.md)。本轮沿用[现有业务规则](03-协作规范.md)和[工具契约](07-工具契约.md)，验收范围见[设计组场景](changes/CR-020-tiangong-design.md)。

## 体验一次设计交接

完整解压 `better-zentao-*-isolated-x64.zip` 到 Windows x64 本机目录。双击「打开隔离体验.cmd」，在 http://127.0.0.1:18481/ 使用 ds 或 rm，演示口令均为 demo123。页面须有「隔离体验」标识。只用合成材料，禁止输入真实凭据。18482 是模拟禅道端口。两端都只监听回环。停止时先关闭演示 Agent 会话，再双击「停止隔离体验.cmd」。重开时使用新数据，旧操作编号随之失效。

- ds 从「我的通知预览」核对 #1182，改期后回个人待办核对当天风险。qa 无权替 ds 改期。演示只预览任务，Bug 通道关闭。
- ds 从 #116 生成移交预览，核对评审证据与接收人后确认。rm 接收并拆出研发、测试、验收。ds 重新读取关联需求，核对任务、负责人和实际进展。浏览器与本地 Agent 共用本轮合成记录，不能重复执行同一笔操作。
- 页面先展示已核实的任务。没有任务时优先核对评审和指派。完整页另行重新取证。遇到缺口、维护人标签尚未核对或范围变化，请按提示重新读取或筛选核对。不能从局部结果推断没有待办。

## 可选的本地 Agent

演示时用同一 Windows 用户、同一临时目录内的独立宿主配置，只注册本机演示服务。以解压根目录为例，替换下面的示例路径。使用 stdio 宿主，加载 `agent/skills/better-zentao/SKILL.md` 及同目录资源，确认工具列表含 `handoff_story`、`decompose_stories` 和 `get_operation`。启动参数仅针对这个本地子进程。

```json
{
  "mcpServers": {
    "better-zentao": {
      "command": "D:/BztDemo/node/node.exe",
      "args": ["--no-use-env-proxy", "D:/BztDemo/experience/start.mjs", "--mcp", "ds"]
    }
  }
}
```

支持角色 ds、rm、rd、qa、dm。宿主的配置格式按其约定转换。换角色用独立会话。可让 Agent「只预览移交设计需求 #116，等我确认」。核对后在下一轮明确确认本次操作，超时按操作编号查回执。不要把演示配置写入日常宿主，也不要在演示时混接真实禅道。

为已获准的本人接入准备独立分发包时，从干净候选执行构建，再运行下列命令。团队配置须最小化且经过授权，使用新版本与新目录。不得把团队配置、凭据或分发包提交进仓库。

```sh
node scripts/build-agent-bundle.ts --version <新版本> --source-sha <当前提交> --team-config <授权配置> --instance-url <本人获准的禅道根地址> --out <新目录>/agent
```

按[安装、升级与重新登录](pilot-agent-setup.md)执行预检、用户本人登录和重启。完整本地包有 19 个工具。固定集中包仅有 4 个只读工具，不会降级到本地写入。提交前须由服务端核对能力和权限，W2 先预览再明确确认。中断时先查原操作编号。安装异常按接入报告核对备份，不覆盖手工改动。

## 从同一提交复建

使用 Windows x64、未修改的签名版 Node.js 24.11.0 和同目录 LICENSE、Python 3.11 以上、Git、tar、Corepack 与 pnpm 11.25.0。保持 Git 工作区干净，输出目录须在仓库外、父目录已存在且输出目录尚不存在。新建隔离验证环境时不要加载个人或生产配置。

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
node scripts/experience/verify.mjs
python -B scripts/experience/build.py --version 1.0.4-rc.8 --out D:\BztCandidate
node scripts/experience/verify.mjs --kit D:\BztCandidate\experience-kit
```

验证时关闭同机演示，分别预留 18591、18592 和 18481、18482。用 `SHA256SUMS.txt` 核对 ZIP 与 Server 归档，用 `experience-kit/integrity.json` 对账提交和解压内容。构建只从提交导出受控文件，不打入本机状态。包内自检不能替代从可信来源核对外层校验值。

## 独立服务与回退

1. 解压 `experience-kit/server.tar.gz` 到独立目录，包含编译结果、Web、生产依赖及 `candidate.json`。使用 Node 24.x（最低 24.11.0）。它不含真实实例配置、数据库直读或生产发布凭证。不要把模拟禅道、演示登录或本机启动器部署给员工。
2. 按[集中部署说明](server-deployment.md)准备专用低权限账号、本机持久目录、独立的绝对 `dataDir`、测试实例与团队配置。核实授权后才连接对应测试环境。先保持单进程、受控网络、`readOnly=true`、改期关闭、通知关闭及 `http.tokensPerSession=1`。正式服务的 HTTPS 来源、反代和身份权限须另验。
3. 在解压目录执行 `node dist/adapters/cli/bzt.js serve --server-config <独立配置绝对路径>`。检查 `/healthz`、本人登录、待办与拒绝样例。按[企微试点配置](design-pilot-notifications.md)单独检查提醒。只看健康接口无法确认业务与权限。性能记录需区分首次可操作、完整页、读取缺口、原生请求规模与多账号情况。
4. 停机后保留最新配置、完整数据目录、操作日志、通知账本和审计，复核上一版本兼容性后切换程序。禁止新旧服务共用同一数据目录并行运行。数据格式不兼容时保持停机，在副本验证恢复，不能回放业务操作或覆盖最新回执。
5. 此候选不能用于正式发布。M1、D/D1、真实员工范围和生产扩发仍需分别批准。正式发布另走受控主线、发布包、备份、校验、回退与业务验收流程。当前 C1 不作变动。
