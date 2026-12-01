# AI 应用广场 Agent 分发包

分发包提供本地 stdio MCP 和 better-zentao Skill。运行环境要求 Node.js `>=24.11.0 <25`。广场禁止 `node_modules` 且限制 1000 个文件，构建时用 esbuild 将生产依赖合入单个 `bzt.mjs`，再以固定级别 gzip 压缩。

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

- `bzt.mjs.gz` 携带 CLI 和 MCP 载荷。通过 `node "<包>/start.mjs" doctor` 或 `node "<包>/start.mjs" mcp` 启动。首次启动时，启动器核对压缩文件及解压内容的字节数和 SHA-256，再在包内通过临时文件原子写出 `bzt.mjs` 并加载。后续启动也校验压缩文件和已解压入口。压缩文件或解压内容校验失败时立即停止。若只有已解压入口被改动，启动器会恢复它并退出，本次不运行入口，重新启动即可。
- `skills/better-zentao/` 收录 `SKILL.md`、`references/html-review.md`、`licenses/answer-me-with-html/` 下的许可与声明，以及 `scripts/am.mjs.gz`。打包前校验全部必需资产及原始渲染器的固定 SHA-256。渲染器以固定参数 gzip 压缩，避免广场将上游动态拼接的 TTS 请求头误报为密钥。安装时由 `bzt setup` 解压并再次核对 SHA-256。
- `THIRD-PARTY-NOTICES.txt` 根据 esbuild 元数据收录实际打入 `bzt.mjs` 的第三方包、版本、许可证及许可全文。Bundle 同时保留源码中的许可注释。
- `--team-config` 将无凭据团队 JSON 原样写到 `config/team.json`。`--instance-url` 将 HTTP(S) 禅道根地址写到同目录的 `config/instance.json`，供 `setup` 读取 `baseUrl`。开发包省略实例文件时可通过本机 `ZENTAO_BASE_URL` 指定。
- `MANIFEST.json` 的 `files` 记录各分发文件的字节数与 SHA-256，`payloads` 记录解压目标及其字节数与 SHA-256。清单自身计入限额。

固定源码提交、Node 版本、锁文件和输入资源字节，使用两个输出目录复建并比较清单。脚本检查文件总数、5 MiB 单文件和 20 MiB 总大小限制，并拒绝禁用名称及符号链接。

从已校验的稳定目录运行 `node "<包>/start.mjs" setup --agent workbuddy`。接入完成后，WorkBuddy 的 MCP 注册指向解压后的 `bzt.mjs`。可加 `--dry-run --json` 预览接入计划。

接入提示先用 `node --version` 确认 Node 范围为 `>=24.11.0 <25`。缺少内置 SQLite 的旧版 Node 会在 CLI 加载时退出。
