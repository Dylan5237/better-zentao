# better-zentao 2.0 基础业务能力完整性专项审计报告（只读审计）

> **审计基准**：`feat/bzt-2.0-rc` @ 0ac9525eac3e0a360cf1a5339f5c2bc5012dd966（CR-009 2.0 Product RC 基线，19 个 MCP 工具，18 项能力注册，8 类角色）。
> **审计原则**：100% 基于源码与文档事实；只读不修改业务代码；严格区分四态（能力缺失 / 授权遗漏 / 接口未验证 / 主动禁用与红线受控）；严守红线 1–10、CR-009 七层模块化单体架构与工具总数上限 20 的约束，不影响 1.0 试用线，不执行未经授权的真实接口写入。

---

## 评审范围与已确认的产品决策

本报告保留原审计的对象盘点、矩阵及三批候选路线，反映上述提交的源码、仓库内记录的接口实测和契约测试。当前交接为 **CAPABILITY AUDIT / REVIEW REQUESTED**。角色目标列、批次和第 20 个工具均供评审。本报告没有进行新的禅道接口探查。

1. **八类角色均可常规提需。** FB、PM、PJ、DM、DS、RM、RD、QA（含 QA_LEAD）通过当前职责进入同一个正式四步向导，使用同一创建契约。基准提交中 PM、PJ、RM、QA 的创建授权缺失，FB 仅有简化路径。FB 保留简化反馈，RD 保留补录。对象可见性、字段和特殊场景授权、后续审核/指派/激活/移交/拆解/关闭均独立判定。人工和 AI 使用相同目录、草稿和权限，最终确认由人执行。
2. **全局交互遵循自动带出优先、选择优先、自由填写最后。** 状态维护人、研发接收人、默认指派与 L3 计划依上下文和规则解析，展示来源，允许范围内可调整。可枚举的实体和操作使用授权候选，人员支持中文姓名及账号检索、提交稳定标识。上游变更时重验下游，重名时由用户选择，加载失败可重试。人工输入和 AI 建议接受相同校验。标题、背景、范围、验收标准和原因保留自由表达。此原则适用于后续每个垂直切片。

## 执行摘要

当前 `better-zentao 2.0` 已在「需求受理 → 移交 → 阶段拆解 → 进度追踪 → 风险扫描 → 挪月/关闭」主干链路上跑通了高可靠的两段式写入与 2.0 底座解耦切片，但对照禅道 22.6 原生对象模型、团队协作规范（`docs/03` N01–N17）及 43 条用户故事（`docs/02`），作为面向全团队日常协作的「人类主导、AI 原生」平台，存在 **四类结构性缺口**：

1. **高价值「授权遗漏」立即可修（无需新禅道接口）**：底层服务已完整实现，但 `src/services/portal-policy.ts`、`web/write-views.js` 与 `src/services/ai/copilot-contracts.ts` 收窄过严：
   - **DS / DM 无法关闭自己维护的需求**（`close_stories` 仅开放给 `RM`，违背 `docs/02` US-DS-07 与 `docs/03` N14）；
   - **DS 无法执行 `assign_story`**（仅开放给 `DM` / `RM`，违背 `docs/03` N05）；
   - **`set_story_meta` 被硬编码锁死为「仅 PM + 仅 R13 豁免」**（`portal-policy.ts:214-225`、`write-views.js:344-347`），导致底层 `FlowService.setStoryMeta` 已实现的 `stageRequirements`、`roles`、`version`、非 R13 `waiver` 在门户与 AI 中全部不可达；
   - **AI 原位协作与意图路由覆盖面偏窄**：`intent-router.ts` 仅支持 4 个意图、`copilot-contracts.ts:25-30` 仅支持 4 个表单工具（缺 `decompose_stories` / `close_stories` / `set_story_meta` / `import_stories`）。
