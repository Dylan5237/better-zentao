# better-zentao 1.0 · 总控接管目录

2026-12-12 冻结。**仅供审阅，暂停新增功能、版本发布和推广。** [草稿 PR #28](https://github.com/Dylan5237/better-zentao/pull/28) 已单立，[原 #27](https://github.com/Dylan5237/better-zentao/pull/27) 不变。**产品候选 GitHub 检查 3 项通过、2 项失败**，[两项 Ubuntu 检查中同一用例超时](evidence/ci.md)。未重跑、修补、合并、部署或开启新试点。

## 先读两份既有交接材料

1. [01　致 ChatGPT 项目主控｜从 CR-017 到同事版](handoff/01-report.md)
2. [02　提交与验收证据](handoff/02-evidence.md)

两份均为交接当时的原稿副本。第一份只隐去了内部原型和产品编号，第二份经检查后按原字节保留。原文中的本地分支、尚未推送、试用建议与执行提示词反映交接时点。之后仅补做本目录的公开取证和冻结分支上传。**当前状态以本页与原始 Git 引用为准，原稿中的建议未获得执行授权。** 没有发布现网地址、凭据、员工明细、业务正文、原始运行日志或分发包。

## 冻结引用

| 工作线 | 精确入口 | 关系 |
| --- | --- | --- |
| M2 对照 | [feat/m2-convergence · 95ad3b6c](https://github.com/Dylan5237/better-zentao/tree/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf) | [#27](https://github.com/Dylan5237/better-zentao/pull/27) 保留原草稿状态，目标为 main |
| 1.0 产品 | [feat/1.0-rollout-candidate · 2499739e](https://github.com/Dylan5237/better-zentao/tree/2499739e7b18711751e2c56a39b32ae5f8d90df3) | [#28 实际文件差异](https://github.com/Dylan5237/better-zentao/pull/28/files) · [固定比较](https://github.com/Dylan5237/better-zentao/compare/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf...2499739e7b18711751e2c56a39b32ae5f8d90df3)。9 个提交、93 个文件，增加 9,543 行、删除 785 行。前 8 个提交为 CR-018，最后 1 个为 CR-019 |
| CR-017 研究 | [feat/cr-017-query-poc · 2b6075e3](https://github.com/Dylan5237/better-zentao/tree/2b6075e365d23670dd81513e8e6b90b4a7a51b55) | [M2 到原设计](https://github.com/Dylan5237/better-zentao/compare/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf...3d43639f0fd50ccbea2c366e0cc3bfac43146eff) · [原设计后的 7 个提交](https://github.com/Dylan5237/better-zentao/compare/3d43639f0fd50ccbea2c366e0cc3bfac43146eff...2b6075e365d23670dd81513e8e6b90b4a7a51b55)。与产品线分开，未纳入 #28 |
| 证据 | `docs/1.0-takeover-20261212` | 独立无父提交的文档分支，未修改被审提交。可用 [SHA-256 清单](SHA256SUMS.txt) 校验分支内所有其他文件 |

## 按问题核对

- **页面实际长什么样**　[17 张原图与操作说明](screens/README.md)，含本次从候选截取的 15 张集中页面、既有合成验收中的 2 张 Windows 个人页。数据均为合成样本。本机体验入口单独交付，不提供公共在线服务。
- **Windows 端是否另起业务 Server，哪些决策发生了变化**　[运行位置、旧门户与候选差异、Issue #17 至 M3 的逐项对照](runtime-and-scope.md) · [实际 ZIP 文件清单](evidence/windows-contents.json) · [M3 既有摘录](evidence/m3-excerpt.md)
- **CR-017 三条路线到底测了什么**　[脚本与对照方法](experiments.md) · [30 轮聚合](evidence/single-plan.json) · [分角色差分](evidence/cr017-service-roles.json) · [本人六轮差分](evidence/personal-pairs.json) · [合成验收器](evidence/runner-fake.json)
- **894 次请求与 66.4 秒能否代表同一轮**　[历史 HTTP 分项与时间](evidence/m2-http-aggregates.json) · [采样代码摘录](evidence/historical-sampling.md) · [1、12、128 计划结构](evidence/plan-fanout.json)。不同来源没有共同请求标识。
- **候选效果和证据上限**　[隔离原生角色](evidence/rc1-native-roles.json) · [管理服务分段](evidence/rc1-management-timing.json) · [浏览器计时](evidence/rc1-browser-timing.json) · [Windows 启动](evidence/rc2-startup.txt) · [隔离切月](evidence/rc2-lab.txt) · [已授权的单次本人读取摘要](evidence/rc2-owner-receipt.json) · [历史本地工程结果](evidence/rc2-engineering.txt) · [本次 GitHub 结果](evidence/ci.md)

本页与取证索引只用于查证现状。没有重新登录生产。C1 继续在原有范围自然运行，M1 暂不部署，D/D1 保留独立门禁。人员权限、业务写入、通知范围与 2.0 均未变更。
