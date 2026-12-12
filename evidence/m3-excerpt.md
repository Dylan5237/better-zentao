# 既有 M3 WP-C 规划与本地验证摘录

只摘录与集中代理可见工具、回退、会话和授权相关的原始文字。没有推送 M3 分支。

来源为本机独立提交 `6e7d834afc4673f91f78217a3a580a7fbd73b5ec` 的 `docs/changes/CR-016-m2-concentrated-workbench.md` 第 7 节。下列行号均以该版本为准。

**L72**

> Issue #17 的独立演进。员工仍从 stdio MCP 调用原工具。启用后，`get_my_work` 通过 Server 已校验的本人会话读取禅道，沿用同一工具 Schema 和业务服务。19 项工具信息对两种客户端一致，尚未开放的工具由集中端拒绝。代理没有业务写入、预览确认或回执恢复入口。

**L86**

> 保留原 `mcp` 注册和原凭据引用以便回退。移除 `--central` 即可恢复旧调用方式，Server 将 `centralAgent` 改回 `false` 并重启即可关闭试验入口。客户端只访问显式设置的源地址，拒绝重定向。失效会话使本次调用返回 `AUTH_FAILED`，后续显式调用才会重新登录。服务端仅保留内存 Token、会话和 CSRF。普通门户会话与代理会话分开校验。

**L88**

> Server 在已验证的 Agent 会话中复用 WP-A 正式授权解析，使用当前账号、实例及有效职责，传入 `{ role, operation: 'get_my_work', selection: { kind: 'self' } }`。接受本人范围后，业务执行前及结果交付前均复核会话与团队授权修订。测试可通过 `ServerRuntimeOptions.resolveEffectiveAuthorization` 注入同步或异步复核。当前工具只施加本人范围，产品受限的账号职责组合返回 `PERMISSION_DENIED`。会话失效返回 `AUTH_FAILED`。结果和授权终检通过后才按原完整性条件提交 `seen_cursor`。

**L90**

> 两个入口共享会话额度。Agent 使用代理会话，任务与 Bug 轮次、门户后台更新、待发通知复核使用门户在线身份或各自已配置的独立采集身份。

**L99**

> `M3-01` 至 `M3-12` 覆盖真实 stdio、实例匹配、Cookie/CSRF 双向隔离与回退、共享会话额度、撤权与游标、仅代理在线时零采集和零外发。W1/W2、预览确认、`unknown` 反查与回执使用同一隔离 Server 的既有业务入口验证，代理入口断言无写入和无重放。待发复核用例见 `test/adapters/server-task-deadline.test.ts`。

**L101**

> `M3-11` 通过真实 stdio 和正式授权解析验收。同一实例内，旧账号以本人有效职责查询成功，受限职责的查询在读取业务数据前被拒绝。在途人员修订即便恢复为相同配置字节，旧请求也会被拦截。在途角色移除同样返回 `PERMISSION_DENIED` 并保留原游标。本地合流已同步 WP-A 冻结版本 `661a2c746b1b0058c1116a384beb56cb4752d83a`，真实环境验收由主工作线另行复核。