2. **已验证能力未闭环串联**：`story.edit` 已在 22.6 验证可修改 `plan`（`capabilities.ts:38-42`、`story-write.ts:38-44`），但 `IntakeService` 因 `story.create.plan` 为 `unverified` 仅输出手工挂计划警告（`intake.ts:580-586`），未自动编排「`story.create` → `story.edit(plan)`」两步串联（需同步评估单条 W1→W2 契约影响）。
3. **4 项关键「接口未验证」阻塞高频场景**：`requirement.linkStory`（UR↔SR 原生关联）、`task.create` 的 L4 子任务（`v2/task/batchCreate` 实测返回 200 `fail`）、`release.read`（仅实测空列表）、以及需求正文 `spec` 编辑（`story/change`，当前 `set_story_meta(scope)` 直接抛 `CAPABILITY_UNVERIFIED`）。
4. **核心业务对象「能力缺失」集中在中游执行与上游治理**：
   - **任务（Task）**缺少编辑（改名/截止日/预估工时/所属迭代，导致 `reschedule_story(moveTasks=true)` 仅发警告 `MANUAL_TASK_RESCHEDULE`）、改派、暂停/取消/激活与评论；
   - **用户需求（UR）**仅只读，无创建/编辑/关闭/评审；
   - **研发需求（SR）**无标题/优先级/模块/正文/验收标准编辑、无独立评审（review）、无独立评论入口；
   - **缺陷（Bug）**仅产品/项目只读列表，无详情查询、无受控创建（当前 `bug.create` 主动禁用）、无确认/指派/解决/关闭/激活；
   - **计划（L2/L3）、执行/迭代（Execution）、发布/版本（Release/Build）**全量仅只读，无受控创建/编辑/关闭与关联操作；
   - **工时日志（Effort）、附件（File）、独立通用评论**缺失只读视图或受控写入口。

---

## 一、核心业务对象生命周期缺口盘点

> 四态定义：**能力缺失**（未实现） · **授权遗漏**（底层已实现但策略/UI/AI 未开放） · **接口未验证**（`unverified`，须在 #29 通过 `bzt probe write` 验证） · **主动禁用 / 红线受控**（`disabled` / `cli-only` / 红线 3·4·5，严禁擅自解除安全限制）。

1. **用户需求（UR）与研发需求（SR）**：
   - 授权遗漏：`DS`/`DM` 缺少 `close_stories(mode=story)`；`DS` 缺少 `assign_story`；`PM`/`DM`/`DS`/`RM` 的 `set_story_meta` 被锁死为仅 PM + R13；`create_story` 未串联已验证 `story.edit(plan)`。
   - 接口未验证：`requirement.linkStory`、`story.create.plan`、`story/change`（正文/范围变更）。
   - 能力缺失：SR 常规字段编辑、SR 评审（review）与关闭后激活、UR 写入全生命周期。
   - 主动禁用/红线受控：`story.delete`（W3，`cli-only`）、事实性字段（如 `backfilled.actualStartedAt`）禁 AI 编造。
2. **任务（Task / Subtask）**：
   - 授权遗漏：`RD` 缺少 `decompose_stories(template=subtasks)`；`decompose_stories` 未进 AI 表单白名单。
   - 接口未验证：L4 子任务写入端点（`v2/task/batchCreate` 实测 `fail`）。
   - 能力缺失：`task.edit`（阻塞 `reschedule_story(moveTasks=true)`）、`task.assign`、`task.start/pause/restart/cancel/activate`、独立任务详情查询。
   - 主动禁用/红线受控：`task.finish`（`disabled`，事实性字段禁止代填）、`task.delete`（N14 只关不删）、多人任务（N08 禁止）。
3. **计划（Plan L1/L2/L3）**：仅只读；缺失 L2/L3 计划创建/编辑/关闭、计划批量关联/解绑需求。
4. **执行 / 迭代（Execution）**：仅只读 + `story.linkExecution`；缺失月度迭代创建/编辑/启动/关闭、团队成员维护、`execution.unlinkStory`。
5. **缺陷（Bug）**：仅列表只读；`bug.create` 主动禁用（后续再评估）；缺失 `getBugDetail`、独立 Bug 检索视图及确认/指派/解决/关闭/激活/R12 补关联写能力。
6. **发布 / 版本（Release / Build）**：`release.read` 未验证（仅实测空列表）；缺失 Build 读写与 Release 创建/编辑/关联/状态变更。
7. **工时 / 日志 / 评论 / 附件 / 关联关系**：缺失独立评论工具（SR 评论入口与 Task/Bug 评论）、只读工时透明化视图、附件元数据只读与安全传输、关联解除（Unlink）；工时填报与完成时间严守红线 3 禁止代填。

