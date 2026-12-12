# 天宫设计组试点企微通知隔离配置与验证

适用范围：Better ZenTao 1.0 隔离候选中的天宫设计组通知试点。本文只覆盖现有任务提醒与 Bug 受理链路的配置、隔离验证、停发和回退，不代替现场审批，也不包含账号、产品编号、主机名或凭据。真实发送、真实禅道账号和真实企微应用须另行授权。

相关契约：[企微通知协作规则](specs/wecom-notification-and-collaboration.md)、[企微应用通道](specs/wecom-application-channel.md)、[CR-015A](changes/CR-015A-task-deadline-notify-and-adjust.md)、[CR-015B](changes/CR-015B-bug-feedback-lifecycle.md)、[配置说明 §7](08-配置说明.md#7-server-10-企微应用配置)、[服务端部署](server-deployment.md#cr-015-wave-2-通知候选)。

## 1. 目标与边界

试点只验证三件事：

1. 任务截止日风险与每日汇总能按试点账号、试点产品和接收授权准确送达。
2. 上线后新增且填写了原生反馈人的 Bug 能收到受理通知；存量 Bug 永久静默。
3. 模拟、试运行、停发和回退不会产生真实外发，也不会改动现网 C1。

不做：发布验收通知（D1 保持关闭）、真实改期写入、提报或代填、群机器人回退、跨实例共享账本。试点的 `dataDir`、实例 ID 和通知账本应与现网 C1 分开；本文所有操作只针对试点实例。

## 2. 最小配置

### 2.1 服务配置

```json
{
  "readOnly": true,
  "notify": {
    "enabled": true,
    "adminAccounts": ["<管理员账号>"],
    "timezone": "Asia/Shanghai",
    "taskDeadlineNotify": { "mode": "dry-run" },
    "bugLifecycleNotify": { "mode": "dry-run", "products": [<试点产品ID>] }
  },
  "taskDeadlineAdjust": { "enabled": false }
}
```

- 尖括号是占位符；`products` 填入试点产品 ID 的实际正整数。产品 ID 按实例解释。
- 仅 dry-run 时不需要 `wecomApp` 的 `corpId`、`agentId` 或应用密钥；不会建立企微通道调用。
- 应用密钥只从服务进程环境读取，不写入 `server.json`、SQLite、日志或备份。
- `readOnly: true` 不影响 Bug 受理通知，也不影响 dry-run；改期开关保持关闭。
- `dataDir` 必须是绝对路径，并与现网 C1 分开。升级前备份整个 `dataDir`（至少包含 `notifications.db` 和 `bug-lifecycle.db`）。

### 2.2 人员与接收授权

用管理员会话调用通知管理接口（`POST /api/admin/notifications/...`）。请求必须来自配置的 `externalOrigin`，带 `Content-Type: application/json` 和会话绑定的 `X-Bzt-Csrf`。无参数的 POST 也要发送 `{}`。

1. `recipients/wecom-sync` 或 `recipients/match` 取得企微候选与禅道目录的唯一匹配。
2. `recipients/confirm` 逐人确认：精确禅道账号、企微成员 ID、`taskNotifyAuthorized`、`bugNotifyAuthorized`、`bugMinimalDisclosureApproved`、`managerNotifyAuthorized`、`taskDeadlineAdjustAuthorized` 和 `allowedProducts`。
3. 纯企微反馈者使用 `wecom:<userId>` 作为主体，在托管采集实例通过 `recipients/wecom-only/confirm` 登记显示名与反馈别名；只接收 Bug 受理，不具备禅道登录、任务通知或改期权限。

只有已审批且唯一匹配的映射才可投递。撤销授权会立即取消该成员的待发项；再次投递前仍会实时复核。不要把“采集可见性”当作接收授权，也不要给成员手工复制 Token。

### 2.3 试点范围

```json
{
  "pilotScope": {
    "enabled": true,
    "accounts": ["<账号A>", "<账号B>"],
    "products": [<试点产品ID>],
    "includeParentTasks": false
  }
}
```

- `accounts` 精确匹配禅道账号或 `wecom:<userId>`；`products` 是通知发现与投递的产品交集。
- 两个数组都必须非空。启用但为空时链路的实际效果是“谁都不发”（fail-closed），不会回退成全量。
- `includeParentTasks` 默认关闭；设计组如确实需要父任务提醒再显式开启。
- `maxSendCount` 是**实例累计**口径：统计 send 模式中 `sending`、`accepted`、`unknown` 的账本行，不是每人或每轮配额。隔离试运行不要设置；正式发送前按预计消息量单独审批。调高上限不会复活已经因配额被取消的待发项。

### 2.4 任务策略：只发每日汇总和必要事件

```json
{
  "policy": {
    "enabled": true,
    "global": {
      "digestRunAt": "09:00",
      "workdaysOnly": true,
      "dueSoonWorkdays": 3,
      "emptyDigestBehavior": "skip",
      "ongoingOverdueMode": "digest_only",
      "keyEvents": {
        "firstOverdue": false,
        "dueToday": false,
        "taskAssigned": false
      },
      "quietHours": ["20:00", "08:30"],
      "quietHoursPolicy": "defer"
    },
    "scopedOverrides": []
  }
}
```

`enabled: true` 是必须的。策略停用时不会静默，而是回落到旧版逐条风险提醒（前提是任务通知模式不是 `off`）。三个 `keyEvents` 全关并配合 `ongoingOverdueMode: "digest_only"`，才是“只发汇总”。`emptyDigestBehavior` 按团队接受程度选择 `skip` 或 `send`。

### 2.5 Bug 受理范围

- `notify.bugLifecycleNotify.products` 必须显式列出试点产品；`mode` 先 `dry-run`。
- 首次完整扫描只建立上线基线，存量 Bug 永久静默；之后新增且 `feedbackBy` 能唯一匹配的反馈人收到一次受理。
- 每位反馈人独立匹配、授权、去重。未匹配、歧义、未审批和产品越权都不影响同一 Bug 的其他合法接收人。
- 发布验收通知保持关闭，旧版本排队的发布消息也不会继续投递。
- 扫描使用专用只读采集器；未配置采集器时，需要在 `scannerAccounts` 指定有产品读取权限的账号，并保持其有效工作台会话。个人试运行和隔离模拟可由管理员本人只读会话执行。

## 3. 隔离验证

### 3.1 零外发安全模拟（推荐入口）

管理员在「通知配置管理 → 运行概览」点击「执行安全模拟试跑」，或直接调用：

```http
POST /api/admin/notifications/simulate
Origin: <externalOrigin>
Content-Type: application/json
X-Bzt-Csrf: <会话令牌>

{}
```

该入口在 `dataDir` 下新建一次性 `notification-sim-*` 目录，使用独立 SQLite 与 dry-run 模式，不接入真实企微通道，结束后删除临时账本。返回本轮读取来源、模拟接收人数、任务读取数、读取缺口、策略冲突和各状态出箱计数。它只返回消息元数据，不返回消息正文；需要看渲染后的文案时使用个人通知预览或下面的离线夹具。

员工侧用 `GET /api/notifications/preview` 查看本人预览（需要 `notify.enabled: true`）。预览按试点产品、本人身份映射和接收授权的产品范围收口：未映射、已撤权、未授权或产品越界时不再展示对应提醒。预览只读，不写账本、基线和出箱。

需要核对真实发送文案、去重键和跨重启行为时，运行离线夹具（假禅道 + 假企微传输 + 临时 SQLite，零真实外发）：

```sh
corepack pnpm exec vitest run test/service/notification-unified-e2e.test.ts
corepack pnpm exec vitest run test/e2e/cr015-19-decisions.test.ts
```

### 3.2 试点验收清单

| 维度 | 预期 | 覆盖位置 |
| --- | --- | --- |
| 接收人 | 仅试点账号的本人任务；未映射、未审批、已撤权、非责任人一律不投递 | `cr015-19` 设计组试点用例、`recipient-authorization` |
| 产品 | 仅试点产品的任务与 Bug；越界产品不读取、不预览、不投递 | `cr015-19` 预览与派发用例 |
| 权限撤销 | 撤销后立即取消待发；投递前实时复核，失败不重试已撤权主体 | `cr015-19` 静默撤权用例 |
| 去重 | 同一员工、对象和事件版本跨轮次、跨重启只投递一次；dry-run 与 send 分账 | `notification-unified-e2e` 场景 03/13 |
| 历史不补发 | 首次完整扫描只建基线；存量任务不产生指派/风险事件，存量 Bug 永久静默 | `cr015-19` 首轮用例 |
| 空汇总 | `skip` 不发送；`send` 发送零计数汇总；两者都不产生伪覆盖 | `task-deadline-notify` 空汇总用例 |
| 链接 | 工作台基准地址经校验；卡片链接同源、同前缀且只放行受控深链；非法链接明确失败 | `notification-contract`、`wecom-application` 契约 |
| 行动文案 | 任务到期、今日到期、逾期、改期、Bug 受理分别使用固定模板和操作提示；动态名称先做隐私过滤 | `task-deadline-notify`、`bug-lifecycle-notify` 文案用例 |
| 异常恢复 | 遗留 `sending` 重启转 `unknown`；缺 `msgid`、超时、断连不自动重试；临时失败按退避保留待发 | `notification-unified-e2e` 场景 12/13、`notification-hub` |

### 3.3 建议的试点顺序

1. 备份试点 `server.json` 和 `dataDir`；确认与 C1 使用不同的实例和数据目录。
2. 启动服务，保持真实发送关闭（两种模式均为 `dry-run`）。
3. 管理员确认人员授权、试点范围和任务策略。
4. 用各设计角色登录，检查「我的通知预览」：只应出现本人、试点产品范围内的任务和 Bug。
5. 执行一次安全模拟试跑，核对模拟人数、读取缺口和出箱计数；预期真实外发 0 条。
6. 运行 3.1 的离线夹具，核对消息正文、去重键和跨重启行为。
7. 以上全部通过后，才按独立审批把模式切到 `send`，先小批量观察出箱和回执。

### 3.4 观察与停止条件

- 出现试点范围外的接收人或产品、非零真实外发、重复受理、历史 Bug 补发，立即按 §4 停发。
- `unknown`、`failed` 和配额取消都保留在通知记录页，需要人工核对；系统不会自动重发未知回执。
- 读取缺口（`partial`）会暂停对应范围，不应把局部结果当作全量。

## 4. 停发

按“是否还会真实外发”排序：

1. **推荐**：把 `notify.taskDeadlineNotify.mode` 和 `notify.bugLifecycleNotify.mode` 都改为 `"off"`，重启服务。启动时会按当前模式取消旧的待发项；已接受的消息不会撤回。
2. **立即减少对象**：用 `recipients/revoke` 撤销试点成员的接收授权，待发项立即取消。撤销不等于撤销禅道或企微账号本身。
3. **不要用错开关**：只把任务策略 `enabled` 改为 `false` 会回落到旧版逐条风险提醒，不是静默；把 `pilotScope.enabled` 改为 `false` 会放开到正常范围，也不是停发。
4. `maxSendCount: 0` 会让 send 模式在领取时取消；dry-run 不受影响。作为临时止血可以，但仍建议优先改模式。

## 5. 回退

1. 停止试点服务，确认进程已退出。
2. 先把当前 `notifications.db` 和 `bug-lifecycle.db` 复制到审计位置，供核对已派发、结果未知和已确认的记录。
3. 恢复试点前的 `server.json`、`notifications.db` 和 `bug-lifecycle.db`；不要用 C1 的账本覆盖试点账本。
4. 重启服务，检查 `/healthz` 和管理员「运行概览」：试点范围、策略、授权和出箱状态应与备份时一致。
5. 恢复旧账本会回退基线、去重、待发和审计可见性；已经真实送达的消息无法撤回，也可能不再出现在恢复后的账本中，以第 2 步的审计副本为准。
6. 使用 `backup.sh` / `rollback.sh` 时，先核对 `data.manifest.json`、绝对 `dataDir` 和 `SHA256SUMS`；回退版本不会改回禅道里的业务数据。

现网 C1 的试点边界、`maxSendCount`、上线基线和已接受回执保持不动；如需同时调整，按现网变更流程单独审批。

## 6. 已知缺口

- 安全模拟只返回出箱元数据，不返回消息正文；模拟路径也不会生成 `textcard` 链接。需要核对实际卡片和链接时，以个人预览和离线夹具为准。
- `unknown` 回执依赖人工核对，没有自动补发；配额取消后调高上限也不会复活。
- 个人预览通过身份映射间接反映试点账号资格；页面提示仍可能显示为“尚未完成企微接收授权”，不单独区分“在试点外”。
- 发布验收通知（D1）继续关闭，不属于本试点范围。
