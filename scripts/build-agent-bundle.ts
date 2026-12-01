import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import type { Metafile } from "esbuild";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { normalizeZentaoBaseUrl } from "../src/core/base-url.ts";
import { assertNoConfigCredentials } from "../src/core/config.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const skillPath = "skills/better-zentao";
const skillFiles = [
  "SKILL.md",
  "references/html-review.md",
  "licenses/answer-me-with-html/LICENSE",
  "licenses/answer-me-with-html/OFL-Bangers.txt",
  "licenses/answer-me-with-html/NOTICE.md",
  "licenses/answer-me-with-html/dagre-LICENSE.txt",
  "licenses/answer-me-with-html/Apache-2.0.txt",
];
const rendererPath = "scripts/am.mjs";
const rendererSha256 =
  "18b4e7d794bc0d890608ba4bd88421c01d3783415559ac31d5181565d556b0c6";
const bundleName = "bzt.mjs";
const payloadName = bundleName + ".gz";
const manifestName = "MANIFEST.json";
const gzipOptions = { level: 9 };
const maxFileBytes = 5 * 1024 ** 2;
const maxTotalBytes = 20 * 1024 ** 2;
const maxFiles = 1000;
const packageIdentity = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  license: z.string().min(1),
});
// SemVer 2.0.0 includes prerelease identifiers and build metadata.
const bundleVersion = z
  .string()
  .regex(
    /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
  );

const launcher = String.raw`import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const entry = new URL("./${bundleName}", import.meta.url);
const packed = new URL("./${payloadName}", import.meta.url);
const manifest = new URL("./${manifestName}", import.meta.url);

function matches(content, expected) {
  return content.length === expected.bytes &&
    createHash("sha256").update(content).digest("hex") === expected.sha256;
}

function publish(content) {
  const temporary = new URL("./.bzt-" + randomUUID() + ".tmp", import.meta.url);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, entry);
  } finally {
    rmSync(temporary, { force: true });
  }
}

try {
  const { files, payloads } = JSON.parse(readFileSync(manifest, "utf8"));
  const source = files?.find((item) => item.path === "${payloadName}");
  const target = payloads?.find((item) => item.path === "${payloadName}" && item.target === "${bundleName}");
  if (!source || !target || !Number.isSafeInteger(target.bytes) || target.bytes < 1)
    throw new Error("分发清单缺少有效的载荷校验信息。");

  const compressed = readFileSync(packed);
  if (!matches(compressed, source)) throw new Error("压缩载荷校验失败。");

  const cached = lstatSync(entry, { throwIfNoEntry: false });
  if (!cached?.isFile() || cached.size !== target.bytes || !matches(readFileSync(entry), target)) {
    const content = gunzipSync(compressed, { maxOutputLength: target.bytes });
    if (!matches(content, target)) throw new Error("解压内容校验失败。");
    publish(content);
    if (cached) throw new Error("入口校验失败，已恢复文件，请重新运行启动器。");
  }

  process.argv[1] = fileURLToPath(entry);
  await import(entry.href);
} catch (error) {
  console.error("启动分发包失败。", error.message);
  process.exitCode = 1;
}
`;

function readOptionalText(path: string): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false }))
    return readFileSync(path, "utf8");
}

function readGitHead(): string | undefined {
  const dotGit = join(repo, ".git");
  const entry = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!entry) return;
  // Linked worktrees have a private HEAD and may store branch refs in commondir.
  const gitDir = entry.isDirectory()
    ? dotGit
    : resolve(
        repo,
        readFileSync(dotGit, "utf8")
          .trim()
          .replace(/^gitdir: /u, ""),
      );
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref: ")) return head;
  const ref = head.slice("ref: ".length);
  const common = resolve(
    gitDir,
    readOptionalText(join(gitDir, "commondir"))?.trim() ?? ".",
  );
  return (
    readOptionalText(join(gitDir, ref))?.trim() ??
    readOptionalText(join(common, ref))?.trim() ??
    readOptionalText(join(common, "packed-refs"))
      ?.split(/\r?\n/u)
      .find((line) => line.slice(41) === ref)
      ?.slice(0, 40)
  );
}