---

## 二、统一能力矩阵

| 业务对象 | 生命周期操作 | 现有工具 / 能力 ID | 现状分类 | 写入级别 | 禅道 22.6 接口 / 验证状态 | 缺口说明与事实依据 |
| --- | --- | --- | --- | --- | --- | --- |
| **研发需求 (SR)** | 创建草稿并自动挂 L3 计划 | `create_story` / `story.create.plan` | 接口未验证（含编排缺口） | W1/W2 | `POST v2/stories` 忽略 `plan`；`story.edit` 已验 | `capabilities.ts:20-23`、`intake.ts:580-586` 未自动串联 `story.edit({ plan })` |
| **研发需求 (SR)** | 关联用户需求 (UR↔SR) | `create_story(requirementId)` / `requirement.linkStory` | 接口未验证 | W2 | `POST v2/requirement/linkStory` (`unverified`) | `capabilities.ts:68-71`、`intake.ts:427,433-437` 仅落本地 `source_links` |
| **研发需求 (SR)** | 常规字段/正文编辑 | `set_story_meta(scope)` / `story.edit` | 接口未验证 + 能力缺失 | W1/W2 | `PUT v1/stories/{id}` 仅验 `keywords/plan`；正文需 `v2/story/change` | `story-write.ts:38-44`、`zentao-gateway.ts:260-268`、`flow.ts:881-886` |
| **研发需求 (SR)** | 维护元数据（阶段要求/角色/版本/非 R13 豁免） | `set_story_meta` | **授权遗漏** | W1/W2 | `story.edit` + `story.comment`（均 `verified`） | `flow.ts:863-960` 已实现，但 `portal-policy.ts:35,214-225` 与 `write-views.js:344-347` 锁死仅 PM+R13 |
| **研发需求 (SR)** | 日常指派（DS） | `assign_story` | **授权遗漏** | W1/W2 | `POST v1/stories/{id}/assign` (`verified`) | `portal-policy.ts:16-24,49` 未授给 `DS` |
| **研发需求 (SR)** | 关闭需求（DS/DM） | `close_stories(mode=story)` | **授权遗漏** | W2 | `story.close` + `task.close`（均 `verified`） | `portal-policy.ts:33-87` 仅授给 `RM`，违背 US-DS-07 / N14 |
| **研发需求 (SR)** | 评审 / 关闭后重开 | 无 | 能力缺失 | W2 | 待探查（`v2/story/review` 等） | `story-write.ts` 无对应配方 |
| **研发需求 (SR)** | 删除需求 | `bzt delete` / `story.delete` | 主动禁用 / 红线受控 | W3 | `DELETE v1/stories/{id}` (`cli-only`) | `capabilities.ts:97`、`delete-story.ts:27-93`，禁进 MCP/GUI/AI |
| **用户需求 (UR)** | 创建 / 编辑 / 评审 / 关闭 | 无（仅只读） | 能力缺失 | W2 | 待探查（`v2/requirement/*`） | `src/api/requirement.ts:1-48` 仅 2 个只读方法 |
| **任务 (Task)** | L4 子任务拆解 | `decompose_stories(subtasks)` | 接口未验证 + **授权遗漏** | W2 | `v2/task/batchCreate` 实测 `fail` | `decompose.ts:265-306` 阻断；`portal-policy.ts:65-76,188-192` 未授给 `RD` |
| **任务 (Task)** | 编辑任务（改期/工时/挪迭代） | 无 | 能力缺失 | W1/W2 | 待探查（`PUT v1/tasks/{id}` / `v2/task/edit`） | `flow.ts:811-815` 挪月 `moveTasks=true` 仅输出 `MANUAL_TASK_RESCHEDULE` |
| **任务 (Task)** | 指派 / 暂停 / 恢复 / 独立取消 / 激活 | 无 | 能力缺失 | W1/W2 | `v2/task/cancel` 仅内嵌关闭；其余待探查 | `task-write.ts:134-193`、`zentao-gateway.ts:205-225` |
| **任务 (Task)** | 完成任务（含工时/完成时间） | `task.finish` | 主动禁用 / 红线受控 | W3 | `POST v1/tasks/{id}/finish` (`disabled`) | `capabilities.ts:95` 事实性字段禁止代填 |
| **计划 (Plan)** | 创建 / 编辑 / 关闭 L2·L3 计划、批量挂需求 | 无（仅只读） | 能力缺失 | W2 | 待探查（`v1/products/{id}/plans` / `v2/productplan/*`） | `src/api/plan.ts:1-61` 仅只读 |
| **执行 (Execution)** | 创建 / 编辑 / 启停迭代、成员维护、移出需求 | 无（仅只读 + `story.linkExecution`） | 能力缺失 | W2 | 待探查（`v1/projects/{id}/executions` / `v2/execution/*`） | `src/api/execution.ts:1-52` 仅只读 |
| **缺陷 (Bug)** | 详情读取与独立检索 | 无（仅列表内嵌） | 能力缺失 | W0 | `GET v1/bugs/{id}` 待补 DTO | `src/api/bug.ts:1-53` 无 `getBugDetail` |
| **缺陷 (Bug)** | 创建 Bug（强制 N11 关联） | `bug.create` | 主动禁用 / 红线受控 | W2 | `POST v1/products/{id}/bugs` (`disabled`) | `capabilities.ts:96` 后续再评估 |
| **缺陷 (Bug)** | 确认 / 指派 / 解决 / 关闭 / 激活 / 补关联 | 无 | 能力缺失 | W1/W2 | 待探查（`v1/bugs/{id}/*` / `v2/bug/*`） | R12 扫出未关联 Bug 后无法原地修复 |
| **发布 (Release/Build)** | 读取产品发布列表 | `release.read` | 接口未验证 | W0 | `GET v1/products/{id}/releases`（仅验空列表） | `capabilities.ts:91-94`、`management.ts:1081-1094` 直接跳过 |
| **发布 (Release/Build)** | 创建 / 编辑 Build 与 Release、关联对象 | 无 | 能力缺失 | W2 | 待探查 | `src/api/release.ts:1-22` 仅 1 个只读方法 |
| **评论 / 附件 / 工时** | 独立评论、附件只读/上传、工时明细 | `story.comment`（隐式） | 能力缺失 + 红线受控（代填工时） | W0/W1/W2/W3 | `v2/action/comment` 仅 `story` 已验 | 缺独立评论工具与附件/工时 DTO；工时代填严守红线 3 |
| **AI 原位与路由** | 覆盖全部已开放写工具与高频查询 | `IntentRouter` / `CopilotService` | **授权遗漏** + 能力缺失 | W0/W1/W2（禁确认） | 复用 `CapabilityRuntime(channel="ai")` | `intent-router.ts:54-59` 仅 4 意图；`copilot-contracts.ts:25-30` 仅 4 表单 |

