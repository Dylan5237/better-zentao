# better-zentao 1.0｜提交与验收证据

2026 年 12 月 12 日（上海） · 配合《致 ChatGPT 项目主控》使用。下表从本机 Git 对象、既有测试回执及最终成品重新核对生成。本次汇报没有重跑生产验证、取得新业务数据或发布成果。各提交的短编号用于索引，完整编号用于复核。

## 1　真实提交与可见范围

| 工作线 | 提交 | 证据范围 |
| --- | --- | --- |
| main | `4735fd73f523fc563ced2dc0502e746ceb6d8bbe` | GitHub，已合并 M1 |
| feat/m2-convergence | `95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf` | GitHub，草稿 #27 |
| docs/cr-017-database-read | `3d43639f0fd50ccbea2c366e0cc3bfac43146eff` | GitHub，历史比较终点 |
| feat/cr-017-query-poc | `2b6075e365d23670dd81513e8e6b90b4a7a51b55` | 本地隔离研究 |
| t3/central-agent-adapter | `6e7d834afc4673f91f78217a3a580a7fbd73b5ec` | 本地 M3 参考，未整体并入 |
| feat/1.0-rollout-candidate · rc.1 | `d6cfb0da3e96169dfd6a6ea228d8d3a8ed9c046f` | 本地，集中候选里程碑 |
| feat/1.0-rollout-candidate · rc.2 | `2499739e7b18711751e2c56a39b32ae5f8d90df3` | 本地，最终同事版 |

同一个提交可以属于多个变更范围。下表给出各自两个端点间的净变化，文件数和行数不可相加。

| 区间 | 独有新增提交 | 文件 | 新增行 | 删除行 |
| --- | --- | --- | --- | --- |
| `95ad3b6c..3d43639f` | 1 | 6 | 313 | 0 |
| `3d43639f..2b6075e3` | 7 | 65 | 12012 | 70 |
| `95ad3b6c..2b6075e3` | 8 | 68 | 12311 | 56 |
| `95ad3b6c..d6cfb0da` | 8 | 78 | 6144 | 742 |
| `d6cfb0da..2499739e` | 1 | 20 | 3402 | 46 |
| `95ad3b6c..2499739e` | 9 | 93 | 9543 | 785 |

以下按各线提交顺序列出。关联顺序以 Git 图为准，不按工作线程完成时间推断。

### 研究线 · CR-017

| 提交 | 提交主题 | 该次触及文件数 |
| --- | --- | --- |
| `3d43639f0fd50ccbea2c366e0cc3bfac43146eff` | docs(查询架构): 记录数据库直读调研与脱敏实测 | 6 |
| `36d3c7ce305438257cc034b4029166722af8cd9f` | feat(查询架构): 接入隔离批读与原生授权复核 | 13 |
| `7e9abfe40a1a912ead2fe327275f198b457a7bb2` | feat(查询架构): 实现 CR-017 禅道原生权限扩展验证 | 9 |
| `8d84e87badf26d7e02caf1e3827c6e20e71c6005` | test(查询架构): 接入隔离验收矩阵与真实服务对照 | 13 |
| `30fc91c416f4ddafe5a7d9f1fcf52e1d9f4221e2` | feat(sql): CR-017 路线 B 有界业务批读与 MariaDB provider | 20 |
| `ba39ad02ba8c541691043037f8c752a297b1814f` | fix(查询权限): 收紧批读证明并复跑计划完整服务 | 22 |
| `c7fbc19461eed0a439adad47b65706e6745445b0` | fix(个人待办): 兼容禅道工时显示格式并保持产品名称 | 5 |
| `2b6075e365d23670dd81513e8e6b90b4a7a51b55` | docs(查询架构): 记录隔离对照与内嵌扩展决策 | 5 |

### 产品线 · CR-018 和 CR-019