function bundledNotices(output: Metafile["outputs"][string]) {
  const roots = new Set<string>();
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    const parts = input.split("/");
    const modules = parts.lastIndexOf("node_modules");
    if (bytesInOutput === 0 || modules < 0) continue;
    const scoped = parts[modules + 1]?.startsWith("@");
    roots.add(resolve(repo, ...parts.slice(0, modules + (scoped ? 3 : 2))));
  }
  const notices = new Set<string>();
  for (const root of roots) {
    const metadata: unknown = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    );
    const { name, version, license } = packageIdentity.parse(metadata);
    const files = readdirSync(root)
      .filter((file) =>
        /^(?:licen[cs]e|copying|unlicense|notice|copyright)(?:[.\-_]|$)/iu.test(
          file,
        ),
      )
      .filter((file) => lstatSync(join(root, file)).isFile())
      .sort();
    if (!files.length) throw new Error(`缺少依赖许可文件 ${name}@${version}。`);
    notices.add(
      [
        `${name}@${version} — ${license}`,
        ...files.map(
          (file) =>
            `--- ${file} ---\n${readFileSync(join(root, file), "utf8")}`,
        ),
      ].join("\n\n"),
    );
  }
  return ["bzt.mjs 第三方组件许可", ...[...notices].sort(), ""].join("\n\n");
}

function requireSkillFile(root: string, path: string): string {
  let current = root;
  for (const part of ["", ...path.split("/")]) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) throw new Error(`缺少必需 Skill 资源 ${path}。`);
    if (entry.isSymbolicLink())
      throw new Error(`Skill 资源含符号链接 ${path}。`);
    const expectedType = current === join(root, path) ? "file" : "directory";
    if (expectedType === "file" ? !entry.isFile() : !entry.isDirectory())
      throw new Error(`Skill 资源类型不合法 ${path}。`);
  }
  return current;
}

