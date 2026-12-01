# AI 应用广场 Agent 分发包

分发包提供本地 stdio MCP 和 better-zentao Skill。运行环境要求 Node.js `>=24.11.0 <25`。广场禁止 `node_modules` 且限制 1000 个文件，构建时用 esbuild 将生产依赖合入单个 `bzt.mjs`。

```sh
npx pnpm@11.25.0 install --frozen-lockfile
npx pnpm@11.25.0 run build
npx pnpm@11.25.0 run build:agent
```

本地构建默认使用仓库 HEAD，清单版本默认为 `0.0.0-dev`。正式分发时须同时传入 `--source-sha <40 位提交 SHA>` 和 `--version <semver>`。源码归档构建同样需要这两个参数。使用与广场应用一致的版本号，例如：

```sh
npx pnpm@11.25.0 run build:agent --source-sha "$(git rev-parse HEAD)" --version 1.0.0
```

默认输出到 `build/agent`。`--out <目录>` 可指定新路径或空目录。`--skill-dir <路径>` 可指定 Skill 资源目录。`--team-config <路径>` 可原样附带无凭据的团队 JSON。

- `bzt.mjs` 提供 MCP 入口，可用 `node bzt.mjs mcp` 启动。
- `skills/better-zentao/` 收录 `SKILL.md`、`references/html-review.md`、`licenses/answer-me-with-html/` 下的许可与声明，以及 `scripts/am.mjs.gz`。打包前校验全部必需资产及原始渲染器的固定 SHA-256。渲染器以固定参数 gzip 压缩，避免广场将上游动态拼接的 TTS 请求头误报为密钥。安装时由 `bzt setup` 解压并再次核对 SHA-256。
- `THIRD-PARTY-NOTICES.txt` 根据 esbuild 元数据收录实际打入 `bzt.mjs` 的第三方包、版本、许可证及许可全文。Bundle 同时保留源码中的许可注释。
- `config/team.json` 随显式指定的团队配置提供。分发包也省去 Web 和定时任务的模板资源。
- `MANIFEST.json` 记录版本、来源提交、Node 要求和按路径排序的文件字节数与 SHA-256。清单自身计入限额。清单条目覆盖其余文件。

固定源码提交、Node 版本、锁文件和输入资源字节，使用两个输出目录复建并比较清单。脚本检查文件总数、5 MiB 单文件和 20 MiB 总大小限制，并拒绝禁用名称及符号链接。

从已校验的稳定目录运行 `node "<包>/bzt.mjs" setup --agent workbuddy`。接入包提供通过校验的 `config/team.json`，目标地址由同目录 `config/instance.json` 的 `baseUrl` 或本机 `ZENTAO_BASE_URL` 指定。若发布流程加入实例文件，应一并纳入分发清单校验。可加 `--dry-run --json` 预览接入计划。

接入提示先用 `node --version` 确认 Node 范围为 `>=24.11.0 <25`。缺少内置 SQLite 的旧版 Node 会在 CLI 加载时退出。
