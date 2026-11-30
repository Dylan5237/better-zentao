# CR-010 · Issue #12 Track B：需求与任务生命周期底座

| 六步 | 边界                                                                                                                                                                         |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 意图 | DM/DS 按归属维护研发需求，PM 做计划与版本治理；RM 管理团队任务，RD 管理本人任务与受控拆分，FB 仅评论本人反馈/提出的需求。                                                    |
| 口径 | 原生状态、研发阶段、推导进展分别表达（04 §3–4）。评审结论、人工工时是事实，不从名称、当前时间或 AI 推断。                                                                    |
| 数据 | v1 任务详情与 v2 需求详情经白名单投影；候选写端点只在 #29 离线夹具中验证配方，注册状态仍为 `unverified`。                                                                    |
| 规则 | N03 保留范围与原角色页脚，N04 保留其他关键词并区分原生版本号，N05 激活配套指派，N08 单负责人且限制 L4，N14 只关不删。                                                        |
| 能力 | 独立内部契约，不增加 MCP 工具或扩展 `set_story_meta`。复用写执行器；常规内部写至少 W2，人工工时在验证前阻断、以后仍仅人工 CLI（05 §5.2 / ADR-08），任务完成保持禁用。        |
| 验收 | B-01 状态表/字段白名单/角色页脚；B-02 角色与对象越权零写入；B-03 双底座预览→人工确认→回读、未知不重发；B-04 #29 固定范围与只关闭清理；保留 M1-BASE-01、19 工具和覆盖率门槛。 |

## #29 候选配方

所有新增能力保持 `unverified`，下表是离线模拟的候选而非 22.6 实测。未运行真实探查，不新增实采夹具。`story.create.plan`、`requirement.linkStory`、`release.read` 原状态不变。

| 候选 | 端点与关键回读 |
| --- | --- |
| `story.edit.fields` | `PUT v1/stories/{id}`，校验标题、优先级、模块、类别；模块变更还需单独验证跨模块载荷。 |
| `story.submitReview` | 由受管设计主管在人工作业入口选择草稿。Memory 按候选流程从 `draft` 进入 `reviewing`，为操作者生成一条送审记录并保留原指派。真实 22.6 端点、审核人必填规则与动作历史待实测。 |
| `story.change`、`story.review`、`story.reopen` | `POST v2/story/change`、`review`、`activate`，校验保留原页脚、原生版本、状态和明确审核记录。 |
| `requirement.linkStory` | `POST v2/requirement/linkStory`，普通写入仍阻断，离线模拟双向关系。既有 #29 配方要求产品内预先准备的测试 UR。 |
| `story.unlinkStory`、`requirement.unlinkStory` | 仅解除已存在且两端都有维护权限的同产品一条边。UR↔SR 目前只有清理候选 `POST v2/requirement/unlinkStory?storyID={ur}&linkedStoryID={sr}&confirm=yes`，SR↔SR 原生请求待核定。以两端显式关系字段和关系详情回读匹配预览结果，任一端读缺或其他边变化不确认。 |
| `task.create.subtask` | `POST v2/task/batchCreate`，校验新增 ID 和父、需求、执行、指派及日期；不能使用已验证的单级创建代替。 |
| `task.edit`、`task.assign` | `PUT v1/tasks/{id}`、`POST v2/task/assignTo`；回读计划字段和单一负责人。移动迭代需另行确认目标执行归属和团队。 |
| `task.start/pause/restart/cancel/activate` | `POST v2/task/{action}`，仅检查原生流转，不填写真实时间或工时。 |
| `task.comment` | `POST v2/action/comment?objectType=task`，需读到对应评论动作。 |
| `task.recordEffort` | `POST v2/task/recordEstimate` 候选，验证日期、人员、消耗、剩余的明细回读；通用探查命令因无人工事实输入返回 `not_executed`。 |

未决：真实 `story.change/review` 状态归约、审核结论字段/拒绝后的关闭语义、`task.start` 可能的必填项、`task.activate` 的恢复状态和工时明细结构，须再从授权的 #29 脱敏回读核定。现有约束避免以候选写法代填或误报已验证。
