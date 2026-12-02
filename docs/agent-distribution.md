# AI 应用广场 Agent 分发包

分发包提供本地 stdio MCP 和 better-zentao Skill。运行环境要求 Node.js `>=24.11.0 <25`。广场禁止 `node_modules` 且限制 1000 个文件，构建时用 esbuild 将生产依赖合入单个明文 `bzt.mjs`。

```sh
npx pnpm@11.25.0 install --frozen-lockfile
npx pnpm@11.25.0 run build
npx pnpm@11.25.0 run build:agent
```

本地构建默认使用仓库 HEAD，清单版本默认为 `0.0.0-dev`。正式分发和源码归档构建都需要 `--source-sha <40 位提交 SHA>`、`--version <semver>`、`--team-config <路径>` 和 `--instance-url <URL>`。版本号须与广场应用一致。

```sh
npx pnpm@11.25.0 run build:agent --source-sha "$(git rev-parse HEAD)" --version 1.0.0 \
  --team-config "<无凭据团队配置.json>" --instance-url "<目标禅道根地址>"
```

默认输出到 `build/agent`。`--out <目录>` 可指定新路径或空目录。`--skill-dir <路径>` 可指定 Skill 资源目录。

- `bzt.mjs` 是 CLI 和 MCP 的直接入口。
- `skills/better-zentao/` 收录 `SKILL.md`、`references/html-review.md`、`licenses/answer-me-with-html/` 下的许可与声明，以及原始 `scripts/am.mjs`。打包前校验全部必需资产及渲染器的固定 SHA-256。`bzt setup` 安装时核对该哈希，安装后回读资源。
- `THIRD-PARTY-NOTICES.txt` 根据 esbuild 元数据收录实际打入 `bzt.mjs` 的第三方包、版本、许可证及许可全文。Bundle 同时保留源码中的许可注释。
- `--team-config` 将无凭据团队 JSON 原样写到 `config/team.json`。`--instance-url` 将 HTTP(S) 禅道根地址写到同目录的 `config/instance.json`，供 `setup` 读取 `baseUrl`。开发包省略实例文件时可通过本机 `ZENTAO_BASE_URL` 指定。
- `MANIFEST.json` 的 `files` 记录各分发文件的字节数与 SHA-256。清单自身计入限额。

固定源码提交、Node 版本、锁文件和输入资源字节，使用两个输出目录复建并比较清单。脚本检查文件总数、5 MiB 单文件和 20 MiB 总大小限制，并拒绝禁用名称及符号链接。

按分发清单核对文件后，可先运行 `node "<包>/agent/bzt.mjs" setup --agent <宿主> --dry-run --json` 预览接入计划与兼容性提醒，再执行 `node "<包>/agent/bzt.mjs" setup --agent <宿主>`（例如 `--agent workbuddy`）。接入完成后，MCP 注册指向同一个 `bzt.mjs`。后续如改密需要更新本机凭据，运行同命令加 `--relogin` 即可重新弹出本机登录页；若提示 `LEGACY_MCP_DETECTED`，请确认后从宿主 MCP 配置移除旧版 `zentao-mcp` 条目。`install-agent workbuddy --dry-run` 也会定位同级的 `skills/better-zentao/`。显式 `--skill-dir` 优先。

接入提示先用 `node --version` 确认 Node 范围为 `>=24.11.0 <25`。单文件入口在加载 SQLite 前检查版本。旧 Node 会在人读或 JSON 输出中报告 `NODE_UNSUPPORTED` 并退出 2。安装方式以公司 IT 为准，可从 nodejs.org 的 Previous Releases 获取 24.x。请勿安装 Node 26。
