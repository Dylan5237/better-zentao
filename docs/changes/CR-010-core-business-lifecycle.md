# CR-010 better-zentao 2.0 基础业务生命周期能力补全与分层权限治理

> 关联专项 Issue：[#12](https://github.com/Dylan5237/better-zentao/issues/12)（`CORE BUSINESS COMPLETION AUTHORIZED`）
> 关联前序交付：[#11](https://github.com/Dylan5237/better-zentao/pull/11)（`0d19d4d00b91b18c342f91cf7128f0ae14c20b61` UAT 基线）、[#10](https://github.com/Dylan5237/better-zentao/pull/10)（`main@5ccab91` 分页与 DS 范围修复）
> 审计依据：[能力完整性专项审计报告](capability-completeness-audit.md)
> 架构基准：[CR-009 2.0 架构基线与原位协作](CR-009-platform-2.0-baseline.md)（严格沿用现有七个架构边界，不重做四步向导或 M1）
> 编制日期：2026-11-30

---

## 1. 六步需求卡片（docs/11 §2）

| 步骤 | 内容 |
| --- | --- |
| ① 意图 | 在保持 2.0 Product RC（`0d19d4d`）与 Server 1.0 隔离边界不退化的前提下，连续完成原 Batch 1、Batch 2A、Batch 2B 全范围核心业务生命周期建设：补齐需求创建自动挂接 L3、需求常规编辑/正式变更/审核/合法状态流转/日常指派/备注/关联/关闭、任务详情/编辑/改派/排期/执行状态流转/L4 子任务/人工工时登记，以及对应的分层对象级权限治理、Meridian 人工闭环 UI 与 AI 原位协作扩展。 |
| ② 口径 | 100% 沿用 `docs/03`（N01–N17）与 `docs/04` 业务口径：禅道原生状态（`draft/reviewing/active/changing/closed`）、研发阶段与业务推导进展严格分离；禁止任意 `status` patch；统计只计叶子任务、需求先去重；当前维护人与对象归属必须来自可信来源（`story_roles`、团队/模块配置、`openedBy` 等），不得仅信需求正文自填标签或客户端声称角色，未知或证据缺失一律 **fail-closed**。 |
| ③ 数据 | 业务事实源仍为禅道 22.6 API（原始响应严禁出 `src/api/`，所有 DTO 经 `src/core/dto/*` zod 白名单投影）；本地 SQLite 继续仅承载操作计划/回执、角色/阶段要求/豁免补充记录与隔离缓存。同步吸收 `#10` 的 `query_stories` 分页、有界并发及 DS 用户需求范围 fail-closed 修复。 |
| ④ 规则 | 保留全部既有 13 条不变量与红线 1–10：（1）`story.create.plan` 保持 `unverified`，采用已验证 `story.edit(plan)` 依赖串联；（2）已获对象 ID 永不重建，恢复与重放只处理未完成且可安全继续步骤；（3）`task.finish` 保持 `disabled`，`story.delete` 保持 `cli-only`，`bug.create` 保持 `disabled`；（4）事实性字段（评审结论、实际开始/完成时间、实际工时等）只能由有权人类明确输入或来自可信禅道记录，AI 渠道永禁编造或确认；（5）普通评论严禁携带 `[bzt:` 结构化前缀伪造元数据/豁免（保持 D-204）；（6）未验证能力实际禅道执行路径强制能力门禁拦截，绝不以离线替身冒充真实验证。 |
| ⑤ 能力 | 外部 MCP 工具总数保持 **19 / 20**（ADR-29）：不把无关编辑/审核/任务操作塞进 `set_story_meta`，也不制造任意万能写工具。已有 MCP 工具在原语义内做严格扩展；新增需求与任务生命周期动作定义为独立内部业务能力契约（`src/contracts/lifecycle/`）与领域服务（`src/services/story-lifecycle.ts`、`src/services/task-lifecycle.ts`），经 `CapabilityRuntime` + `BusinessProvider` + `OperationExecutor` 贯通 Web GUI 与受控 AI 原位协作。 |
| ⑥ 验收 | 离线全量门禁（`lint`、`typecheck`、`build`、全仓 Vitest 与 `operation.ts` 95%/90% 覆盖率、`M1-BASE-01` 零 `src/api` 传递依赖）、`fake-zentao` 与 `MemoryBusinessProvider` 同契约测试（写入五态/乐观锁/部分成功/unknown/恢复/防重/越权反例）、真实生产前端合成浏览器体验验收（8 角色、含 AI 与无 AI 路径），以及在所有者明确批准范围内的 `#29` 受控实境探查与脱敏证据。 |

---

## 2. 能力与接口验证状态矩阵

> 严守红线 5：未在产品 `#29` 通过回读验证的能力一律标为 `unverified`，常规禁用能力标为 `disabled`，仅 CLI 能力标为 `cli-only`。未验证与禁用能力在真实禅道执行入口一律拦截，UI 明确标示待验证/禁用状态与手工回退指引。

| 业务域 | 内部/外部能力 | 禅道能力 ID | 离线/初始状态 | 写入级别 | 关键前置、回读与降级边界 |
| --- | --- | --- | --- | --- | --- |
| **B1-A 创建挂 L3** | `create_story` / `import_stories` 串联 | `story.create` + `story.edit(plan)` | **verified**（组合） | W2（服务端重算） | `story.create.plan` 保持 `unverified`；挂接前校验目标需求与计划同产品且未删除/关闭；挂接后回读 `plan` 且确认 `spec`/`keywords` 未被覆盖；已获 ID 永不重建，部分失败支持安全恢复或手工挂接。 |
| **B1-B 需求指派** | `assign_story` | `story.assign` | **verified** | W1/W2 | 拒绝 `closed` 需求；DS 限本人可信维护范围；N05 校验草稿/评审中不得直接指派给纯研发接收人（应走 `handoff_story`）；授权人员选择器（支持中文姓名/账号及重名区分）；派发前重验对象与角色。 |
| **B1-B 需求关闭** | `close_stories` | `story.close`、`story.close.<reason>`、`task.close` | `cancel` 与 `task.close` **verified**。其余需求关闭原因 `unverified` | W2 | `cleanup` 仅限 RM。需求关闭按 DS 本人维护 / DM 设计组受管 / RM 研发受管校验。按完成关闭须已脱离草稿，完整取到叶子任务且无未完成叶子。取消类关闭须说明业务原因。真实未验证原因仅给禅道手工回退。 |
| **B1-C 元信息与评论** | `set_story_meta` / `story_comment` | `story.edit(keywords)` + `story.comment` | **verified** | W1/W2 | `version` 合并保留原非版本关键词并回读；`stageRequirements` 保留 D-204 审批人校验；R13 豁免仅 PM；`roles` 禁自我扩权；普通评论严禁 `[bzt:` 伪造前缀。 |
| **B1-C DM 风险扫描** | `scan_workflow_risks` | 只读 | **verified** | W0 | DM 限定本人受管模块/设计组范围（绝非全量巡检）；缺少可信模块/团队映射时 fail-closed 回退 `mine: true`。 |
| **B1-C DS 批量提需** | `import_stories` | `story.create` + `story.edit(plan)` | **verified** | W2 | DS 仅允许 `source.kind === "table"`（集中端全面禁止 `file` 读服务器本地文件）；逐行执行与 `create_story` 等价的职责字段授权，不继承 DM 管理权限。 |
| **2A 常规字段编辑** | `story_edit` | `story.edit` / `story.edit.fields` | `plan/keywords` **verified**；其他字段 `unverified` | W2 | 仅修改 `plan`/`version` 走已验证 `story.edit`；修改 `title`/`pri`/`module`/`category` 走 `story.edit.fields` 门禁，禁止修改 `spec` 或任意 `status`。 |
| **2A 正式正文变更** | `story_change` | `story.change` | `unverified` | W2 | 局部更新 `background/scope/notInScope/designRef` 并保留 `[bzt:v1 ...]` 页脚。原生“暂不提交”保存为 `changing`，保留既有审核人和标题颜色。实际表单配置、版本递增及变更历史须在 #29 核定。 |
| **2A 草稿送审** | `story_submit_review` | `story.submitReview` | `unverified` | W2 | 仅设计主管在受管范围发起，从草稿进入评审是离线候选。预览仅接收需求编号，审核流程、人员要求和动作历史须在 #29 核定。 |
| **2A 需求审核** | `story_review` | `story.review` | `unverified` | W2 | 审核结论（`pass/revert/clarify/reject`）与意见为事实性字段，**严禁 AI 编造或代确认**；有权角色只能在原生待审状态（`reviewing`）记录结论。结论适用版本、可用审核人及关闭语义须实测。 |
| **2A 状态流转** | `story_transition` | `story.activate` / `story.reopen` | `activate` **verified**；`reopen` `unverified` | W2 | 草稿激活走已验证 `story.activate`；关闭后重开走 `story.reopen` 门禁；严格按状态机校验合法前置状态。 |
| **2A 需求关联** | `story_link` | `story.linkStory` / `requirement.linkStory` | SR↔SR **verified**；UR↔SR `unverified` | W2 | SR↔SR 走已验证双向回读；UR↔SR 保持能力门禁直至确认专用测试 UR 并完成 `#29` 实测。 |
| **2A 解除需求关联** | `story_unlink` | `story.unlinkStory` / `requirement.unlinkStory` | `unverified` | W2 | 人工只选择同产品两端均有权限且已存在的具体边。派发前复核两端，回读双方边均消失、其余边均保留。 |
| **2B 单条常规任务创建** | `task_create` | `task.create` | 单级创建 **verified**。本次扩展的计划字段回读已通过合成验收，22.6 实例结果以回执为准 | W2 | DM 在受管设计范围、DS 在本人维护范围创建设计阶段任务，RM 在受管研发范围创建任务。从已激活需求及其关联执行选择，按执行团队和职责收窄人员。使用编号和实际字段回读核对创建结果。 |
| **2B 任务详情** | `get_task_detail` | 只读（`GET v1/tasks/{id}`） | **verified** | W0 | 返回任务详情、父子关系/L4 子任务、预估/已耗/剩余工时及不可信动作历史。 |
| **2B 任务编辑/改派** | `task_edit` / `task_assign` | `task.edit` / `task.assign` | `unverified` | W2 | 强制 N08 单负责人、日期合法顺序、禁止在编辑中写入 `consumed/realStarted/finishedDate`；`reschedule_story(moveTasks=true)` 在 `task.edit` 未验时保持 `MANUAL_TASK_RESCHEDULE` 提示。 |
| **2B 任务状态流转** | `task_transition` | `task.start` / `pause` / `restart` / `cancel` / `activate` / `close` / `finish` | `close` **verified**；`finish` **disabled**；其余 `unverified` | W2 / W3(`finish`) | 纯领域状态机校验合法迁移；`task.finish` 保持常规 `disabled`（ADR-30）；关闭只关不删。 |
| **2B L4 子任务** | `decompose_stories(subtasks)` / `task_create_subtasks` | `task.create.subtask` | `unverified` | W2 | RD 限本人负责父任务，RM 限本团队执行；N08 一人一子任务；未通过 `#29` 双向父子回读验证前保持门禁与禅道手工链接回退。 |
| **2B 人工工时登记** | `task_record_effort` | `task.recordEffort` | `unverified`（人工 CLI 专项待实测） | W3 / CLI | 依照工具契约，日期、耗时、剩余工时和工作内容须由有权人亲自输入并确认。Web 与 AI 保留渠道门禁。人工入口的实际可用范围以 #29 实测及 ADR-30 的评审决定为准。 |
| **只读依赖** | Release 读取 | `release.read` | `unverified` | W0 | `#29` 实测 Release 列表为空，非空结构待后续有效样本验证，继续回退配置发布日历。 |

---

## 3. 分层角色 × 对象 × 字段 × 状态权限矩阵（8 类角色）

| 角色 | 提需（含 L3 挂接） | 需求流转与维护 | 需求元信息与评论 | 任务与风险 |
| --- | --- | --- | --- | --- |
| **FB** | 常规四步 + 极简路径（仅 `standard`） | 无指派/移交/关闭 | 仅本人提出/反馈需求的普通评论（禁 `[bzt:` 前缀） | 仅本人相关读取 |
| **PM** | 常规四步（`standard`） | 审核/重开/常规字段编辑（非越权替代设计维护） | **唯一 R13 豁免批准权**；版本标签、阶段要求、角色调整、普通评论 | 全管理只读视图、全范围风险扫描 |
| **PJ** | 常规四步（`standard`） | 仅合法协作备注与只读追踪 | 普通评论（规范催办，禁 `[bzt:` 伪造） | 团队/排期/风险/管理只读视图 |
| **DM** | 全场景（`standard/pair/crossModule/backfilled`）+ 表格批量 | 受管设计范围指派、移交、常规编辑/变更/审核、关闭（仅 `story`，禁 `cleanup`） | 受管范围版本标签、阶段要求、设计组维护人调整、普通评论；禁批 R13 | 设计类拆解、设计任务编辑/改派/状态、**受管模块/设计组风险扫描**（缺映射回退 `mine`） |
| **DS** | 全场景 + **表格批量**（禁 `file`，逐行等价单条权限） | 本人可信维护范围指派（遵循 N05）、移交、编辑/变更、关闭（仅 `story`，禁 `cleanup`） | 本人可信维护范围版本标签、阶段要求、普通评论；禁自写 `roles` 扩权、禁批 R13 | 设计类拆解、本人设计/验收任务维护、本人范围风险扫描；用户需求查询严格限指派给本人（`#10`） |
| **RM** | 常规四步（`standard`） | 研发受管范围指派、挪月、常规编辑、关闭（`story` + `cleanup`） | 受管范围版本标签、阶段要求、研发接收人调整、普通评论；禁批 R13 | 研发/补阶段/L4 拆解、团队任务编辑/改派/排期/状态/关闭、团队排期与风险 |
| **RD** | 常规 + `crossModule` + `backfilled`（禁 `pair`） | 只读进展与实现范围 | 本人关联/指派需求普通评论 | 本人父任务 L4 子任务（门禁保护）、本人任务编辑/执行状态/人工工时（门禁保护）、本人风险与排期 |
| **QA** | 常规四步（`standard`） | 只读进展与测试范围 | 本人关联/指派需求普通评论 | 本人测试任务编辑/执行状态/人工工时（门禁保护）、版本门禁只读、本人风险与排期 |

---

## 4. 七层垂直切片映射（沿用 CR-009 §3）

1. **双视图前端（`web/`）**：复用 Meridian 设计规范（`docs/design/meridian-forms.md`），在需求详情抽屉、任务详情抽屉、提需求四步向导与工作台列表补全确定性操作入口、统一授权人员选择器（中文姓名+账号搜索与重名消歧）、版本与动作历史时间线、L3 挂接预览/回执区分及未验证/禁用能力诚实提示；关闭 AI 时 100% 可用。
2. **入口适配（`src/adapters/`、`src/services/portal.ts`、`src/services/server-runtime.ts`）**：集中端与本地端共用同一内部生命周期路由、CSRF/会话/在途撤权校验与只读拦截；MCP 维持 19 工具不变。
3. **AI 原位编排（`src/services/ai/`）**：扩展 `CopilotService` / `copilot-contracts.ts` / `IntentRouter` 覆盖新增业务表单与高频意图，强化事实性字段禁令与 `[bzt:` 前缀拦截，严守 `channel="ai"` 永禁确认。
4. **统一业务能力（`src/services/capability-runtime.ts`、`src/services/portal-policy.ts`）**：统一职责×对象×字段×状态授权与派发前在途重验，消除仅改 `rolePages` 的表面放行。
5. **业务内核（`src/domain/`、`src/rules/`、`src/services/`）**：新增零 I/O 状态机 `story-lifecycle.ts`、`task-lifecycle.ts` 与保留 `[bzt:v1]` 标签的 `updateStoryHtmlSpec`；新增 `StoryLifecycleService`、`TaskLifecycleService` 并强化 `IntakeService`、`FlowService`、`RiskService`、`OperationExecutor`。
6. **底座契约（`src/services/ports/`）**：扩展 `BusinessProvider` 与 `OperationGateway` 覆盖需求与任务完整生命周期读写；保持零 `src/api/*` 传递依赖（`M1-BASE-01`）。
7. **可替换适配器（`src/api/`、`src/services/providers/`、`src/services/zentao-gateway.ts`）**：`ZentaoBusinessProvider`（强制 `assertCapabilityExecutable`）与 `MemoryBusinessProvider`（零禅道依赖同契约双跑）同步落地；离线补齐 `#29` 探查配方（`probe-write.ts`）。

---

## 5. `#29` 实境探查治理与剩余边界

- **唯一写入协调人**：仅由总控（Antigravity）在离线全量门禁通过后按单台账顺序执行，其他 Agent 严格离线零实写。
- **对象与配额**：仅限已绑定禅道 22.6 实例、产品 `#29`、模块 `564`、开放计划 `771`、专用项目 `314` 下执行 `315`；全团队累计最多创建 **4 条 SR、6 条任务（含 L4）**；收尾**只关不删**。
- **跳项与人工边界**：
  - `release.read`：`#29` 发布列表实测为空，非空结构保持 `unverified`。
  - `requirement.linkStory`：项目所有者已确认产品 #29 的专用测试 UR。探查只关联这条指定 UR 和本轮新建的 SR，记录双方原关系，解除本轮新增关系后再从双方回读。实际结果以本次探查回执为准。
  - 原厂 22.6 源码确认了送审和解除的原生方法。送审限本轮无孪生对象的草稿，操作者选择并确认本轮专用测试审核人。SR↔SR 与 UR↔SR 解除分别在 `story/linkStory` 与 `requirement/linkStory` 的 `type=remove` 分支，只移除本轮确认新增的一条边。常规运行时须等待 #29 脱敏回读证据。[原厂 22.6 控制器](https://github.com/easysoft/zentaopms/blob/9468f64b0f2e9f22fb4fb51b0e63f598c09bb641/module/story/control.php)
  - 人工完成（`task.finish`）、人工工时（`task.recordEffort`）与审核结论（`story.review`）：涉及真实操作者事实输入与确认，严禁 Agent 代填或代确认；无本人输入时跳过并如实列为剩余边界，常规 `task.finish` 禁用策略不自动解除。
