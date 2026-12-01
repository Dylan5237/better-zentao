import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import packageJson from "../../package.json" with { type: "json" };

const repo = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repo, "scripts/build-agent-bundle.ts");
const sourceSha = "9d1c9b624207a415aa5f6eb9871ade0a1ebb24e2";
const releaseVersion = "1.0.0";
const rendererSha =
  "18b4e7d794bc0d890608ba4bd88421c01d3783415559ac31d5181565d556b0c6";
const renderer = "scripts/am.mjs";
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
const teamConfig = '{ "version": 1 }\r\n';
const instanceUrl = "http://127.0.0.1:9";
const credentialsEnv = {
  ZENTAO_BASE_URL: instanceUrl,
  ZENTAO_ACCOUNT: "placeholder",
  ZENTAO_PASSWORD: "placeholder",
};
const blockNetwork =
  "data:text/javascript," +
  encodeURIComponent(String.raw`globalThis.fetch = () => {
    process.stderr.write("UNEXPECTED_FETCH\n");
    throw new Error("离线测试禁止发送请求。");
  };`);
let fixture: string;
let skillDir: string;
let out: string;

beforeEach(() => {
  fixture = mkdtempSync(join(realpathSync(tmpdir()), "bzt-agent-test-"));
  skillDir = join(fixture, "skill");
  out = join(fixture, "agent");
  for (const path of skillFiles) {
    mkdirSync(dirname(join(skillDir, path)), { recursive: true });
    writeFileSync(join(skillDir, path), "测试资源 " + path + "\n");
  }
  mkdirSync(join(skillDir, "scripts"));
  writeFileSync(
    join(skillDir, renderer),
    readFileSync(join(repo, skillPath, renderer)),
  );
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

function sha256(content: Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

function runBundle(...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: fixture,
    encoding: "utf8",
    timeout: 40_000,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  return result;
}

function expectSuccess(result: ReturnType<typeof runBundle>) {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
}

function runPlainBundle(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ["--import", blockNetwork, join(out, "bzt.mjs"), ...args],
    {
      cwd: fixture,
      encoding: "utf8",
      timeout: 40_000,
      windowsHide: true,
      env: {
        HOME: fixture,
        USERPROFILE: fixture,
        BZT_HOME: join(fixture, "state"),
        SystemRoot: process.env.SystemRoot,
        ...credentialsEnv,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).not.toContain("UNEXPECTED_FETCH");
  return result;
}

it("FX1-F9 明文分发已知资源，清单和第三方许可与实物一致", () => {
  const team = join(fixture, "team.json");
  writeFileSync(join(skillDir, "scripts/dev-only.txt"), "仅开发使用");
  writeFileSync(team, teamConfig);
  expectSuccess(
    runBundle(
      "--out",
      out,
      "--skill-dir",
      skillDir,
      "--source-sha",
      sourceSha,
      "--version",
      releaseVersion,
      "--team-config",
      team,
      "--instance-url",
      instanceUrl,
    ),
  );
  const paths = readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(out, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
  expect(paths).toEqual(
    [
      "MANIFEST.json",
      "THIRD-PARTY-NOTICES.txt",
      "bzt.mjs",
      "config/instance.json",
      "config/team.json",
      ...skillFiles.map((path) => skillPath + "/" + path),
      skillPath + "/" + renderer,
    ].sort(),
  );
  expect(readFileSync(join(out, "config/team.json"), "utf8")).toBe(teamConfig);
  expect(
    JSON.parse(readFileSync(join(out, "config/instance.json"), "utf8")),
  ).toEqual({
    baseUrl: instanceUrl,
  });
  const rendererBytes = readFileSync(join(out, skillPath, renderer));
  expect(rendererBytes).toEqual(readFileSync(join(skillDir, renderer)));
  expect(sha256(rendererBytes)).toBe(rendererSha);
  const manifest: unknown = JSON.parse(
    readFileSync(join(out, "MANIFEST.json"), "utf8"),
  );
  expect(manifest).toEqual({
    version: releaseVersion,
    sourceSha,
    node: packageJson.engines.node,
    files: paths
      .filter((path) => path !== "MANIFEST.json")
      .map((path) => {
        const content = readFileSync(join(out, path));
        return { path, bytes: content.length, sha256: sha256(content) };
      }),
  });
  const notices = readFileSync(join(out, "THIRD-PARTY-NOTICES.txt"), "utf8");
  expect(notices).toMatch(/@modelcontextprotocol\/sdk@\d.*MIT/u);
  expect(notices).toMatch(/zod@\d.*MIT/u);
  expect(notices).toContain("Permission is hereby granted");
  expect(notices).not.toContain("esbuild@");
});

it.each([...skillFiles, renderer])(
  "缺少必需 Skill 资产 %s 时失败且不产出分发目录",
  (path) => {
    unlinkSync(join(skillDir, path));
    const result = runBundle("--out", out, "--skill-dir", skillDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(path);
    expect(existsSync(out)).toBe(false);
  },
);

it("渲染器 SHA-256 不匹配时失败且不产出分发目录", () => {
  writeFileSync(join(skillDir, renderer), "被修改的渲染器");
  const result = runBundle("--out", out, "--skill-dir", skillDir);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("SHA-256");
  expect(existsSync(out)).toBe(false);
});

it("显式指定来源提交时必须提供版本", () => {
  const result = runBundle(
    "--out",
    out,
    "--skill-dir",
    skillDir,
    "--source-sha",
    sourceSha,
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--version");
  expect(existsSync(out)).toBe(false);
});

it.each(["--team-config", "--instance-url"])(
  "正式分发缺少 %s 时失败",
  (missing) => {
    const team = join(fixture, "team.json");
    writeFileSync(team, teamConfig);
    const provided =
      missing === "--team-config"
        ? ["--instance-url", instanceUrl]
        : ["--team-config", team];
    const result = runBundle(
      "--out",
      out,
      "--source-sha",
      sourceSha,
      "--version",
      releaseVersion,
      ...provided,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(missing);
    expect(existsSync(out)).toBe(false);
  },
);

it.each([
  "relative",
  "https://placeholder@fixture.test",
  "https://fixture.test/" + "a".repeat(4096),
])("拒绝无效或过大的实例配置 %#", (url) => {
  const result = runBundle("--out", out, "--instance-url", url);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--instance-url");
  expect(result.stderr).not.toContain(url);
  expect(existsSync(out)).toBe(false);
});

it.each(["v1.0.0", "1.00.0", "1.0.0-01"])(
  "拒绝非 SemVer 版本 %s",
  (version) => {
    const result = runBundle("--out", out, "--version", version);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SemVer");
    expect(existsSync(out)).toBe(false);
  },
);

it("重复打包得到相同清单和 bundle 哈希，默认来源为仓库 HEAD", () => {
  const other = join(fixture, "other");
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    timeout: 40_000,
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const team = join(fixture, "team.json");
  writeFileSync(team, teamConfig);
  const config = ["--team-config", team, "--instance-url", instanceUrl];
  expectSuccess(runBundle("--out", out, ...config));
  expectSuccess(
    runBundle(
      "--out",
      other,
      "--source-sha",
      head,
      "--version",
      "0.0.0-dev",
      ...config,
    ),
  );
  const manifest = readFileSync(join(out, "MANIFEST.json"));
  const metadata: unknown = JSON.parse(manifest.toString());
  expect(metadata).toMatchObject({ sourceSha: head, version: "0.0.0-dev" });
  expect(manifest).toEqual(readFileSync(join(other, "MANIFEST.json")));
  expect(sha256(readFileSync(join(out, "bzt.mjs")))).toBe(
    sha256(readFileSync(join(other, "bzt.mjs"))),
  );
});

it("FX1-F9 plain bundle runs offline doctor", () => {
  expectSuccess(runBundle("--out", out, "--skill-dir", skillDir));
  const result = runPlainBundle("doctor");
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, missingEnv: [] });
});

it("FX2-G4 single-file preflight precedes newer Node built-ins", () => {
  expectSuccess(runBundle("--out", out, "--skill-dir", skillDir));
  const forbiddenSqlite =
    "data:text/javascript," +
    encodeURIComponent(`
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (["node:sqlite", "node:util", "node:zlib"].includes(specifier))
        throw new Error("BUILTIN_LOADED_BEFORE_PREFLIGHT");
      return next(specifier, context);
    } });
    Object.defineProperty(process.versions, "node", { value: "18.19.0" });
  `);
  for (const args of [[], ["--json"]]) {
    const result = spawnSync(
      process.execPath,
      ["--import", forbiddenSqlite, join(out, "bzt.mjs"), "setup", ...args],
      { cwd: fixture, encoding: "utf8", timeout: 40_000, windowsHide: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stdout + result.stderr).not.toContain(
      "BUILTIN_LOADED_BEFORE_PREFLIGHT",
    );
    if (args.length)
      expect(JSON.parse(result.stdout).code).toBe("NODE_UNSUPPORTED");
    else expect(result.stderr).toContain("NODE_UNSUPPORTED");
  }
}, 60_000);

it("FX2-G6 single-file install-agent previews the bundled Skill", () => {
  expectSuccess(runBundle("--out", out, "--skill-dir", skillDir));
  const result = runPlainBundle(
    "install-agent",
    "workbuddy",
    "--dry-run",
    "--json",
  );
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: true,
    dryRun: true,
    skill: { files: expect.arrayContaining(["SKILL.md", renderer]) },
  });
  expect(existsSync(join(fixture, ".workbuddy"))).toBe(false);
}, 60_000);

it("FX1-F9 plain bundle completes stdio initialize and tools/list offline", async () => {
  expectSuccess(runBundle("--out", out, "--skill-dir", skillDir));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", blockNetwork, join(out, "bzt.mjs"), "mcp"],
    cwd: out,
    env: {
      HOME: fixture,
      USERPROFILE: fixture,
      BZT_HOME: join(fixture, "state"),
      ...credentialsEnv,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: "bzt-agent-test", version: "1.0.0" });
  try {
    await client.connect(transport, { timeout: 40_000 });
    expect(client.getServerVersion()?.name).toBe("better-zentao");
    const { tools } = await client.listTools({}, { timeout: 40_000 });
    expect(tools).toHaveLength(19);
  } finally {
    await client.close();
  }
  expect(stderr).not.toContain("UNEXPECTED_FETCH");
});

it("单文件超出 5 MiB 时失败且不会留下分发目录", () => {
  writeFileSync(join(skillDir, "SKILL.md"), Buffer.alloc(5 * 1024 ** 2 + 1));
  const result = runBundle("--out", out, "--skill-dir", skillDir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("5 MiB");
  expect(existsSync(out)).toBe(false);
});

it("拒绝经由符号链接读取必需 Skill 资源", () => {
  const linked = join(fixture, "linked");
  renameSync(join(skillDir, "scripts"), linked);
  symlinkSync(linked, join(skillDir, "scripts"), "junction");
  const result = runBundle("--out", out, "--skill-dir", skillDir);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("符号链接");
  expect(existsSync(out)).toBe(false);
});
