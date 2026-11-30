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
| `story.submitReview` | 人工从 `GET v2/story/submitReview` 的原生范围、活动账号和本需求许可职责的交集选择一名审核人。存在唯一可信默认时可以省略账号。派发前再次核对草稿、版本、模块、无孪生及审核人资格。POST 只提交一名审核人。回读原指派、版本、正文和所选审核人，核对操作者新增的送审记录。 |
| `story.change` | 读取同一需求原生变更表单，校验版本、`lastEditedDate`、独立无孪生及原有审核配置。用原生“暂不提交”状态 `changing` 保存变更，保留标题颜色、审核人与正文角色页脚，拒绝新增提及。回读版本恰加一、需求状态和当前操作人的 `Changed` 历史。 |
| `story.review` | 读取原生 `GET v2/story/review` 表单。只有唯一待审人本人可选择「通过」或「有待明确」并填写意见，派发时保留原指派、优先级和估算。通过回读 `active`，有待明确按变更事实回读 `draft` 或 `changing`，同时核对本人新动作和版本。存在孪生、父子联动、实际审核日期必填或缺少原生字段时回退禅道。退回会撤回已保存版本，拒绝可能关闭需求或触发重复关系，均保留原生处理。 |
| `story.reopen` | `POST v2/story/activate`，重开须先关闭已核实的目标需求，回读原生状态和动作。 |
| `requirement.linkStory` | `POST v2/requirement/linkStory`，普通写入仍阻断，离线模拟双向关系。既有 #29 配方要求产品内预先准备的测试 UR。 |
| `story.unlinkStory`、`requirement.unlinkStory` | 仅解除已存在且两端都有维护权限的同产品一条边。源码确认原生移除候选为 `POST v2/story/linkStory?storyID={sr}&type=remove&linkedStoryID={sr2}` 和 `POST v2/requirement/linkStory?storyID={ur}&type=remove&linkedStoryID={sr}`。以两端显式关系字段和关系详情回读匹配预览结果，任一端读缺或其他边变化不确认。 |
| `task.create.subtask` | `POST v2/task/batchCreate`，提交单层叶子列 `level:[0]`、`isParent:[0]`，从详情和执行列表验证恰好新增一条。 |
| `task.edit`、`task.assign` | `PUT v1/tasks/{id}`、`POST v2/task/assignTo?executionID={execution}&taskID={id}`。回读计划字段和单一负责人，改派对象须属于该执行团队。 |
| `task.start`、`task.restart` | `POST v1/tasks/{id}/start`、`POST v1/tasks/{id}/restart`。实际开始来自本人确认或原生回读，已耗与正数剩余须与当前任务一致。 |
| `task.pause/cancel/activate` | `POST v2/task/{action}?taskID={id}`。检查原生状态及事实字段，激活传入恢复状态、已读回的正数剩余及指定负责人。 |
| `task.comment` | `POST v2/action/comment?objectType=task`，需读到对应评论动作。 |
| `task.recordEffort` | `POST v1/tasks/{id}/estimate` 接收日期、消耗、正数剩余、工作内容的单行列式表单。相同路径的 `GET` 返回 `effort` 明细。 |
| `task.finish` | 专项人工 `POST v1/tasks/{id}/finish` 接收实际开始、实际完成与本次耗时，回读完成状态与新增工时。 |

正式变更的原生表单与“暂不提交”分支来自固定的 22.6 源码。当前版本缺少合法审核人配置时，专项跳过正式变更。实际实例的变更状态、版本及审核拒绝后的关闭语义仍待核定。 [原生保存选项](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/js/common.ui.js#L1-L16) · [原生变更验证](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/zen.php#L1364-L1411) · [变更及关联写入行为](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/model.php#L817-L870)

审核分支按固定源码的原生候选、必填字段和状态变更约束执行。 [22.6 送审表单](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/control.php#L872-L917) · [22.6 原生审核结论](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/model.php#L4822-L4864)

任务路由及表单依据固定版本 22.6 原厂源码，实际实例的权限、动作响应及脱敏回读仍需通过获准的 #29 专项取证。[22.6 API 路由](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/config/apiv1.php#L96-L109)