function copySkill(stage: string, root: string) {
  const files = skillFiles.map((path) => ({
    path,
    source: requireSkillFile(root, path),
  }));
  const renderer = readFileSync(requireSkillFile(root, rendererPath));
  if (createHash("sha256").update(renderer).digest("hex") !== rendererSha256)
    throw new Error(
      `Skill 渲染器 ${rendererPath} 的 SHA-256 与固定版本不一致。`,
    );

  for (const { path, source } of files) {
    const target = join(stage, skillPath, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  const target = join(stage, skillPath, rendererPath + ".gz");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, gzipSync(renderer, gzipOptions));
}

function forbiddenName(name: string) {
  return /^(?:node_modules|\.git|\.npmrc|\.env(?:\..*)?)$/iu.test(name);
}

function copyTeamConfig(stage: string, path: string) {
  if (path.split(/[\\/]/u).some(forbiddenName))
    throw new Error("团队配置路径包含禁止分发的名称。");
  if (!lstatSync(path).isFile() || relative(path, realpathSync(path)) !== "")
    throw new Error("团队配置必须是普通文件，路径不能包含符号链接。");
  const content = readFileSync(path);
  try {
    const parsed: unknown = JSON.parse(content.toString("utf8"));
    assertNoConfigCredentials(parsed);
  } catch {
    throw new Error("团队配置必须是无凭据的 JSON。");
  }
  mkdirSync(join(stage, "config"), { recursive: true });
  writeFileSync(join(stage, "config/team.json"), content);
}

function writeInstanceConfig(stage: string, input: string) {
  const baseUrl = input.trim();
  if (!normalizeZentaoBaseUrl(baseUrl))
    throw new Error("--instance-url 必须是无凭据的 HTTP(S) 禅道根地址。");
  const content = JSON.stringify({ baseUrl }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 4096)
    throw new Error("--instance-url 生成的实例配置超过 4096 字节。");
  mkdirSync(join(stage, "config"), { recursive: true });
  writeFileSync(join(stage, "config/instance.json"), content);
}

function listPayload(stage: string) {
  const paths = readdirSync(stage, { recursive: true, withFileTypes: true })
    .filter((entry) => {
      if (entry.isSymbolicLink() || forbiddenName(entry.name))
        throw new Error(`分发包包含禁用名称或符号链接 ${entry.name}。`);
      if (!entry.isFile() && !entry.isDirectory())
        throw new Error(`分发包包含非普通文件 ${entry.name}。`);
      return entry.isFile();
    })
    .map((entry) =>
      relative(stage, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
  if (paths.length + 1 > maxFiles) throw new Error("分发包超过 1000 个文件。");
  return paths.map((path) => {
    const file = join(stage, path);
    const bytes = lstatSync(file).size;
    if (bytes > maxFileBytes) throw new Error(`文件超过 5 MiB ${path}。`);
    const sha256 = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
    return { path, bytes, sha256 };
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      "source-sha": { type: "string" },
      version: { type: "string" },
      "skill-dir": { type: "string" },
      "team-config": { type: "string" },
      "instance-url": { type: "string" },
    },
  });
  const sha = values["source-sha"] ?? readGitHead();
  if (!sha || !/^[a-f0-9]{40}$/iu.test(sha))
    throw new Error("请通过 --source-sha 指定 40 位 Git 提交 SHA。");
  const sourceSha = sha.toLowerCase();
  if (values["source-sha"] !== undefined && values.version === undefined)
    throw new Error("使用 --source-sha 时必须同时提供 --version <semver>。");
  if (
    values["source-sha"] !== undefined &&
    (!values["team-config"]?.trim() || !values["instance-url"]?.trim())
  )
    throw new Error(
      "使用 --source-sha 时必须同时提供 --team-config 和 --instance-url。",
    );
  const version = values.version ?? "0.0.0-dev";
  if (!bundleVersion.safeParse(version).success)
    throw new Error("--version 必须是合法的 SemVer 2.0.0 版本，例如 1.0.0。");
  const skill = resolve(values["skill-dir"] ?? join(repo, skillPath));
  const out = resolve(values.out ?? join(repo, "build/agent"));
  const existing = lstatSync(out, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || readdirSync(out).length > 0))
    throw new Error("--out 必须是尚未创建的路径或空目录。");

  mkdirSync(dirname(out), { recursive: true });
  const parent = realpathSync(dirname(out));
  const stage = mkdtempSync(join(parent, ".bzt-agent-"));
  try {
    copySkill(stage, skill);
    if (values["team-config"] !== undefined)
      copyTeamConfig(stage, resolve(values["team-config"]));
    if (values["instance-url"] !== undefined)
      writeInstanceConfig(stage, values["instance-url"]);
    const result = await build({
      absWorkingDir: repo,
      entryPoints: ["dist/adapters/cli/bzt.js"],
      outfile: bundleName,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      external: ["node:*"],
      minify: false,
      legalComments: "eof",
      metafile: true,
      write: false,
      logLevel: "silent",
    });
    if (result.warnings.length)
      throw new Error(
        result.warnings.map((warning) => warning.text).join("\n"),
      );
    const [bundle] = result.outputFiles;
    const output = result.metafile.outputs[bundleName];
    if (result.outputFiles.length !== 1 || !bundle || !output)
      throw new Error("esbuild 未生成唯一的 bzt.mjs。");
    if (output.imports.some((item) => item.external && !isBuiltin(item.path)))
      throw new Error("bzt.mjs 存在未打入单文件的运行依赖。");
    writeFileSync(
      join(stage, payloadName),
      gzipSync(bundle.contents, gzipOptions),
    );
    writeFileSync(join(stage, "start.mjs"), launcher);
    writeFileSync(
      join(stage, "THIRD-PARTY-NOTICES.txt"),
      bundledNotices(output),
    );

    const files = listPayload(stage);
    const payloads = [
      {
        path: payloadName,
        target: bundleName,
        bytes: bundle.contents.length,
        sha256: createHash("sha256").update(bundle.contents).digest("hex"),
      },
    ];
    const manifest =
      JSON.stringify(
        { version, sourceSha, node: pkg.engines.node, files, payloads },
        null,
        2,
      ) + "\n";
    const manifestBytes = Buffer.byteLength(manifest);
    if (manifestBytes > maxFileBytes)
      throw new Error("MANIFEST.json 超过 5 MiB。");
    const totalBytes = files.reduce(
      (sum, file) => sum + file.bytes,
      manifestBytes,
    );
    if (totalBytes > maxTotalBytes) throw new Error("分发包超过 20 MiB。");
    writeFileSync(join(stage, manifestName), manifest);
    // Publish the directory only after every entry passes validation.
    const target = join(parent, basename(out));
    if (existing) rmdirSync(target);
    renameSync(stage, target);
    process.stdout.write(
      `分发包已构建，${files.length + 1} 个文件，${totalBytes} 字节。\n`,
    );
  } finally {
    if (
      lstatSync(stage, { throwIfNoEntry: false })?.isDirectory() &&
      dirname(realpathSync(stage)) === parent
    )
      rmSync(stage, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `构建 Agent 分发包失败。 ${error instanceof Error ? error.message : "未知错误。"}\n`,
  );
  process.exitCode = 1;
}
