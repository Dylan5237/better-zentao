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
import { build } from "esbuild";
import type { Metafile } from "esbuild";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { agentLoginSchema } from "../src/contracts/central-agent.ts";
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
const manifestName = "MANIFEST.json";
const maxFileBytes = 5 * 1024 ** 2;
const maxTotalBytes = 20 * 1024 ** 2;
const maxFiles = 1000;
const deferredBuiltins = new Map([
  ["node:sqlite", "DatabaseSync"],
  ["node:util", "isDeepStrictEqual, parseArgs, parseEnv, promisify"],
  ["node:zlib", "crc32, inflateRawSync"],
]);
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
  const target = join(stage, skillPath, rendererPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderer);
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

function listBundleFiles(stage: string) {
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
      "central-origin": { type: "string" },
      "central-instance": { type: "string" },
    },
  });
  const origin = values["central-origin"];
  const instance = values["central-instance"];
  let central;
  if (origin !== undefined || instance !== undefined) {
    const url = URL.parse(origin ?? "");
    const baseUrl = normalizeZentaoBaseUrl(
      values["instance-url"]?.trim() ?? "",
    )?.href;
    if (
      !url ||
      origin !== url.origin ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "127.0.0.1")
      ) ||
      !agentLoginSchema.shape.instanceId.safeParse(instance).success ||
      !agentLoginSchema.shape.baseUrl.safeParse(baseUrl).success ||
      !values["team-config"]?.trim()
    )
      throw new Error(
        "集中包须同时提供 --central-origin（HTTPS 裸源或 HTTP 127.0.0.1）、--central-instance、--instance-url 与 --team-config。",
      );
    central = { origin, instance, baseUrl };
  }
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
      // 集中包直接编译当前入口，避免旧 dist 缺少集中限制。
      entryPoints: [
        central ? "src/adapters/cli/bzt.ts" : "dist/adapters/cli/bzt.js",
      ],
      define: {
        __BZT_CENTRAL__: JSON.stringify(central ?? null),
        __BZT_BUNDLE_VERSION__: JSON.stringify(version),
      },
      outfile: bundleName,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      external: ["node:*"],
      plugins: [
        {
          name: "defer-new-node-apis",
          setup(builder) {
            // Bundling flattens static imports in run-cli's deferred module graph.
            // Keep built-ins with newer exports behind bzt's Node preflight.
            builder.onResolve({ filter: /^node:/ }, ({ kind, path }) =>
              kind === "import-statement" && deferredBuiltins.has(path)
                ? { path, namespace: "bzt-deferred" }
                : undefined,
            );
            builder.onLoad(
              { filter: /^node:/, namespace: "bzt-deferred" },
              ({ path }) => {
                const names = deferredBuiltins.get(path);
                if (!names) return;
                return {
                  contents: `
                    import { createRequire } from "node:module";
                    export const { ${names} } = createRequire(import.meta.url)(${JSON.stringify(path)});
                  `,
                };
              },
            );
          },
        },
      ],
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
    writeFileSync(join(stage, bundleName), bundle.contents);
    writeFileSync(
      join(stage, "THIRD-PARTY-NOTICES.txt"),
      bundledNotices(output),
    );

    const files = listBundleFiles(stage);
    const manifest =
      JSON.stringify(
        { version, sourceSha, node: pkg.engines.node, files },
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
