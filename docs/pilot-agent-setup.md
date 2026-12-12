# better-zentao 1.0 试用版 · 本地 Agent（Skill + MCP）接入指南

> 本文面向经批准接入本人禅道的完整本地 Agent，含 19 个工具与 Skill。用合成数据体验时，请用[隔离接入方法](tiangong-delivery.md)，不要把演示包安装到日常账号。已有集中只读接入请用[集中候选指南](rollout-candidate.md)。集中请求失败时不能自动切换到本地注册。

> 适用对象：参与 1.0 试用的设计人员（DS）与研发/产品同事。  
> 用浏览器即可查看待办、协作和进度。移交、拆解与改期等操作按本人权限和已开通范围展示。使用本地 Agent 可从材料起草需求、辅助排期和办理协作。

## 同事接入与更新

1. 从试点负责人取得已批准的个人接入包，或在已开通的 AI 应用广场禅道条目点「接入我的 Agent」。需要 Node 24.x（最低 24.11.0）。安装方式以公司 IT 为准。
2. Agent 先运行 `node "<包>/agent/bzt.mjs" setup --agent workbuddy --dry-run --json` 预检接入计划（确认目标配置、是否需要初始化凭据以及是否存在旧版 `zentao-mcp` 共存提醒）；若返回需要打开登录页，应先提醒用户浏览器将打开本机页面并将等待超时期适当延长，再正式运行 `node "<包>/agent/bzt.mjs" setup --agent workbuddy`。在「登录 better-zentao」页面输入禅道登录名和密码，保存后回到 WorkBuddy 查看安装与只读自检结果。
3. 若日后修改了禅道登录密码，可运行 `node "<包>/agent/bzt.mjs" setup --agent workbuddy --relogin` 重新打开本机登录页更新凭据；若接入报告返回 `LEGACY_MCP_DETECTED` 警告，请按提示路径核对宿主配置并移除旧版 `zentao-mcp` 条目，避免工具重名冲突。
4. 重启宿主或新开会话，先试「按本人账号查本周设计待办，不推进已读」，再试「核对指定设计需求能否移交，只生成预览」。核对人员、范围与动作后再确认。升级时用新版目录重复预检与安装，保持原宿主和实例。Codex 把 `--agent workbuddy` 换成 `--agent codex`，Claude Code 使用 `--agent claude --project "<项目目录>"`。

## 1. 从源码接入的环境准备

- **Node.js**：`24.11.0` 及以上（24.x LTS）。
- **获取并构建仓库**（务必先切到试用分支并核对 Issue #9 指定的目标 SHA）：
  ```bash
  git clone https://github.com/Dylan5237/better-zentao.git
  cd better-zentao
  git checkout feat/1.0-design-pilot
  # 核对目标试用提交 SHA（见 Issue #9 交付记录）：git rev-parse HEAD
  corepack pnpm install --frozen-lockfile
  corepack pnpm build
  ```
- **获取团队配置文件**：向管理员获取只读团队配置（`team.json`），放到本机受控路径（不要放进公开 Git 仓库）。

## 2. 配置本人禅道凭据

本地 stdio MCP 以**本人禅道账号**身份连接禅道，所有读写权限均受禅道真实 ACL 与 `better-zentao` 规则约束。请通过本机环境变量（而非写入 JSON/TOML 文件）提供凭据：

| 环境变量 | 说明 |
| --- | --- |
| `ZENTAO_BASE_URL` | 内网禅道根地址（例如 `https://zentao.internal.example`） |
| `ZENTAO_ACCOUNT` | 本人禅道账号 |
| `ZENTAO_PASSWORD` | 本人禅道密码，通过已有受保护来源或本机初始化页向启动环境提供 |
| `BZT_CONFIG` | 本机团队配置文件路径（例如 `C:\Users\<你>\.better-zentao\team.json`） |

先运行只读自检，确认环境、版本与权限正常：
```bash
node dist/adapters/cli/bzt.js doctor --live
```

## 3. 一键接入主流本地 Agent

从源码构建后，在启用了团队目标 `ZENTAO_BASE_URL` 的本机环境执行 `node dist/adapters/cli/bzt.js setup --agent workbuddy --config "<团队配置路径>"`。下面是只配置安装的 `install-agent` 入口。

已有 Claude 项目接入时，使用 `setup --agent claude --project "<项目目录>"` 升级项目的 `.mcp.json` 并沿用该项目的凭据。出现 `CREDENTIAL_FILE_INSECURE` 时，请按输出路径设置文件属主和权限后重跑，或传入新的受保护文件。出现 `INSTALL_INTERRUPTED` 并附备份路径时，请先核对备份与手工改动。

