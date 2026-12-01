import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { protectFixture } from "../helpers/setup-private-file.ts";

const command = fileURLToPath(
  new URL("../../dist/adapters/cli/bzt.js", import.meta.url),
);
const sourceSkill = fileURLToPath(
  new URL("../../skills/better-zentao", import.meta.url),
);
const oldEntry = join(
  sourceSkill,
  "..",
  "..",
  "old",
  "dist",
  "adapters",
  "cli",
  "bzt.js",
);
const secret = "synthetic-setup-integration-secret";
const baseUrl = "https://fixture.test";
let homeDir: string;
let config: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "bzt-setup-cli-"));
  config = join(homeDir, "team.json");
  writeFileSync(config, "{}");
});
afterEach(() => rmSync(homeDir, { recursive: true, force: true }));

function run(args: string[], unsupported = false) {
  const blockNetwork =
    `globalThis.fetch = () => {
    process.stderr.write("UNEXPECTED_FETCH\\n");
    throw new Error("offline only");
  };` +
    (unsupported
      ? 'Object.defineProperty(process.versions, "node", {value:"22.23.4"});'
      : "");
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(blockNetwork),
      command,
      "setup",
      "--home",
      homeDir,
      "--json",
      ...args,
    ],
    {
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        TEMP: homeDir,
        TMP: homeDir,
        SystemRoot: process.env.SystemRoot,
        ZENTAO_BASE_URL: baseUrl,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).not.toContain("UNEXPECTED_FETCH");
  expect(result.stdout + result.stderr).not.toContain(secret);
  return result;
}

it("SETUP-01 installs via the compiled CLI into an isolated WorkBuddy directory", () => {
  const result = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--skip-credentials",
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: true,
    status: "installed",
    credentialStatus: "skipped",
    plan: { agent: "workbuddy", configSource: "explicit" },
    verification: { assets: "passed", offline: "passed", live: "skipped" },
    next: "新开一个会话说：帮我梳理本月绩效，先不要提交",
  });
});

it("SETUP-01 upgrades the old Skill and preserves the exact managed credential argument and other keys", () => {
  const host = join(homeDir, ".workbuddy");
  const skill = join(host, "skills", "better-zentao");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "old");
  const envFile = join(homeDir, "protected.env");
  const original = `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`;
  writeFileSync(envFile, original);
  protectFixture(envFile);
  const credentialArg = "--env-file=" + envFile;
  const registration = join(host, "mcp.json");
  const unrelated = { command: "other", args: ["keep"] };
  writeFileSync(
    registration,
    JSON.stringify({
      keep: true,
      mcpServers: {
        other: unrelated,
        "better-zentao": {
          type: "stdio",
          command: process.execPath,
          args: [credentialArg, oldEntry, "mcp"],
          env: { BZT_CONFIG: config, CUSTOM_FLAG: "keep" },
        },
      },
    }),
  );
  const result = run(["--skip-credentials"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "upgraded",
    credentialStatus: "reused",
    plan: { agent: "workbuddy", configSource: "existing-registration" },
  });
  expect(JSON.parse(readFileSync(registration, "utf8"))).toEqual({
    keep: true,
    mcpServers: {
      other: unrelated,
      "better-zentao": {
        type: "stdio",
        command: process.execPath,
        args: [credentialArg, command, "mcp"],
        env: {
          BZT_CONFIG: config,
          CUSTOM_FLAG: "keep",
          BZT_SETUP_TARGET: baseUrl + "/",
        },
      },
    },
  });
  expect(readFileSync(envFile, "utf8")).toBe(original);
  expect(existsSync(join(skill, "references", "html-review.md"))).toBe(true);
  expect(JSON.parse(run(["--skip-credentials"]).stdout)).toMatchObject({
    status: "unchanged",
  });
}, 60_000);