| 提交 | 提交主题 | 该次触及文件数 |
| --- | --- | --- |
| `4b19105be1834ca1b120d46574f0eea5e9ab0c78` | docs(推广): 固定 1.0 隔离候选范围、验收标准与子智能体调度 | 2 |
| `ac926a640c51461776d6ae781903f10e280d1ebc` | fix(查询): 核实计划成员和关联权限并移除响应原文缓存 | 24 |
| `ed33c632476f600869ea93beff6dd4bef7039bfb` | feat(集中接入): 绑定本人会话和四项只读工具并隔离注册凭据 | 27 |
| `d6dfb1133290ff8885f0d0c568816447720b6df1` | feat(工作台): 按行动组织个人首页和计划跟进并支持页内起草 | 16 |
| `77eaf73ad013c799f832f5f07844568307d0c2cd` | docs(推广): 补充八角色体验、集中接入与回退边界 | 5 |
| `ac913424cffb634b2ae33efed5d98b3c62b3b3df` | fix(跟进): 统一交接证据和只读排期提示 | 8 |
| `4b23bc1a85b4a834f2661a9f75411a2d7d778d4a` | fix(工作台): 让窄屏计划入口和逾期责任人保持可见 | 2 |
| `d6cfb0da3e96169dfd6a6ea228d8d3a8ed9c046f` | perf(个人待办): 先交付本人任务并在完整核对后替换首批结果 | 13 |
| `2499739e7b18711751e2c56a39b32ae5f8d90df3` | feat(同事接入): 沿用公司工作台授权提供个人只读工作页和免安装入口 | 20 |

## 2　关键源码与回归入口

下面的相对路径以对应的 Git 提交为准。文件均在提交树里复核过，后续移动分支时请按上文完整提交定位。

| 提交 | 核验对象 | 源码位置 | 复核材料或回归 |
| --- | --- | --- | --- |
| `3d43639f` | 设计与首批范围 | `docs/changes/CR-017-database-read-evolution.md` | `docs/research/database-read/migration-matrix.md` |
| `2b6075e3` | 三路线与完整服务 | `docs/research/database-read/isolation-results.md` | `poc/cr-017/measure-plan.py` |
| `2b6075e3` | 入口绑定和末次核验 | `src/api/cr017-connector.ts:9` | `poc/cr-017/plan-batch.ts:85` |
| `2b6075e3` | 计划与指派候选 | `poc/cr-017/connector/extension/custom/bztcr017/read.php:201` | `poc/cr-017/acceptance/runner.ts` |
| `2499739e` | 正向成员、拒绝与分页 | `src/api/plan.ts:71` | `test/contract/plan.test.ts` |
| `2499739e` | 本人工作工时字段 | `src/core/dto/my.ts:45` | `test/contract/my.test.ts` |
| `2499739e` | 计划明细、父子与归属 | `src/services/management.ts:459` | `test/service/management.test.ts` |
| `2499739e` | 关联核实与任务探测 | `src/services/tracking.ts:1544` | `test/service/tracking.test.ts` |
| `2499739e` | 在途合并与重新取证 | `src/api/internal/http.ts:532` | `test/unit/http-token-mode.test.ts` |
| `2499739e` | 本人身份核对与授权 | `src/services/server-runtime.ts:2913` | `test/adapters/central-agent.test.ts` |
| `2499739e` | 集中凭据与升级 | `src/services/setup.ts:384` | `test/unit/setup.test.ts` |
| `2499739e` | 注册目的地绑定 | `src/adapters/cli/run-cli.ts:90` | `test/adapters/agent-bundle.test.ts` |
| `2499739e` | 两次独立读取 | `web/personal-home.js:571` | `test/unit/portal-prototype-home.test.ts` |
| `2499739e` | 计划明细与页面筛选 | `web/plan-members.js` | `test/unit/portal-prototype-management.test.ts` |
| `2499739e` | 同事授权和查询前后复核 | `src/adapters/colleague/client.ts:377` | `test/adapters/colleague.test.ts` |
| `2499739e` | 单次启动和窗口退出 | `src/adapters/colleague/server.ts:39` | `test/adapters/colleague-server.test.ts` |
| `2499739e` | 同事包构建与启动 | `scripts/build-colleague.ts` | `test/adapters/colleague-bundle.test.ts` |
| `2499739e` | 集中门禁 | `docs/changes/CR-018-rollout-candidate.md` | `docs/09-测试与验收.md` |
| `2499739e` | 旧门户接入契约 | `docs/changes/CR-019-colleague-access.md` | `docs/colleague-access.md` |

## 3　从回执复核结果

### 单 L3 完整服务，两批各做 30 轮暖态对照

| 路径 | 12 月 11 日原型 P50 / P95（ms） | 12 月 12 日复验 P50 / P95（ms） | 复验时每轮 HTTP | 复验外部 SQL 中位（ms） |
| --- | --- | --- | --- | --- |
| native | 138.07 / 161.75 | 137.66 / 163.46 | 6 | 未单测 |
| A | 151.86 / 173.07 | 149.63 / 186.05 | 7 | 未单测 |
| B | 168.62 / 191.04 | 168.40 / 189.14 | 7 | 1.70 |
| C | 159.40 / 185.68 | 161.63 / 205.64 | 7 | 1.69 |