---

## 三、目标角色权限矩阵（8 类角色）

下表八行均包含上述已确认的常规提需权。其余列描述在该共同权限之上的角色差异。

| 角色 | RC 中已实现但入口受限（调整待评审） | 合理收窄（必须维持） | 随新能力补齐的目标权限与对象级 ACL |
| --- | --- | --- | --- |
| **FB** | 无 | 读取限本人提出/反馈的需求；保留极简提需便捷入口及其字段限制 | 对本人提出/反馈的需求补充评论（对象级 ACL：`openedBy === me \|\| feedbackBy`） |
| **PM** | `set_story_meta` 放开 `stageRequirements` / `version` / 一般 `waiver` | 唯一 R13 例外批准权；全 4 计划进度视图 | 负责产品范围的 L2/L3 计划与发布单治理、UR 治理、SR 优先级/计划/版本编辑 |
| **PJ** | 无 | 不越权审批 R13 例外 | 月度迭代创建/编辑/启停、团队成员维护、需求移出执行、规范异常评论催办 |
| **DM** | 补 `close_stories(story)`、`set_story_meta`（非 R13）、`scan_workflow_risks` 按模块扫描 | `decompose_stories` 限 `design`；禁批 R13 | 本模块/设计组 SR 编辑与评审、UR↔SR 关联、设计任务改派与排期调整 |
| **DS** | 补 `assign_story`、`close_stories(story)`（限本人维护）、`set_story_meta`（限本人维护、非 R13） | `decompose_stories` 限 `design`；禁批量导入 | 本人维护 SR 的正文/范围/验收编辑、本人设计/验收任务调整、UR↔SR 关联 |
| **RM** | 补 `set_story_meta`（`stageRequirements`/`roles`/`version`） | 禁批 R13 例外 | 本团队执行下任务编辑（含挪月联动）、改派、取消/激活、L4 子任务拆解、Bug 分派 |
| **RD** | 待 L4 子任务验证后补 `decompose_stories(subtasks)`（限本人父任务） | 团队/排期限本人；`create_story` 禁双建 | 本人负责任务的排期微调、合法状态流转与评论；本人指派 Bug 的详情/确认/解决/转派 |
| **QA** | 无（按需细化 `QA_LEAD` 团队视角） | 排期/风险限本人；禁批 R13 | Bug 详情与独立检索、受控创建（经解禁与 #29 验证，强制 N11）、R12 补关联、验证关闭/激活 |

