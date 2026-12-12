# 冻结提交的 GitHub Actions 结果

[接管目录](../README.md) · [草稿 PR #28](https://github.com/Dylan5237/better-zentao/pull/28) · [既有 Windows 本地回执](rc2-engineering.txt)

2026-12-12，读取首次触发的作业状态与失败日志。每格链接到对应作业，未触发重跑或提交修复。以下两个产品工作流是同一候选的两次自动触发，不能合计为更多平台覆盖。

| 事件 | Ubuntu 24.11.0 | Ubuntu 24.x | Windows 24.11.0 | Windows 24.x | Linux 归档 |
| --- | --- | --- | --- | --- | --- |
| [#28　pull_request](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496) | [失败](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496/job/150565840343) | [失败](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496/job/150565840411) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496/job/150565840359) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496/job/150565840355) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953444496/job/150565840051) |
| [产品分支　push](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726) | [失败](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726/job/150565710104) | [失败](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726/job/150565710280) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726/job/150565710273) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726/job/150565710147) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407726/job/150565709768) |
| [研究分支　push](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684/job/150565709611) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684/job/150565709389) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684/job/150565709517) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684/job/150565709497) | [通过](https://github.com/Dylan5237/better-zentao/actions/runs/48953407684/job/150565709596) |

表头版本为 Node.js 版本。产品头提交 `2499739e7b18711751e2c56a39b32ae5f8d90df3`，研究头提交 `2b6075e365d23670dd81513e8e6b90b4a7a51b55`。归档校验不会发布或部署产品。

## 两类触发中的四次相同失败

- [测试用例](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/test/adapters/server-isolation-lifecycle.test.ts#L541-L570) `SRV-LIFE-02 /user 复核 timeout 时拒绝当前读取但保留会话`。合成上游对单对象返回 401，再让本人复核超时。预期本次读取被拒绝、无正文、原会话可用，恢复后重新查询成功且不重新登录。
- [模拟上游](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/test/helpers/server-fixture.ts#L209-L224) 等待取消信号，用例指定上游超时 1,000 ms。[回环请求帮助函数](https://github.com/Dylan5237/better-zentao/blob/2499739e7b18711751e2c56a39b32ae5f8d90df3/test/helpers/server-fixture.ts#L580-L598) 在 Windows 配置 30,000 ms，其他平台为 3,500 ms。[原 M2 文件](https://github.com/Dylan5237/better-zentao/blob/95ad3b6c20a6edcbbf2cadfe93522dfb3243cbdf/test/helpers/server-fixture.ts) 已有相同阈值。产生的错误为 `回环测试请求超时。`，指向帮助函数第 591 行。
- PR 的两个 Ubuntu 用例分别记录 3,564、3,536 ms。分支推送对应 3,582、3,550 ms。四个作业均为 141 个测试文件通过、1 个失败，3,029 项通过、1 项失败、9 项跳过。两个 PR Windows 作业同用例分别记录 4,320、4,316 ms，均完成 142 个文件、3,040 项测试。

日志证明回环测试在 Ubuntu 的时限内未完成。整条用例耗时与回环套接字超时是不同指标。当前资料未确定是上游重试、额外复核、调度还是其他原因。不能据此认定真实权限绕过、自动把错误归为偶发，或将 Windows 通过视作跨平台通过。**保留候选，工程门禁未通过。**
