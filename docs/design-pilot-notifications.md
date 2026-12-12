# 天宫设计组的企微禅道应用试点

沿用 [CR-015 协作规则](specs/wecom-notification-and-collaboration.md)与[既有应用通道](specs/wecom-application-channel.md)。目前只有隔离验证。C1 继续按原受众、产品、场景、额度和历史记录运行。不得另开一个对相同对象并行发信的实例。真实试点需单独批准受众、产品、场景、起止时间、累计上限和负责停发的人。

## 先做零外发核对

在独立的测试实例、数据目录和合成账号上操作。沿用[服务配置](../config/server.example.json)并设置独立的绝对 `dataDir`。下面仅为配置片段，`demo-admin` 和 `9001` 均为虚构值。未核准的场景保持 `off`。不要复制现网凭据或人员清单。

```json
{
  "readOnly": true,
  "notify": {
    "enabled": true,
    "adminAccounts": ["demo-admin"],
    "timezone": "Asia/Shanghai",
    "taskDeadlineNotify": { "mode": "dry-run" },
    "bugLifecycleNotify": { "mode": "dry-run", "products": [9001] }
  },
  "taskDeadlineAdjust": { "enabled": false }
}
```

管理员用「通知配置管理」逐项确认。下表路径是 `POST /api/admin/notifications/` 的后缀，走配置同源、有效管理员会话、JSON 和会话绑定的 `X-Bzt-Csrf`。管理接口参数保存在该实例内，不能把请求体当作服务配置项。

| 核对项 | 操作与边界 |
| --- | --- |
| 接收人 | 用 `recipients/match` 和 `recipients/confirm` 核对唯一的禅道账号与企微成员。分别确认任务、Bug、Bug 最小披露、主管与改期授权，按实际授权填写 `allowedProducts`。歧义、缺少授权或撤权即停该主体。采集权限不代表接收权限。 |
| 人员与产品交集 | `pilot-scope` 可用合成请求体 `{"pilotScope":{"enabled":true,"accounts":["demo-ds"],"products":[9001],"includeParentTasks":false}}`。只登记已确认人员及产品，任一列表为空时不得投递。 |
| 任务 | 用 `policy/preview` 核对作用范围和冲突，`policy` 保存 `{"policy":…}`。沿用已确认的工作日、时间、临期阈值、静默时段与关键事件规则。只批准汇总时需开启策略、逐个关闭关键事件并选 `digest_only`。初次完整扫描建立事件基线，存量不补发指派事件。汇总按当天现状核对。 |
| Bug | 首次完整扫描只建基线，旧 Bug 静默。仅新增且原生反馈人唯一匹配、产品可见且授权通过时向对应反馈人发一次受理。每人独立判断。D1 发布验收保持关闭。 |
| 主管 | `manager-scopes/preview` 核对命中原因。规则、接收授权及本人可见性分别验证。无会话主管仅可使用另行批准的 `taskDeadlineAdjust.authorizedManagers` 产品范围。通用只读开关不能代替改期开关。 |

1. 从员工「我的通知预览」核查产品、任务或 Bug 编号、截止日、接收原因及下一步。试点外和缺少授权的提示应可区分。预览展示当前候选，不是投递凭证。
2. 管理员点「运行概览 → 执行安全模拟试跑」，即向 `simulate` 提交 `{}`。核对读取来源、人数、缺口、策略冲突和出箱计数。临时账本不接入企微，结果只含元数据。读取不全时按缺口排查，禁止据此放量。
3. 用以下离线用例检查合成接收端的内容、去重、撤权、重启及历史静默。跨轮次与重启只能投递一次，试点外或已撤权员工收不到消息。

```sh
corepack pnpm exec vitest run test/service/notification-unified-e2e.test.ts test/e2e/cr015-19-decisions.test.ts test/adapters/server-notification-preview.test.ts
```

## 卡片、回执与真实试点

- 用已现场验证且员工能访问的 HTTPS 工作台根地址配置 `notify.wecomApp.verifiedWorkbenchUrl`。汇总进入本人通知预览。单项风险仅在本人、产品、任务类型和改期权限均符合时直达该任务，其余进入预览。打开后须重新校验当前会话与对象权限。未验证地址时保留可按编号核对的文字。
- 获批后还须核对只读采集来源或扫描账号会话、企微应用可见范围、已授权成员、产品交集和基线。应用密钥只用服务进程的受保护环境。按批准范围单独设置 `send`，不得将模拟账本搬入真实环境。用自然发生的业务核对触发时间、员工实收时间、对象、入口和是否有帮助。
- `maxSendCount` 累计统计本实例真实模式的 `sending`、`accepted` 和 `unknown`。提高上限不会恢复已取消记录。企微接受不代表员工实收。超时、断连、缺少回执及遗留的发送中记录按未知结果核对，禁止直接重发。

## 停发与回退

错发、重复、历史补发或越权时立刻停止对应试点进程。保留最新的配置、完整数据目录、基线、任务和 Bug 账本、未知回执及审计。将该试点两场景都设为 `off` 再启动核对，必要时用 `recipients/revoke` 撤销指定接收授权。关闭策略会回到旧提醒，关闭试点范围会放开限制，两者都不能用来停发。

回退程序前核对账本兼容性和备份校验值，全程保持停发。不得用旧数据库覆盖最新水位、去重和回执，不得重放已投递或结果未知的消息。无法兼容时保持停机，在副本中核对迁移及审计记录，恢复发送需再次确认范围。详见[配置说明](08-配置说明.md)。