---

## 四、七层目标架构逐项映射（沿用 CR-009 模块化单体架构）

1. **接口适配与脱敏 DTO（`src/api/` + `src/core/dto/`）**：新增 `story.change`、`requirement-write.ts`、`task-write.ts` 扩展、`bug-write.ts`、`plan-write.ts`、`execution-write.ts`、`release-write.ts` 与 `action-write.ts`；所有响应经 zod 白名单投影，原始响应绝不出 `src/api/`。
2. **底座契约（`BusinessProvider` / `OperationGateway` / `OperationStateStore`）**：`OperationTargetSnapshot.type` 渐进扩展 `bug / plan / execution / release`；分批将 `IntakeService`、`DecomposeService`、`ManagementService`、`RiskService`、`ScheduleService` 迁入 `BusinessProvider` 并由 `MemoryBusinessProvider` 双跑契约测试。
3. **业务规则与状态机（`src/domain/` + `src/rules/`）**：纯函数零 I/O 实现局部正文更新（保留 `[bzt:v1]` 标签）、Task/Bug 状态机迁移校验、N04 命名生成、N08 单负责人与 N11 强制关联校验。
4. **统一能力调度与两段式写入（`CapabilityRuntime` + `OperationExecutor`）**：全部新写能力走 `prepare → confirm`、乐观锁 `PLAN_STALE`、创建防重反查与幂等回执；`channel === "ai"` 永禁确认；`readOnly` 全拦截；W3 永不进 MCP/GUI/AI。
5. **角色及对象级权限（`portal-policy.ts`）**：评审后按对象授权逐项处理 4 项候选遗漏；所有新写能力在 Service 层基于实时回读目标对象强制校验归属 ACL。
6. **Agent 编排与意图识别（`IntentRouter` + `CopilotService` + `FormPatchProposal`）**：扩展意图集合与受控表单工具白名单（`decompose_stories` / `close_stories` / `set_story_meta` 等），严守事实性字段禁令与 `untrusted: true`。
7. **人工交互与原位协作（`web/`）**：复用 Meridian 设计体系，在详情抽屉与管理页补齐确定性操作入口并接入统一 `draftBridge`，无 AI 时 100% 可用。

---

## 五、工具收口策略与分批垂直切片实施路线

### 5.1 工具总数 ≤ 20 收口策略（当前 19 / 20）
- **+0 复用扩展**：`set_story_meta` 承载 SR 编辑/评审/评论/关联分支；`create_story` 串联挂计划；`decompose_stories(subtasks)` 承载 L4 子任务；`reschedule_story(moveTasks)` 承载任务挪期。
- **+1 唯一新增名额（封顶 20）**：提议新增统一受控工具 `manage_work_item`（面向 `task / bug / plan / execution / release` 的 discriminatedUnion 写操作）；查询侧扩展既有读工具的 `view` 参数。

