# CR-017 实验取证索引

[接管目录](README.md) · [原交接附件](handoff/02-evidence.md) · [研究树 @ 2b6075e3](https://github.com/Dylan5237/better-zentao/tree/2b6075e365d23670dd81513e8e6b90b4a7a51b55) · [原型实施回执](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/docs/research/database-read/isolation-results.md)

**单计划证据只回答一个问题。** 在既定授权、一个产品、一个计划、一个叶子需求的情况下，替换计划关系的读取方式，整个计划服务是否更快且返回相同结果。三种候选在这批暖样本上的中位耗时均高于修正后的原生路径。没有任何一条路线完成历史月度规模、同权限、同范围、同正确性的配对复测。

## 1　原始脚本和数据

| 要核对的环节 | 冻结代码及产物 |
| --- | --- |
| 实验入口 | [measure-plan.py](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/measure-plan.py#L10-L34) 从专有隔离实验环境取得配置并调用 [live-plan.ts](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts)。原调用形式为 `python -B poc/cr-017/measure-plan.py <隔离桥接端口文件> --samples 30`。依赖已准备的实验库、隔离账号、扩展和桥接环境。未附现场配置，不可拿生产地址替代 |
| 共同服务 | [用户与静态 PM 授权上下文](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts#L54-L112) → [路线组合与 getPlanProgress](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts#L169-L202) → [轮换、比较、指标与失败条件](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts#L204-L312)。[业务服务本体](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/src/services/management.ts) |
| A　扩展取数 | [扩展适配](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/src/api/cr017-connector.ts) 与 [禅道端实现](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/connector/extension/custom/bztcr017/read.php) 取得原生会话范围内的成员，再核验。没有外部 SQL 客户端读业务行。扩展内部仍有数据库访问 |
| B　原生证明后外部 SQL | [原生计划证明 readNativePlanProof](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/src/api/plan.ts) 读取成员与分支，经 [受约束投影](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts#L113-L168) 读取，再用原生证明复核 |
| C　扩展证明后外部 SQL | 使用 A 的证明入口，复用 B 的 SQL 投影。三者共享 [plan-batch.ts](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/plan-batch.ts#L53-L116) 的成员与终检逻辑。B/C 计时使用脚本内联实现，未覆盖常驻生产 Provider 全部生命周期 |
| 样本与权限条件 | [隔离准备说明](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/connector/README.md) · [合成计划数据](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/connector/aggregate-fixture.sql) · [单独的 SQL 限制实验](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/sql/README.md) · [12 月 12 日复验原始聚合](evidence/single-plan.json) |
| 另一个验收器 | [runner.ts](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/acceptance/runner.ts) 与 [合成数据](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/acceptance/fixtures/synthetic-dataset.json) 对应 [17 场景回执](evidence/runner-fake.json)，41 项检查、2 次采样，明确标为 `performanceEvidence=false`。不能加进 30 轮 |

## 2　完整服务内计时

12 月 12 日，隔离禅道开源版 22.6，合成员工 E，内存 PM 职责，2026 年 11 月一个 L3，需求分母 1、任务分母 4。每路单列首次调用，再轮换 30 轮，每轮四路。首次共 4 次，暖态共 120 次。没有重启应用和数据库，`coldMs` 仅表示各路首次调用。

| 路径 | 每次普通 API + 扩展 HTTP | 每次外部业务 SQL | 首次 ms | 暖态 P50 / P95 ms | 取证与复核 P50 ms | SQL P50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 修正后的原生 | 6 + 0 | 0 | 198.64 | 137.66 / 163.46 | 未独立计时 | — |
| A | 5 + 2 | 0 | 164.42 | 149.63 / 186.05 | 34.03 | — |
| B | 7 + 0 | 1 | 172.97 | 168.40 / 189.14 | 41.79 | 1.70 |
| C | 5 + 2 | 1 | 155.44 | 161.63 / 205.64 | 33.76 | 1.69 |

- **请求口径。** 服务 HTTP 计数实测 6、7、7、7。普通 API 基准为 1 次计划列表、1 次成员、1 次执行列表、2 次执行任务、1 次需求详情。A 用 2 次扩展调用替换 1 次成员，B 保留原生前后两次证明，C 和 A 一样调用扩展。普通与扩展拆分依据代码及[独立分角色请求模板](evidence/cr017-service-roles.json)还原，B/C 没有逐轮路径原始日志。SQL 次数只计业务 SELECT，不含会话设置、读行指标和警告检查。B/C 记录的每次 `Rows_read` 差值均为 3。
- **正确性口径。** 每轮要求原生为 `complete`，四个完整服务输出序列化后相同，30/30 满足。A 有 30 轮执行了两次证明，B/C 各 30 轮执行了一条业务 SQL。脚本保存了汇总，不提供 120 次业务正文或逐轮原始延迟。12 月 11 日另一批的 P50 为 138.07、151.86、168.62、159.40 ms，单列在[原回执](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/docs/research/database-read/isolation-results.md)，没有合并统计。
- **计时边界。** 计时从创建管理服务并调用到返回聚合结果。首次本人核对在计时外。证明耗时含网络和投影，不能拆成纯权限 CPU。各列中位数不可相减得出聚合耗时。没有测登录、完整门户链路、浏览器绘制或用户体验首屏。[静态上下文的 assertCurrent](https://github.com/Dylan5237/better-zentao/blob/2b6075e365d23670dd81513e8e6b90b4a7a51b55/poc/cr-017/live-plan.ts#L65-L83) 是空实现，不能据此证明人员撤权与会话失效等价。
- **原生基线的变化。** [单独服务复核](evidence/cr017-service-roles.json) 中旧 M2 在两种身份上都遇到计划结构错误，2 次请求、0 项、部分结果。修正原生和 A 在 E 上均为完整 1/4，在受限 R 上均为部分 1/2（需求与任务分母）。部分结果相同仍然是部分。本人指派另有 E 需求 3 对 3、任务原生 4 对扩展 3，漏 1 条未关联需求的任务。[六轮本人原生对照](evidence/personal-pairs.json) 在指定分组下从 16 次到 14 次、输出一致，未引入 SQL。

## 3　为何不能外推到 894 次、66.4 秒

[脱敏请求聚合与原文件哈希](evidence/m2-http-aggregates.json) · [历史采样脚本和计数摘录](evidence/historical-sampling.md)

| 记录 | 实际范围 | 能证明什么 |
| --- | --- | --- |
| 历史专用 HTTP 跟踪 | 1 次令牌、4 次计划列表、128 次计划详情、1 次执行列表、164 次执行任务、580 次需求详情、16 次 Bug，共 894 次 | 各请求耗时相加 82,372 ms。相伴结果为 7 个缺口，未记墙钟耗时。580 是调用次数，未取得可靠的唯一需求数 |
| 另一段服务日志 | 从末次登录到日志末尾也有 894 次。多 1 次本人核对，Bug 为 15 次。其余模板数量相同 | 耗时求和 65,864 ms。没有贯通的调用标识，不能把相近数值当成同一次操作 |
| 历史门户 PM 计时 | `/api/call` → `get_plan_progress`，本月、按模块、默认读取，未限定单计划 | 66,372 ms 为一次请求到返回的经过时间。结果为 `partial`，任务树或关联、分页不全、跨执行各 3 个缺口。未计浏览器首屏，不能与任一 894 记录强行配对 |
| [逐计划请求结构](evidence/plan-fanout.json) | 1、12、128 个合成单页计划，共享一条需求。每组仅一套执行、任务与详情 | 原生成员 1、12、128 次，A 证明 2、24、256 次。只说明循环结构，没有重现原来的对象量、网络或授权分布 |

历史路径的主要请求来自 580 次需求详情和 164 次执行任务。批量读取计划关系只触及其中另一段。**不能用 128 个计划详情请求推定恰有 128 个不同计划，也不能按单计划毫秒数乘以 128 预测耗时。** 老数据中存在分页和归属缺口，少读造成的时间差也不能计为收益。

## 4　接近用户体验的其他证据

- [后续原生服务分段](evidence/rc1-management-timing.json) 是 `ac913424` 的授权、身份、产品可见、计划、详情、任务、聚合分段，另见[分角色复核](evidence/rc1-native-roles.json)。与上述脚本不同，不能混算。
- [真实浏览器测合成页面](evidence/rc1-browser-timing.json) 和 [原附件的统计方法](handoff/02-evidence.md) 指向 `d6cfb0da` 等候选阶段。两计划 107 个去重叶子、每次上游模拟 50 ms 时，三次暖态中位数为个人首个可行动结果 263 ms、完整 8,098 ms、PM 关键结果 7,482 ms。PM 每次平均 108 次需求详情。三次中位数不能作为 P95 验收值，完整页仍超 5 秒预算。
- [旧生产门户的一次本人读取](evidence/rc2-owner-receipt.json) 用 Windows 客户端选定的个人范围，耗时 10,519 ms。它也不能代表 PM 月度。此次只整理已有材料，未重跑现网、隔离数据库或业务压测。

完整月度比较仍缺同一数据快照、同一身份与授权、相同筛选和对象分母、逐轮对应请求标识、完整性与可见集合差分，以及服务与浏览器分开计时的匹配样本。此处登记证据缺口，不授权新增实验。
