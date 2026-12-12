# 运行位置与原决策对照

[回到接管目录](README.md) · [产品差异 #28](https://github.com/Dylan5237/better-zentao/pull/28/files) · [实际页面](screens/README.md)

本页核对冻结事实。旧报告中的建议维持其历史语境。当前暂停新增功能、发布和推广。

## 1　Windows 同事版怎样工作

**有本机 HTTP 服务。没有随包运行的 better-zentao 集中业务 Server，没有本地业务数据库，也没有以本人凭据直接调用禅道 API。** 公司工作台和禅道继续执行实际业务权限判定。客户端做目的地、身份、分组、月份与响应复核，并生成个人视图。这部分运行在用户电脑上。

| 运行位置 | 实际动作 | 核对入口 |
| --- | --- | --- |
| 独立 HTML | 可直接进入已配置的公司工作台，提需草稿在当前页整理。用这个入口无需启动个人页进程 | [入口模板](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/web/colleague/start.html) |
| Windows 启动器 | 随包 Node 启动 `today.mjs`。本机临时目录有一次性引导文件，认领或正常停止后尝试移除。启动凭据不能转发。不会安装 MCP 或启动后台业务采集 | [构建](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/scripts/build-colleague.ts#L26-L70) · [引导文件](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/scripts/colleague-launch.ts#L17-L86) |
| 本机 Node 进程 | 在 `127.0.0.1` 的随机端口提供页面和窄接口，处理登录、读取、退出。未认领 2 分钟或已认领空闲 15 分钟到期后关闭。本人登录材料经过本机进程，门户会话保存在进程内 | [本机服务](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/colleague/server.ts#L39-L206) |
| 本机门户客户端 | 只用构建时固定的 HTTPS 目的地，禁止重定向。先核对只读服务与实例，再本人登录。选第一个能查本人的非反馈职责，无此职责则取可用反馈职责。每次查询前后各核对一次门户会话 | [只读约束](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/contracts/colleague.ts#L1-L30) · [请求与登录](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/colleague/client.ts#L205-L343) |
| 公司门户 | `/api/call` 只接收此客户端送来的 `get_my_work`，单月、单分组 `action` 或 `raised`，同步读取、`markSeen=false`。公司服务验证会话、职责和调用范围，执行业务查询与聚合。门户本身还有其他入口 | [本机调用](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/colleague/client.ts#L345-L398) · [旧门户路由](https://github.com/Dylan5237/better-zentao/blob/12a70c5a1dc2ebcba550954c96fbecee792b46fe/src/adapters/server/http.ts#L258-L302) · [旧门户服务](https://github.com/Dylan5237/better-zentao/blob/12a70c5a1dc2ebcba550954c96fbecee792b46fe/src/services/server-runtime.ts#L2447-L2487) |
| 禅道及业务服务 | 禅道按登录用户执行原生鉴权和对象读取。门户按业务分组、任务时效和阶段证据处理。SQLite 等既有服务状态留在服务端。Windows 个人页不连 SQL Provider | [旧服务登录](https://github.com/Dylan5237/better-zentao/blob/12a70c5a1dc2ebcba550954c96fbecee792b46fe/src/services/server-runtime.ts#L1977-L2020) · [旧业务查询](https://github.com/Dylan5237/better-zentao/blob/12a70c5a1dc2ebcba550954c96fbecee792b46fe/src/services/tracking.ts#L1833-L1890) |
| 返回本机与浏览器 | 复核响应账户、分组、选月、已读标识及缺口。去重、筛选、搜索并校验原文链接。用户主动点击原文时，浏览器会访问禅道，仍由禅道检查其登录和权限 | [返回投影](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/colleague/client.ts#L57-L203) · [个人页](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/web/colleague/today.js) |

[最终 ZIP 检查](evidence/windows-contents.json) 记录 8 个文件及其大小、校验值与入口脚本使用的 Node 模块。入口引用 `node:http`，未见 `node:sqlite`、数据库文件或完整业务服务归档。Node 运行时本身能支持 SQLite，不能只靠搜索字符串判断是否有本地数据库。上述判断同时依据入口代码、依赖、实际文件清单和调用链。用户电脑仍持有解压文件和启动时的临时文件，不能承诺本机零痕迹。

## 2　三种服务状态不能混用

| 核对项 | 旧生产门户 + CR-019 客户端 | M2 草稿 #27 | 最新产品候选 #28 |
| --- | --- | --- | --- |
| 对照基线 | 最近部署回执指向 M0 `12a70c5a`。未用页面脚本推断已升级 M1 | `95ad3b6c` | `2499739e` 含 CR-018 和 CR-019，未部署 |
| 个人工作 | 一次单月、单分组，反馈职责只看本人反馈。界面可选月、搜索、打开原文 | 集中首页、全部有效职责入口、个人待办和父任务风险已有实现 | 集中首页增加 `tasks` 和 `full` 两次独立授权，后者替换首批，失败清屏。CR-019 个人页未调用此模式 |
| 页面与权限 | 个人小窗不提供团队、PM、管理员或集中 Agent。需回原门户按现有权限查看 | 人员档案、角色及产品范围、通知授权管理已存在。不同管理员权限独立 | 改进计划成员下钻、状态和匿名缺口，复用原人员授权。集中代理增加四工具白名单，同一职责内判定 |
| 身份证明 | 客户端核对门户账户、实例、会话与职责。旧契约未向它提供原生用户 ID，不能证明同名重建等价 | 服务端持有本人会话 | 针对核心查询的新版检查增加原生用户 ID 和账号一致性。撤权、过期和迟到结果需拒绝 |
| 外部影响 | 成品仅有一次已获准的本人读取回执。不会把新服务端改动带到现网 | 独立草稿 | 新源代码只能在相应候选环境验证。默认关闭集中代理。截图环境局部开启代理，业务只读，通知、改期关闭 |

证据入口包括 [C1 生产回执](https://github.com/Dylan5237/better-zentao/issues/17#issuecomment-7572720650)、[CR-016 原始范围](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/docs/changes/CR-016-m2-concentrated-workbench.md)、[两阶段页面](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/web/personal-home.js#L554-L587)、[个人查询实现](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/services/tracking.ts#L2244-L2298)、[服务端本人核对](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/services/server-runtime.ts#L2909-L2927) 和 [客户端一次联机回执](evidence/rc2-owner-receipt.json)。该次 `complete` 只指选定范围，没有逐条核对现网内容。

## 3　哪些决定沿用，哪些需要重新裁决

| 既有范围 | 这次净变化 | 暂停或仍待证明 |
| --- | --- | --- |
| [原 Issue #17](https://github.com/Dylan5237/better-zentao/issues/17) 先验证个人企微触达与工作摘要，禅道是业务事实源。其后有 [19 项决定](https://github.com/Dylan5237/better-zentao/issues/17#issuecomment-7404107837) 和 [12 月 8 日的集中架构与分期决定](https://github.com/Dylan5237/better-zentao/issues/17#issuecomment-7511606544) | CR-018 将重心扩至本人行动、计划核实、集中 Agent。CR-019 增添另一种 Windows 接入。两者的范围超过原通知 POC。职责及授权管理在 M2 基线已经存在 | 本轮接管只交付冻结证据。保留 C1 原自然运行边界，M1 已合并待部署。没有将候选进度计为真实通知或 M1 部署验收 |
| [CR-015](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/docs/changes/CR-015-wecom-notification-infrastructure.md) 分离目录、映射、接收授权和可靠投递。[015A](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/docs/changes/CR-015A-task-deadline-notify-and-adjust.md) 分离风险提醒、本人单人未完成叶子任务改期和主管关系。[015B](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/docs/changes/CR-015B-bug-feedback-lifecycle.md) 按反馈身份与发布事实处理 Bug 生命周期 | #28 未替换人员档案、通知授权、通知发件箱和业务写入的原有服务。门户写前与回读强制独立读。代理会话隔离，不参与通知调度。两类新客户端均不提供真实写工具 | 原有能力继续受独立开关、调用者职责和确认规则约束。看得到人员页不代表有通知管理权。没有扩 C1、迁移名单、打开改期或取得 D/D1 授权 |
| [CR-016 第 2 节](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/docs/changes/CR-016-m2-concentrated-workbench.md#L15-L31) 已有统一人员、单一职责内的功能与产品范围、默认个人待办、全职责导航、父任务风险和一次聚合读取 | [CR-018](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/docs/changes/CR-018-rollout-candidate.md) 将普通集中首页的一次读取改为任务先出、完整重查。补充阶段与交接提示、浏览器内草稿、PM 成员与汇总同口径、异常显示和分页核对。仅反馈职责继续只查本人提出，不使用两批模式 | 完整查询可能重复首批工作。去掉已完成 HTTP 原文缓存，保留同次调用在途合并。不能把首批耗时视作完整页通过。没有自动提需、提交评审、代填工时或新增领取和完成能力 |
| [CR-017](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/docs/changes/CR-017-database-read-evolution.md) 隔离研究 PM 计划关系、本人指派候选的批读与等价性 | #28 选择修正原生接口的分页、投影、归属和缺口处理。两条线共同起点是 M2。研究分支的数据库驱动、连接器、扩展与 SQL Provider 没有合入候选 | [实验记录](experiments.md) 只支持限界结论。上轮 A 保留研究价值，B/C 已搁置。此次全部暂停新增，个人候选有漏项，任何路线都没有上线许可 |
| [M3 原分期](https://github.com/Dylan5237/better-zentao/issues/17#issuecomment-7511606544) 要求保留现有 19 项契约，迁移、回退有证据后再清理。[既有 WP-C 隔离实现摘录](evidence/m3-excerpt.md) 曾计划集中模式列 19 项、只执行本人查询，符合条件时推进已读 | #28 提前纳入部分 M3。集中模式只列且只执行四项 W0，禁止推进已读。复用集中会话与当前职责。固定集中包绑定目的地及凭据文件，不能靠删除启动选项自动退回本地 | 历史普通本地 MCP 仍有 19 项。集中模式的工具发现、凭据、游标、回退行为均有变化，不能声明无差别替换。未迁移现存安装或证明全部宿主可替代。员工旧入口下线、旧脚本配置和历史材料清理均未发生 |
| 12 月 8 日冻结本地个人工作台新增功能，保留研发与运维。CR-016 约定本地原工作台仍按原方式切换职责 | [CR-019](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/docs/changes/CR-019-colleague-access.md) 为旧门户新建本地个人页、启动器、登录桥接和分发包。业务查询仍集中。旧本地工作台没有被这个包覆盖。#28 还修改了共享网页资源及本地静态文件路由 | **存在产品方向冲突。** 新增员工维护入口，即使业务计算集中，仍增加安装、登录、选月、过期和升级体验。原决策没有自动授权长期保留这条路径。共享资源让旧入口也需要兼容复验 |

### 权限与产品判断的复核点

- **能力边界已发生变化。** [工具契约](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/docs/07-工具契约.md#L585) 与 [MCP 分发](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/mcp/server.ts#L318-L348) 将集中工具限制在 `get_my_work`、`query_stories`、`get_story_progress`、`get_plan_progress`。计划仅允许 `view=plan` 且需 PM 或 PJ。受限产品职责仅能以明确授权的产品编号查需求。不能拿一个职责的动作配另一个职责的范围。[单一职责选择](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/services/server-runtime.ts#L286-L314) · [默认关闭](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/core/server-config.ts#L183)
- **旧功能的可达性需分入口判断。** 历史 Web 和本地 MCP 的写路径仍在，实际准入遵守各自权限与开关。集中四工具和 Windows 个人页不具备这些写能力。浏览器草稿只整理材料。旧员工入口使用了共享文件，无法仅凭代码未删除就断定无回归。[反馈职责限制](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/services/portal.ts#L286-L296) · [独立读](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/services/server-runtime.ts#L3176-L3191) · [在途合并](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/core/read-cache.ts) · [本地静态路由](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/src/adapters/web/server.ts)
- **正式决定留给主控。** 单独裁决是否允许 CR-019 作为有期限的过渡入口、四工具集中模式是否独立留在 M3、M2 是否按原生 API 和原职责范围单独验收。保留既有工作与试点，没有将这些分歧转成新实施任务。