### 5.2 分批垂直切片路线（独立分支，不影响 1.0 试用线，未授权不执行真实写入）

| 批次 | 优先级 | 前置 #29 验证（需授权） | 核心垂直切片交付 | 验收门禁 |
| --- | --- | --- | --- | --- |
| **Batch 1** | **P0** | 无（零新增未验接口） | 评审后按对象授权逐项处理 4 项候选遗漏（DS/DM 关闭、DS 指派、`set_story_meta` 全角色分级放开、DM 模块风险扫描）；评估并串联 `story.create → story.edit(plan)`；AI 原位白名单纳入 `decompose_stories`/`close_stories`/`set_story_meta`；补齐 Batch 2 探查配方。 | `CAP-01`/`CAP-02` + 越权反例单测 + 全仓 `lint/typecheck/test` 全绿 |
| **Batch 2** | **P1** | `requirement.linkStory`、`task.create.subtask`、`task.edit`/`task.assign`、`story.change`、`release.read` | 打通任务编辑/改派与 `reschedule_story(moveTasks)`、RD 拆解 L4 子任务、SR 正文/字段编辑、UR↔SR 原生关联、真实 Release 读取；迁入 `IntakeService`/`DecomposeService` 至 `BusinessProvider`。 | 脱敏夹具 + `test/contract/` + 双 Provider 契约测试 + 写入五态/乐观锁全覆盖 |
| **Batch 3** | **P2** | 先立项 ADR 审批解禁 `bug.create`；再验 `bug.*`、`plan.*`、`execution.*`、`release.create`、`action.comment(task/bug)` | 上线 QA Bug 全生命周期与 R12 原地修复；PM 计划/发布治理、PJ 月度迭代治理；统一评论与附件只读元数据；迁完剩余服务至 `BusinessProvider`。 | 工具总数 ≤ 20；事实性字段红线不破；`M1-BASE-01` 与全仓门禁全绿 |

### 5.3 首批 L3 挂接候选的验收条件

基准提交能解析目标计划并预检提示。[接口记录 §6.4](../06-禅道接口适配.md) 与能力注册表记载创建接口忽略 plan，编辑需求的计划字段已经验证。评审通过后才可实施以下候选切片。

| 场景 | 期望结果 |
| --- | --- |
| 单建 | 预检展示创建及挂接动作，由服务端计算整套操作的 W1/W2，按级别取得人工确认。创建拿到 ID 后编辑该需求的计划，再回读 ID 和实际计划。仅回读一致才报告挂接成功。 |
| 跨产品双建 | 分别验证两个产品与模块的 L3，使用各自已确认的需求 ID，逐条展示创建及挂接回执。 |
| 部分失败或超时 | 已有 ID 永远复用。记录未知或部分成功，反查已有对象，只重试仍需执行且可安全重试的步骤，重复确认不能重复创建。 |
| 权限、计划或范围变化 | 对新鲜对象快照重验原生 ACL、产品模块计划关系、只读模式和确认级别。拒绝越权或过期计划，保留已经完成步骤的事实。 |

### 5.4 对照 CR-009 §3 的交付边界

第四节列出各类工程工作。实施和验收按现有七个架构边界组织：双视图前端、入口适配、AI 编排、统一业务能力、业务内核、底座契约、可替换适配器。每批从明确的角色和对象出发，贯穿适用边界，使用合成数据验证 GUI 与 AI 的字段/状态授权、无 AI 路径、预检、人工确认和回读。需求编辑、正式变更、审核、状态流转及任务管理分别按动作定义输入、授权、风险级别、适配与回读。manage_work_item 若获采纳，仅接受显式列举的对象和动作。若工具数量约束与清晰契约冲突，先提交 ADR。事实性字段可由有权用户亲自录入，AI 不得推断实际工时、日期和评审结论。