两批数据各自统计。首次调用均未并入暖态。原生是修正后的原生读取，A 是内嵌扩展，B 是原生接口取证加外部 SQL，C 是扩展取证加外部 SQL。表中的“未单测”不能当作耗时零。

### 历史 PM 一份跟踪记录，只描述请求组成

| 请求类型 | 条数 |
| --- | --- |
| `/api.php/v1/stories/{id}` | 580 |
| `/api.php/v1/executions/{id}/tasks` | 164 |
| `/api.php/v2/productplan/view` | 128 |
| `/api.php/v1/products/{id}/bugs` | 16 |
| `/api.php/v1/products/{id}/plans` | 4 |
| `/api.php/v1/tokens` | 1 |
| `/api.php/v1/executions` | 1 |
| 合计 | 894 |

各端点累计时间可能重叠，不按请求数占比推断人员等待时间。

### 合成普通 E 与受限 R，隔离 22.6 对照

| 身份 | 101 条集合一致 | 私有计划 | 错误关联 | 公开 L3 任务分母 | L3 完整性 | 本人首批 / 全组任务 | 全组完整性 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E | 是 | 允许 | 拒绝 | 4 | complete | 4 / 4 | complete |
| R | 是 | 拒绝 | 拒绝 | 2 | partial | 1 / 1 | partial |

R 的全组查询包含无法证明的执行和需求，所以保留部分结果。与此不同，rc.2 只查指定月、指定分组。可见记录相符与所有来源都完整是两件事。

### 合成场景的实际浏览器计时

| 页面操作 | 提交 | 叶子需求 / 附加延迟 | 暖样本 | 统计量 | 可操作结果 / 完整（ms） | 检测异常 |
| --- | --- | --- | --- | --- | --- | --- |
| 个人首页 | `95ad3b6c` | 14 / 5 ms | 20 | P95 | 180 / 405 | 0 |
| 个人首页 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 86 / 335 | 0 |
| 需求详情 | `95ad3b6c` | 14 / 5 ms | 20 | P95 | 97 / 97 | 0 |
| 需求详情 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 142 / 142 | 0 |
| PM 关键结果 | `95ad3b6c` | 14 / 5 ms | 20 | P95 | 379 / 379 | 0 |
| PM 关键结果 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 429 / 429 | 0 |
| PM 月度扩展 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 423 / 910 | 0 |
| 研发主管团队页 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 842 / 842 | 0 |
| 研发主管排期 | `d6cfb0da` | 14 / 5 ms | 20 | P95 | 149 / 149 | 0 |
| 个人首页分段优化前 | `4b23bc1a` | 107 / 50 ms | 3 | 中位数 | 6697 / 14343 | 0 |
| 个人首页分段优化后 | `d6cfb0da` | 107 / 50 ms | 3 | 中位数 | 263 / 8098 | 0 |
| PM 关键结果 | `d6cfb0da` | 107 / 50 ms | 3 | 中位数 | 7482 / 7482 | 0 |

计时从操作开始，到约定的目标内容就绪并跨过绘制帧。P95 为 20 次中排序第 19 个值。大样本每次读取的需求详情分别为 612 ÷ 3 = 204、321 ÷ 3 = 107 和 324 ÷ 3 = 108 次。首次登录另记，未与已登录状态合并。

### 现网授权只有一次，核对原有回执

| 步骤 | 成功 | 单次耗时（ms） | 选定范围完整性 |
| --- | --- | --- | --- |
| 登录 | 是 | 351 | 不适用 |
| 本人查询及会话复核 | 是 | 10519 | complete |
| 退出 | 是 | 7 | 不适用 |

这组回执只验证随包客户端能以所有者本人身份使用原有门户。业务条数未记录，不能据此声称非空或进行逐条验收。

## 4　交付身份与材料索引

rc.2 的正式同事目录含转发说明、入口 HTML、Windows ZIP 和校验清单。ZIP 共 8 个成员，33,720,801 字节。本轮读取 ZIP 复核成员校验和与独立 HTML 一致性。未启动客户端或访问内网。下列摘要用于确认收到的是哪一份文件。摘要不代替签名。

| 给同事目录中的文件 | SHA-256 |
| --- | --- |
| better-zentao-1.0.4-rc.2-Windows-x64.zip | `b3f62d4b5462acae96b2a571a94f5c9897096a38ebc4e7ac74b3729f81f67d13` |
| 可直接转发给同事.txt | `6de63a37892f859eb4050ad081e8210124b617602ee87d0638b46152b4b30ba6` |
| 打开公司工作台.html | `b26d4743ffac277ba23fd4212a727b360caf7ac3441d39cbf190c2d2a9b96b12` |