出现 `SECURITY_CHECK_UNAVAILABLE` 时，请重新运行同一条接入命令。如果仍然失败，请联系维护者或公司 IT 检查 Windows PowerShell。

升级沿用当前宿主已经绑定的禅道实例。安装目标在用户主目录以内经过联接或其他重解析点时需改用普通目录，主目录本身被重定向不受影响。若安装中途关闭，重新执行同一命令可按有效记录自动恢复后继续。凭据文件的属主、权限和链接校验在接入时执行。MCP 启动读取已注册文件中的完整凭据并继续核对实例。

支持 WorkBuddy、Codex、Claude Code、Gemini CLI。内置命令安装完整 Skill 并合并 MCP 配置。先用 `--dry-run` 核对目标路径。

```bash
# WorkBuddy（将 --entry 换成本机构建入口的绝对路径）
node dist/adapters/cli/bzt.js install-agent workbuddy --entry "<dist/adapters/cli/bzt.js 的绝对路径>" --config "<你的team.json路径>"

# Codex
node dist/adapters/cli/bzt.js install-agent codex --config "<你的team.json路径>" --dry-run
node dist/adapters/cli/bzt.js install-agent codex --config "<你的team.json路径>"

# Claude Code
node dist/adapters/cli/bzt.js install-agent claude --config "<你的team.json路径>"

# Gemini CLI
node dist/adapters/cli/bzt.js install-agent gemini --config "<你的team.json路径>"
```

- 批量草稿审阅使用 Skill 内置的离线渲染器，页面保存在本机 `~/.better-zentao/review-html/`。渲染失败时用 Markdown 差异表继续审阅。
- MCP 启动时需要能找到 `bzt`。从本地构建目录运行且 `bzt` 不在 PATH 时，各宿主都可用 WorkBuddy 示例中的 `--entry` 指定入口。

## 4. 典型使用方式（脱敏合成示例）

> **批量提需三阶段体验**：① **对话澄清**（确认材料归属、月份与清单去留）→ ② **可交互审阅**（用内置渲染器出页，逐条批注，用 Reply 复制反馈回对话局部修订）→ ③ **正式提报**（对选定条目查重，展示 W2 预览，等下一轮明确确认后写入并回读）。

### 示例 A：月初把工作计划整理为研发需求草稿
> 你：这是我下月（2026-12）的工作计划（贴入表格/截图/要点）：
> 1. 权限中心多租户角色矩阵交互优化（天宫平台）
> 2. 协助跟进上月网关续期需求 #3105
> 3. 部门内设计规范分享会
>
> Agent（遵守三阶段闭环）：
> 1. 先按稳定编号分类并确认归属、目标月与保留事项（不写额外脚本、不在澄清轮生成 HTML）。
> 2. 若需批量建单，输出含公共默认值和逐条草稿面板的离线审阅页，等待你在页面批注并复制 Reply 回来修订。单条提需或出页失败时使用简明文本草稿。
> 3. 对最终保留项完成完整查重并调用 `create_story` / `import_stories` 生成 W2 预览，**等待你下一轮明确回复“确认提交”**后再调用 `confirm_operation(previewAck=true)` 落库，返回需求编号与禅道链接。

### 示例 B：首次提需先走小样，再批量确认与来源文档留痕
> 你：这批会议纪要共 5 条，来源于《12月规划会议纪要》（链接：`https://...`），先挑第 1 条试跑一条看看字段和计划对不对，确认没问题再提剩下 4 条。
>
> Agent：先带 `sourceNote="来源文档：12月规划会议纪要（https://...）"` 对第 1 条发起单条预览，经你下一轮确认后创建并回读验证草稿状态与 2026-12 L3 计划归属；随后展示剩余 4 条的公共默认值与差异草稿表，可用一句话批量修改或跳过（如「第 3 条跳过、第 4 条模块改后端建模、其余确认」），预检确认后仅写剩余条目。

### 示例 C：对已激活的设计需求拆解设计阶段任务
> 你：#3101 已经评审激活了，帮我按设计模板拆解任务，我负责设计，主管负责评审。
>
> Agent：先校验 #3101 为 `active` 状态与目标迭代，调用 `decompose_stories(template="design")` 展示任务名称、负责人与计划起止日期预览，经你确认后创建并返回逐项回执。若需求仍为 `draft`，会明确提示先走审核激活，绝不自动激活绕过流程。