it("SETUP-04 rejects a conflicting legacy target before changing registration or authenticating", () => {
  const host = join(homeDir, ".workbuddy");
  mkdirSync(host);
  const registration = join(host, "mcp.json");
  const envFile = join(homeDir, "protected.env");
  writeFileSync(
    envFile,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(envFile);
  const old = JSON.stringify({
    mcpServers: {
      "better-zentao": {
        type: "stdio",
        command: process.execPath,
        args: ["--env-file=" + envFile, oldEntry, "mcp"],
        env: {
          BZT_CONFIG: config,
          ZENTAO_BASE_URL: "https://other.fixture.test",
        },
      },
    },
  });
  writeFileSync(registration, old);
  const setup = run([]);
  expect(setup.status).toBe(1);
  expect(JSON.parse(setup.stdout)).toMatchObject({
    code: "CREDENTIAL_INSTANCE_MISMATCH",
  });
  expect(readFileSync(registration, "utf8")).toBe(old);
});

it("SETUP-04 MCP rejects an inherited address that differs from the protected file", () => {
  const path = join(homeDir, "protected.env");
  writeFileSync(
    path,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(path);
  const preload =
    'globalThis.fetch = () => { throw new Error("UNEXPECTED_FETCH"); };';
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      "--env-file=" + path,
      command,
      "mcp",
    ],
    {
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        TEMP: homeDir,
        TMP: homeDir,
        SystemRoot: process.env.SystemRoot,
        ZENTAO_BASE_URL: "https://other.fixture.test",
        BZT_CONFIG: config,
        BZT_SETUP_TARGET: baseUrl,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("CREDENTIAL_INSTANCE_MISMATCH");
  expect(result.stderr).not.toContain(secret);
  expect(result.stderr).not.toContain("UNEXPECTED_FETCH");
});

it("SETUP-04 upgrades a managed single-file registration between version directories", () => {
  const source = [
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--skill-dir",
    sourceSkill,
    "--skip-credentials",
  ];
  const installVersion = (version: string) => {
    const entry = join(
      homeDir,
      ".better-zentao",
      "app",
      version,
      "agent",
      "bzt.mjs",
    );
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "");
    const result = run([...source, "--entry", entry]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return { entry, output: JSON.parse(result.stdout) };
  };
  expect(installVersion("1.0.0").output).toMatchObject({ status: "installed" });
  const upgraded = installVersion("1.0.1");
  expect(upgraded.output).toMatchObject({ status: "upgraded" });
  expect(
    readFileSync(join(homeDir, ".workbuddy", "mcp.json"), "utf8"),
  ).toContain(JSON.stringify(upgraded.entry));
}, 60_000);

it("SETUP-02 reports an unsupported Node as exit 2 before filesystem changes", () => {
  const result = run([], true);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    code: "NODE_UNSUPPORTED",
  });
  expect(result.stdout).toContain("Node 24.x");
  expect(readdirSync(homeDir)).toEqual(["team.json"]);
});

it("SETUP-03 dry-run returns only the plan and writes nothing", () => {
  const result = run(["--agent", "workbuddy", "--config", config, "--dry-run"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: true,
    dryRun: true,
    status: "planned",
    plan: {
      agent: "workbuddy",
      installStatus: "installed",
      credentialSource: "initialize",
    },
  });
  expect(readdirSync(homeDir)).toEqual(["team.json"]);
});

it("SETUP-03 rejects an invalid compressed asset without publishing any files", () => {
  const corrupt = join(homeDir, "corrupt-skill");
  cpSync(sourceSkill, corrupt, { recursive: true });
  rmSync(join(corrupt, "scripts", "am.mjs"));
  writeFileSync(
    join(corrupt, "scripts", "am.mjs.gz"),
    gzipSync("valid gzip, wrong renderer"),
  );
  const result = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--skill-dir",
    corrupt,
    "--skip-credentials",
  ]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    code: "SKILL_ASSET_INVALID",
  });
  expect(existsSync(join(homeDir, ".workbuddy"))).toBe(false);
});

it("SETUP-01 installs from the distribution launcher and registers the extracted entry", () => {
  const bundle = join(homeDir, "agent bundle");
  const build = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../scripts/build-agent-bundle.ts", import.meta.url),
      ),
      "--out",
      bundle,
      "--team-config",
      config,
      "--instance-url",
      baseUrl,
    ],
    { encoding: "utf8", timeout: 25_000, windowsHide: true },
  );
  expect(build.error).toBeUndefined();
  expect(build.status, build.stderr).toBe(0);

  const preload =
    'globalThis.fetch = () => { process.stderr.write("UNEXPECTED_FETCH\\n"); throw new Error("offline only"); };';
  const entry = join(bundle, "bzt.mjs");
  expect(existsSync(entry)).toBe(false);
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      join(bundle, "start.mjs"),
      "setup",
      "--agent",
      "workbuddy",
      "--skip-credentials",
      "--json",
    ],
    {
      cwd: homeDir,
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        TEMP: homeDir,
        TMP: homeDir,
        SystemRoot: process.env.SystemRoot,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stderr).not.toContain("UNEXPECTED_FETCH");
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "installed",
    plan: { configSource: "bundle" },
    verification: { assets: "passed", offline: "passed", live: "skipped" },
  });
  expect(existsSync(entry)).toBe(true);
  expect(
    JSON.parse(readFileSync(join(homeDir, ".workbuddy", "mcp.json"), "utf8")),
  ).toMatchObject({
    mcpServers: {
      "better-zentao": {
        command: process.execPath,
        args: [entry, "mcp"],
        env: {
          BZT_CONFIG: join(bundle, "config", "team.json"),
          BZT_SETUP_TARGET: baseUrl + "/",
        },
      },
    },
  });
}, 60_000);