### 可在维护机复核的证据

根目录为既有 1.0.4-rc.1、1.0.4-rc.2 交付目录和 CR-017 专项审查 evidence 目录。下列文件保留在原位，本文只引用用途与校验值，没有复制个人凭据、业务响应或公司入口地址。

| 目录 / 文件 | 主要用途 | SHA-256 |
| --- | --- | --- |
| CR-017/single-plan.json | 30 轮服务复验 | `05072369dde863aefce95495ca24a2e72a838ca184899eb7e950c403afb0df73` |
| CR-017/m2-trace.json | 历史请求组成 | `6edcacb705e45b4d61d2dbcc79ee47d1b8352c1b1272f37f63b7ce487d0b5f66` |
| CR-017/verification.json | 20 场景和官方 29 文件核对 | `2da3e10a546b5cd241e2604b75aa7c08f148a381c6d18848830610b4c9bbdedf` |
| rc.1/原始需求/traceability.md | 伏羲需求追溯 | `b96840d4f6bc08df2b72d893f16c82b099a7014ea3110afb469046cd3a245a5a` |
| rc.1/架构终审/CR-017-review.md | 授权机制与问题编号 | `845c9b666aff43d599a7a606e70f115bcade664e03559ed2c56ad0c7da2813ef` |
| rc.1/决策与验收.md | 候选门禁和问题处置 | `9ebe7ba02cb8781a10d6d1c33f5af93e3aa5e36ad35c4b4936343801c69c1413` |
| rc.1/验收证据/隔离原生差分.json | E、R 集合和缺口 | `d12630836774c690c3e7645e2739466d97906510eb99c5cacf73066ec5fef08b` |
| rc.1/验收证据/浏览器计时.json | 首项、完整及上游次数 | `50f5b399c94222f32db42351ed58a8e0c5e753555e45a445a0c93e361e8735c0` |
| rc.1/验收证据/管理服务分段.json | 服务与接口计时 | `99cd043f1a97b8d8bf5fff2a3cf1345d6cc57c1c445cffe03d3f30a214819524` |
| rc.1/验收证据/八角色走查.json | 页面分组、明细与筛选 | `76ca7f35a4455f8d621745863160633960093d55e2f4084d79c8661ffded52cd` |
| rc.1/验收证据/工程回归.json | 修复和工程验证 | `3084d1431880c3efa8677dd0ac94ea204b9b192775dfed4f6d0b166721ef3f81` |
| rc.2/交付与验收.md | 使用、验收和回退范围 | `5634f5759023eddd0501d911ee5972de2c5d20fec64db92f210669ec5e742d3c` |
| rc.2/验收/工程摘要.txt | 工程与覆盖率 | `9fae528de897f7e9a0ce2e2be02260466db7edf99407d56c87db11a01e13cf13` |
| rc.2/验收/lab-check2.txt | 隔离跨月对账 | `56ca21b4e47b34e40245205663de8ec2df777fbffb90dea2e787a04022ec62b6` |
| rc.2/验收/windows-check2.txt | 启动和缺件拒绝 | `8abcc655227abd42634e6d862f177d2dd5f48d11360225e70b26fdbb6c5a98d3` |
| rc.2/验收/owner-receipt.json | 一次现网成败、耗时与完整性 | `01012038ed161420d56ee53c75a53c06e68c1a9c82bfaca6e2e453a64599e28b` |

## 5　在持有本地提交的仓库中复核

以下命令仅查看现有 Git 对象，不切换分支、不联网。仅有 GitHub 主线的副本看不到未推送提交。

```powershell
git merge-base 2b6075e3 2499739e
git rev-list --left-right --count 2b6075e3...2499739e
git log --reverse --oneline 95ad3b6c..2b6075e3
git log --reverse --oneline 95ad3b6c..2499739e
git diff --shortstat 95ad3b6c 2499739e
git diff --check 95ad3b6c 2499739e
git diff --name-only 95ad3b6c 2499739e -- poc src/api/cr017-connector.ts package.json pnpm-lock.yaml
git show 2499739e:docs/changes/CR-019-colleague-access.md
```

共同祖先应为 95ad3b6c，左右独有计数应为 8 和 9。差异格式检查通过，指定原型和依赖文件的差异应为空。这里没有授予登录、再测现网、合并或部署权限。