### 示例 D：部分失败或会话中断后的跨会话恢复
> 你（新会话）：刚才那批提需操作编号是 `op_01...`，刚才停在哪了？帮我只继续还没完成的部分。
>
> Agent：先调用 `get_operation(opId)` 核对已完成、失败与待执行步骤，说明已创建的禅道编号（绝不重提已确认条目）。当满足**同一禅道账号、同一本地操作库（`BZT_HOME`）、操作预览未超过有效期（默认 10 分钟，具体以回执 `expiresAt` 为准）且当前状态允许续跑（如 `partial`；遇到 `unknown` 须先反查核对，不可盲目续跑）**时，经你明确同意后调用 `confirm_operation(opId, previewAck=true, resume=true)` 仅续跑未完成步骤。

## 5. 试用交付清单

| 交付物 | 用途 | 位置 |
| --- | --- | --- |
| 本地 Agent 技能包 | 19 工具路由、主动澄清、内置 HTML 审阅与安全防线 | `skills/better-zentao/` |
| MCP 注册 | 合并 WorkBuddy、Codex、Claude Code 或 Gemini CLI 的 MCP 配置 | 由 `bzt install-agent` 写入宿主配置 |
| 集中只读 Web 工作台（团队共享） | 团队多角色台账、详情、进度与状态查询（由服务端配置启用 `readOnly: true`） | `bzt serve --server-config <server.json>` |
| 单人本地门户（个人本机） | 单人本机浏览器查看台账与详情 | `bzt web [--config <team.json>] [--port <端口>]` |
| 员工接入与自检 CLI | 配置自检、安装 Skill 和注册 MCP | `bzt doctor --live` / `bzt install-agent` |

## 6. 安全边界与已知限制（1.0 试用口径）

- **定位分工**：本地 Agent（Skill + MCP）负责受控理解与写入，集中 Web 工作台保持只读跟踪（服务端配置 `readOnly: true`），禅道原生界面负责高危或未开放动作人工兜底。
- **W2 强制确认与预览有效期**：所有涉及创建、批量导入、任务拆解、移交与关闭的操作均返回 W2 预览与 `opId`，必须由用户在下一轮明确确认后才能调用 `confirm_operation(previewAck=true)`；未确认或过快确认会被服务端拒绝。**交互 HTML 审阅页仅作草稿收敛与批注载体，审阅回传（Reply）不构成写入授权，审阅期不提前生成 `opId`**。W2 预览默认有效期为 **10 分钟**（`write.planExpiresMinutes`，以回执 `expiresAt` 为准），超期会触发 `PLAN_EXPIRED` 并拦截确认，须重新生成预览。
- **Web DS 工作台与本地 stdio MCP 的用户需求可见范围边界**：Web DS 职责页在本人禅道 ACL 基础上，由服务端额外收敛为仅显示指派给本人的用户需求（`role="assigned"` / `requirementAssignedToMe`）；本地 stdio MCP 无 Web 职责切换器，按本人禅道账号的**禅道原生 ACL**查询 `type="requirement"`。切换至真实内网禅道前，须先用真实 DS 账号执行 `bzt doctor --live` 与只读查询，核实真实禅道 ACL 下的可见范围符合团队预期后再放行真实使用。
- **已知能力边界（需在禅道手工处理）**：
  - `requirement.linkStory`（研发需求在禅道内显式挂接用户需求）尚未开放线上自动写回，当前由服务端在创建回读后登记本地关联表，并提示在禅道页面手工补挂；
  - 新建需求默认处于 `draft`（草稿），必须按团队流程在禅道评审/审核激活后才可拆解任务；
  - `L4` 子任务拆解（`subtasks`）、完成任务（`task.finish`）、提 Bug（`bug.create`）、删单及实际工时/实际开始时间填报均不通过 MCP 自动写入，由本人在禅道手工操作。
- **后续增强计划（非 1.0 阻塞项）**：
  - 未提交预检的纯草稿跨会话服务端暂存箱（当前可通过复制/导出结构化 `.md`/`.csv` 草稿在新会话续提，`opId` 级操作支持跨会话恢复）；
  - 来源文档链接在任务描述末尾的自动追加与回填（当前优先通过 `sourceNote` / `spec.designRef` 保存在需求正文中）。
- **不上传敏感材料**：试用反馈仅归档脱敏后的场景、问题与建议，不上传真实绩效截图、同事账号、密码或内网凭据。
