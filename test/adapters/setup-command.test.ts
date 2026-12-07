import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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

function run(
  args: string[],
  unsupported = false,
  extraPreload = "",
  { cwd, json = true }: { cwd?: string; json?: boolean } = {},
) {
  const blockNetwork =
    `globalThis.fetch = () => {
    process.stderr.write("UNEXPECTED_FETCH\\n");
    throw new Error("offline only");
  };` +
    (unsupported
      ? 'Object.defineProperty(process.versions, "node", {value:"22.23.4"});'
      : "") +
    extraPreload;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(blockNetwork),
      command,
      "setup",
      "--home",
      homeDir,
      ...(json ? ["--json"] : []),
      ...args,
    ],
    {
      encoding: "utf8",
      cwd,
      timeout: 40_000,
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

it("FX1-F1 WorkBuddy upgrades with its own account while Codex has a different account", () => {
  const paths = ["codex", "buddy"].map((account) => {
    const path = join(homeDir, account + ".env");
    writeFileSync(
      path,
      `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=${account}\nZENTAO_PASSWORD=${secret}\n`,
    );
    protectFixture(path);
    return "--env-file=" + path;
  });
  mkdirSync(join(homeDir, ".codex"));
  mkdirSync(join(homeDir, ".workbuddy"));
  writeFileSync(
    join(homeDir, ".codex/config.toml"),
    '[mcp_servers.better-zentao]\ncommand = "node"\nargs = ' +
      JSON.stringify([paths[0], oldEntry, "mcp"]) +
      "\n",
  );
  const registration = join(homeDir, ".workbuddy/mcp.json");
  writeFileSync(
    registration,
    JSON.stringify({
      mcpServers: {
        "better-zentao": {
          command: "node",
          args: [paths[1], oldEntry, "mcp"],
        },
      },
    }),
  );
  const result = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--skip-credentials",
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(
    JSON.parse(readFileSync(registration, "utf8")).mcpServers["better-zentao"]
      .args,
  ).toEqual([paths[1], command, "mcp"]);
}, 80_000);

it.each([
  "relative",
  ...(process.platform === "win32" ? ["drive-less rooted"] : []),
])(
  "WorkBuddy keeps its account with a %s credential path",
  (kind) => {
    const fallback = join(homeDir, ".better-zentao", "credentials.env");
    const old = join(homeDir, "old.env");
    mkdirSync(dirname(fallback));
    for (const [path, account] of [
      [fallback, "default"],
      [old, "original"],
    ] as const) {
      writeFileSync(
        path,
        `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=${account}\nZENTAO_PASSWORD=${secret}\n`,
      );
      protectFixture(path);
    }
    const host = join(homeDir, ".workbuddy");
    mkdirSync(host);
    const path = join(host, "mcp.json");
    const reference =
      kind === "relative" ? "old.env" : old.slice(parse(old).root.length - 1);
    const entry = {
      command: "node",
      args: ["--env-file", reference, oldEntry, "mcp"],
    };
    const original = JSON.stringify({ mcpServers: { "better-zentao": entry } });
    const installerCwd =
      [process.cwd(), process.env.SystemRoot].find(
        (dir) =>
          dir &&
          parse(dir).root.toLowerCase() !== parse(old).root.toLowerCase(),
      ) ?? process.cwd();
    writeFileSync(path, original);
    const args = ["--agent", "workbuddy", "--config", config];
    for (const flags of [
      ["--dry-run"],
      ["--skip-credentials"],
      ["--relogin", "--dry-run"],
    ]) {
      const result = run([...args, ...flags], false, "", { cwd: installerCwd });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        code: "INVALID_INPUT",
        message: expect.stringContaining("--credentials"),
      });
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(readdirSync(host)).toEqual(["mcp.json"]);
    }
    const preview = run([...args, "--credentials", old, "--dry-run"]);
    expect(preview.status, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout).plan.credentialSource).toBe("explicit");
    expect(JSON.parse(preview.stdout)).not.toHaveProperty("next");
    if (kind === "drive-less rooted") {
      const ambiguous = run(
        [...args, "--credentials", reference, "--dry-run"],
        false,
        "",
        { cwd: homeDir },
      );
      expect(ambiguous.status, ambiguous.stdout).toBe(2);
      expect(JSON.parse(ambiguous.stdout).code).toBe("INVALID_INPUT");
    }
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: { "better-zentao": { ...entry, cwd: homeDir } },
      }),
    );
    for (const flag of ["--dry-run", "--skip-credentials"]) {
      const result = run([...args, flag], false, "", { cwd: installerCwd });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).plan.credentialSource).toBe(
        "mcp-env-file",
      );
    }
    expect(
      JSON.parse(readFileSync(path, "utf8")).mcpServers["better-zentao"],
    ).toMatchObject({
      args: ["--env-file", reference, command, "mcp"],
      cwd: homeDir,
    });
  },
  100_000,
);

it("FX1-F1 Codex reuses an env file relative to its configured cwd", () => {
  const cwd = join(homeDir, ".codex", "workspace");
  mkdirSync(cwd, { recursive: true });
  const path = join(cwd, "relative.env");
  writeFileSync(
    path,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=codex\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(path);
  const registration = join(homeDir, ".codex/config.toml");
  writeFileSync(
    registration,
    '[mcp_servers.better-zentao]\ncommand = "node"\ncwd = "workspace"\nargs = ' +
      JSON.stringify(["--env-file", "relative.env", oldEntry, "mcp"]) +
      "\n",
  );
  const result = run([
    "--agent",
    "codex",
    "--config",
    config,
    "--skip-credentials",
  ]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).plan.credentialSource).toBe("mcp-env-file");
  expect(readFileSync(registration, "utf8")).toContain(
    JSON.stringify(["--env-file", "relative.env", command, "mcp"]),
  );
}, 60_000);

it("FX1-F2 setup rejects a junction before publishing any host file", () => {
  const external = join(homeDir, "other");
  const host = join(homeDir, ".codex");
  mkdirSync(external);
  mkdirSync(host);
  symlinkSync(
    external,
    join(host, "skills"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const result = run([
    "--agent",
    "codex",
    "--config",
    config,
    "--skip-credentials",
  ]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).code).toBe("TARGET_PATH_LINKED");
  expect(readdirSync(external)).toEqual([]);
  expect(readdirSync(host)).toEqual(["skills"]);
});

it.skipIf(process.platform !== "win32")(
  "CR-012 Windows 路径检查无法完成时不安装",
  () => {
    const host = join(homeDir, ".workbuddy");
    mkdirSync(host);
    const preload = `process.env.SystemRoot = ${JSON.stringify(join(homeDir, "no-windows"))};`;
    const result = run(
      ["--agent", "workbuddy", "--config", config, "--skip-credentials"],
      false,
      preload,
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: "SECURITY_CHECK_UNAVAILABLE",
    });
    expect(readdirSync(host)).toEqual([]);
  },
);

it.each(["workbuddy", "codex"])(
  "FX1-F4 %s rejects a new target even with skipped credentials",
  (agent) => {
    const args = ["--agent", agent, "--config", config, "--skip-credentials"];
    const first = run(args);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const registration = join(
      homeDir,
      agent === "codex" ? ".codex/config.toml" : ".workbuddy/mcp.json",
    );
    const original = readFileSync(registration, "utf8");
    writeFileSync(
      join(homeDir, "instance.json"),
      JSON.stringify({ baseUrl: "https://other.fixture.test" }),
    );
    const next = run(args);
    expect(next.status).toBe(1);
    expect(JSON.parse(next.stdout).code).toBe("CREDENTIAL_INSTANCE_MISMATCH");
    expect(readFileSync(registration, "utf8")).toBe(original);
  },
  80_000,
);

it("FX1-F7 rejects explicit credentials together with the skip flag", () => {
  const file = join(homeDir, "valid.env");
  writeFileSync(
    file,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=tester\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(file);
  const result = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--credentials",
    file,
    "--skip-credentials",
    "--dry-run",
  ]);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).code).toBe("INVALID_INPUT");
  expect(existsSync(join(homeDir, ".workbuddy"))).toBe(false);
}, 60_000);

it.each(["unchanged", "edited", "restored"])(
  "FX2-G1 recovers a force-stopped installation with %s targets",
  async (state) => {
    const host = join(homeDir, ".codex");
    const skill = join(host, "skills", "better-zentao");
    const registration = join(host, "config.toml");
    const guide = join(host, "AGENTS.md");
    mkdirSync(skill, { recursive: true });
    const original =
      '[mcp_servers.better-zentao]\ncommand = "bzt"\nargs = ["mcp"]\n';
    writeFileSync(registration, original);
    writeFileSync(guide, "original guide");
    writeFileSync(join(skill, "SKILL.md"), "original skill");
    const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(registration)}) {
        process.stdout.write("config-published\\n");
        await new Promise(() => { setInterval(() => {}, 1000); });
      }
    };
    syncBuiltinESMExports();
  `;
    const args = ["--agent", "codex", "--config", config, "--skip-credentials"];
    const child = spawn(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(preload),
        command,
        "setup",
        "--json",
        ...args,
      ],
      {
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          ZENTAO_BASE_URL: baseUrl,
          SystemRoot: process.env.SystemRoot,
        },
      },
    );
    const interrupted = await new Promise<boolean>((done, reject) => {
      let published = false;
      const timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => {
        if (!chunk.toString().includes("config-published")) return;
        published = child.kill("SIGKILL");
      });
      child.once("close", () => {
        clearTimeout(timer);
        done(published);
      });
    });
    expect(interrupted).toBe(true);
    expect(readFileSync(registration, "utf8")).not.toBe(original);
    expect(readFileSync(guide, "utf8")).toBe("original guide");
    expect(readFileSync(join(skill, "SKILL.md"), "utf8")).not.toBe(
      "original skill",
    );
    if (state === "edited") {
      const manualConfig =
        readFileSync(registration, "utf8") +
        '\n[mcp_servers.manual]\ncommand = "manual"\n';
      writeFileSync(registration, manualConfig);
      writeFileSync(join(skill, "manual.md"), "manual skill");
      const lock = join(host, "skills", ".bzt-install-lock");
      const stages = readdirSync(host).filter((name) =>
        name.startsWith(".bzt-install-"),
      );
      const owner = readdirSync(lock).find((name) =>
        name.startsWith("owner-"),
      )!;
      const preview = run([...args, "--dry-run"]);
      expect(preview.status).toBe(1);
      expect(
        readdirSync(join(host, "skills")).some((name) =>
          name.startsWith(".bzt-install-backup-"),
        ),
      ).toBe(false);
      const retry = run(args);
      expect(retry.status, retry.stdout + retry.stderr).toBe(1);
      const result = JSON.parse(retry.stdout);
      expect(result.code).toBe("INSTALL_INTERRUPTED");
      const backups = readdirSync(join(host, "skills")).filter((name) =>
        name.startsWith(".bzt-install-backup-"),
      );
      expect(backups).toHaveLength(1);
      const backup = join(host, "skills", backups[0]!);
      expect(result.message).toContain(backup);
      expect(readFileSync(registration, "utf8")).toBe(manualConfig);
      expect(readFileSync(join(skill, "manual.md"), "utf8")).toBe(
        "manual skill",
      );
      expect(readFileSync(guide, "utf8")).toBe("original guide");
      expect(existsSync(join(lock, owner))).toBe(true);
      expect(existsSync(join(backup, ".bzt-install-lock", owner))).toBe(true);
      expect(
        existsSync(join(backup, ".bzt-install-lock", "transaction.json")),
      ).toBe(true);
      const archived = readdirSync(backup, { recursive: true }).map(String);
      expect(archived.some((path) => path.endsWith("manual.md"))).toBe(true);
      expect(archived.some((path) => path.endsWith("config.toml"))).toBe(true);
      expect(archived.some((path) => path.endsWith("AGENTS.md"))).toBe(true);
      for (const stage of stages)
        expect(archived.some((path) => path.endsWith(stage))).toBe(true);
      return;
    }
    if (state === "restored") writeFileSync(registration, original);
    const preview = run([...args, "--dry-run"]);
    expect(JSON.parse(preview.stdout).plan).toMatchObject({
      skillChanged: true,
      mcpStatus: "upgraded",
    });
    if (state === "unchanged")
      expect(readFileSync(registration, "utf8")).not.toBe(original);
    const retry = run(
      args,
      false,
      `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      await rename(from, to);
      if (to === ${JSON.stringify(registration)} && fs.readFileSync(to, "utf8") === ${JSON.stringify(original)})
        process.stderr.write("original-restored\\n");
    };
    syncBuiltinESMExports();
  `,
    );
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    if (state === "unchanged")
      expect(retry.stderr).toContain("original-restored");
    else expect(retry.stderr).not.toContain("original-restored");
    expect(readFileSync(guide, "utf8")).toContain("better-zentao:start");
    expect(readdirSync(host).sort()).toEqual([
      "AGENTS.md",
      "config.toml",
      "skills",
    ]);
    expect(readdirSync(join(host, "skills"))).toEqual(["better-zentao"]);
  },
  130_000,
);

it("FX2-G2 retains an insecure WorkBuddy reference despite a different default account", () => {
  const state = join(homeDir, ".better-zentao");
  const host = join(homeDir, ".workbuddy");
  mkdirSync(state);
  mkdirSync(host);
  const unsafe = join(host, "old.env");
  const defaults = join(state, "credentials.env");
  for (const [path, account] of [
    [unsafe, "original"],
    [defaults, "other"],
  ] as const) {
    writeFileSync(
      path,
      `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=${account}\nZENTAO_PASSWORD=${secret}\n`,
    );
    protectFixture(path);
  }
  if (process.platform === "win32")
    execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      [unsafe, "/grant", "*S-1-1-0:(R)"],
      { windowsHide: true, timeout: 40_000 },
    );
  else chmodSync(unsafe, 0o644);
  const registration = join(host, "mcp.json");
  const flag = "--env-file=" + unsafe;
  writeFileSync(
    registration,
    JSON.stringify({
      mcpServers: {
        "better-zentao": { command: "node", args: [flag, oldEntry, "mcp"] },
      },
    }),
  );
  const args = ["--agent", "workbuddy", "--config", config];
  const result = run(args);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    warnings: [{ code: "CREDENTIAL_FILE_INSECURE", path: unsafe }],
    verification: { live: "skipped" },
  });
  expect(
    JSON.parse(readFileSync(registration, "utf8")).mcpServers["better-zentao"]
      .args,
  ).toEqual([flag, command, "mcp"]);
  const human = run(args, false, "", { json: false });
  expect(human.status).toBe(0);
  expect(human.stderr).toContain("CREDENTIAL_FILE_INSECURE");
  expect(human.stderr).toContain(unsafe);
  expect(human.stderr).toContain("--credentials");
}, 100_000);

it.each([false, true])(
  "CR-012 拒绝保留指向目录的旧凭据引用（跳过初始化=%s）",
  (skip) => {
    const host = join(homeDir, ".workbuddy");
    mkdirSync(host);
    const directory = join(homeDir, "old.env");
    mkdirSync(directory);
    const registration = join(host, "mcp.json");
    const before = JSON.stringify({
      mcpServers: {
        "better-zentao": {
          command: "node",
          args: ["--env-file=" + directory, oldEntry, "mcp"],
        },
      },
    });
    writeFileSync(registration, before);
    const result = run([
      "--agent",
      "workbuddy",
      "--config",
      config,
      ...(skip ? ["--skip-credentials"] : []),
    ]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "INSTALL_FAILED" });
    expect(result.stdout).not.toContain("CREDENTIAL_FILE_INSECURE");
    expect(readFileSync(registration, "utf8")).toBe(before);
    expect(existsSync(join(host, "skills"))).toBe(false);
  },
);

it("FX2-G5 Claude upgrades only the selected project registration and otherwise reports the project", () => {
  const project = join(homeDir, "project");
  mkdirSync(project);
  const credential = join(project, "existing.env");
  writeFileSync(
    credential,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=claude\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(credential);
  const path = join(project, ".mcp.json");
  const other = { command: "other", args: [] };
  const original = JSON.stringify({
    mcpServers: {
      "better-zentao": {
        command: "node",
        args: ["--env-file", "existing.env", oldEntry, "mcp"],
        env: { BZT_CONFIG: config },
      },
      other,
    },
  });
  writeFileSync(path, original);
  const args = ["--agent", "claude", "--skip-credentials"];
  const preview = run([...args, "--config", config, "--dry-run"], false, "", {
    cwd: project,
  });
  expect(preview.status, preview.stdout + preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout).plan.warnings).toEqual([
    expect.objectContaining({ code: "CLAUDE_PROJECT_AVAILABLE" }),
  ]);
  expect(readFileSync(path, "utf8")).toBe(original);
  const result = run([...args, "--project", project], false, "", {
    cwd: homeDir,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).plan).toMatchObject({
    configSource: "existing-registration",
    credentialSource: "mcp-env-file",
    mcpStatus: "upgraded",
  });
  expect(JSON.parse(readFileSync(path, "utf8")).mcpServers).toMatchObject({
    "better-zentao": { args: ["--env-file", "existing.env", command, "mcp"] },
    other,
  });
  expect(existsSync(join(homeDir, ".claude.json"))).toBe(false);
}, 100_000);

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

it("FX1-F10 MCP rejects an inherited address that differs from the registered file", () => {
  const path = join(homeDir, "protected.env");
  writeFileSync(
    path,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
  );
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
      timeout: 40_000,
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

it("FX1-F10 MCP accepts the legacy env file permissions and completes stdio handshake", async () => {
  const path = join(homeDir, "legacy.env");
  writeFileSync(
    path,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=legacy\nZENTAO_PASSWORD=${secret}\n`,
    { mode: 0o644 },
  );
  const preload =
    "data:text/javascript," +
    encodeURIComponent(
      'globalThis.fetch = () => { throw new Error("UNEXPECTED_FETCH"); };',
    );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", preload, "--env-file=" + path, command, "mcp"],
    cwd: homeDir,
    env: {
      HOME: homeDir,
      USERPROFILE: homeDir,
      BZT_HOME: homeDir,
      BZT_CONFIG: config,
      BZT_SETUP_TARGET: baseUrl,
      ZENTAO_BASE_URL: baseUrl,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (value: Buffer) => {
    stderr += value.toString();
  });
  const client = new Client({
    name: "bzt-legacy-registration-test",
    version: "1.0.0",
  });
  try {
    await client.connect(transport, { timeout: 40_000 });
    expect(client.getServerVersion()?.name).toBe("better-zentao");
    expect(
      (await client.listTools({}, { timeout: 40_000 })).tools,
    ).toHaveLength(19);
  } finally {
    await client.close();
  }
  expect(stderr).not.toMatch(/CONFIG_REQUIRED|UNEXPECTED_FETCH/u);
  expect(stderr).not.toContain(secret);
}, 95_000);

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

it("FX1-F3 compiled CLI checks Node before importing SQLite", () => {
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "node:sqlite") throw new Error("sqlite should stay unloaded");
      return next(specifier, context);
    } });
  `;
  const result = run([], true, preload);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: "NODE_UNSUPPORTED" });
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

it.each([false, true])(
  "CR-012 setup 输出可重试的凭据安全检查错误（JSON=%s）",
  (json) => {
    const aclModule = new URL(
      "../../dist/services/credential-file-access.js",
      import.meta.url,
    );
    const unavailableInit = `
      import { SecurityCheckError } from ${JSON.stringify(aclModule.href)};
      export async function runSetupCredentialInit() {
        throw new SecurityCheckError({ stderr: ${JSON.stringify(secret)} });
      }
    `;
    const preload = `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === "./credential-init.js")
          return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(unavailableInit))}, shortCircuit: true };
        return next(specifier, context);
      } });
    `;
    const result = run(
      ["--agent", "workbuddy", "--config", config],
      false,
      preload,
      { json },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    if (json)
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        code: "SECURITY_CHECK_UNAVAILABLE",
        message: expect.stringContaining("重新运行"),
      });
    else {
      expect(result.stderr).toContain("SECURITY_CHECK_UNAVAILABLE");
      expect(result.stderr).toContain("重新运行");
      expect(result.stderr).toContain("Windows PowerShell");
    }
    expect(result.stdout + result.stderr).not.toContain(
      "CREDENTIAL_INIT_FAILED",
    );
    const registration = readFileSync(
      join(homeDir, ".workbuddy", "mcp.json"),
      "utf8",
    );
    expect(registration).not.toContain("credentials.env");
  },
);

it("FX2-G7 localizes setup status, omits the preview next step and appends help on failure", () => {
  const options = { json: false };
  const args = [
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--skip-credentials",
  ];
  const preview = run([...args, "--dry-run"], false, "", options);
  expect(preview.status).toBe(0);
  expect(preview.stdout).toContain("计划中");
  expect(preview.stdout).not.toContain("新开一个会话");
  expect(existsSync(join(homeDir, ".workbuddy"))).toBe(false);
  const installed = run(args, false, "", options);
  expect(installed.status).toBe(0);
  expect(installed.stdout).toContain("已安装");
  expect(installed.stdout).toContain("新开一个会话");
  const same = run(args, false, "", options);
  expect(same.status).toBe(0);
  expect(same.stdout).toContain("无变化");
  const help = "如仍无法完成，请把这段输出发给 better-zentao 维护者或公司 IT";
  for (const failure of [
    run([], true, "", options),
    run(["--unknown"], false, "", options),
    run(
      ["--agent", "workbuddy", "--config", join(homeDir, "missing.json")],
      false,
      "",
      options,
    ),
  ]) {
    expect(failure.status).not.toBe(0);
    expect(failure.stderr.trim().endsWith(help)).toBe(true);
  }
}, 100_000);

it.each(["tampered", "gzip-only"])(
  "FX1-F9 rejects a %s renderer before publishing files",
  (kind) => {
    const corrupt = join(homeDir, "corrupt-skill");
    cpSync(sourceSkill, corrupt, { recursive: true });
    const renderer = join(corrupt, "scripts", "am.mjs");
    if (kind === "gzip-only") {
      writeFileSync(renderer + ".gz", gzipSync(readFileSync(renderer)));
      rmSync(renderer);
    } else writeFileSync(renderer, "tampered renderer");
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
  },
);

it("FX1-F9 installs from plain bzt.mjs and registers the same entry", () => {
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
    { encoding: "utf8", timeout: 40_000, windowsHide: true },
  );
  expect(build.error).toBeUndefined();
  expect(build.status, build.stderr).toBe(0);

  const preload =
    'globalThis.fetch = () => { process.stderr.write("UNEXPECTED_FETCH\\n"); throw new Error("offline only"); };';
  const entry = join(bundle, "bzt.mjs");
  expect(existsSync(entry)).toBe(true);
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      entry,
      "setup",
      "--agent",
      "workbuddy",
      "--skip-credentials",
      "--json",
    ],
    {
      cwd: homeDir,
      encoding: "utf8",
      timeout: 40_000,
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
  expect(
    readFileSync(
      join(homeDir, ".workbuddy/skills/better-zentao/scripts/am.mjs"),
    ),
  ).toEqual(readFileSync(join(bundle, "skills/better-zentao/scripts/am.mjs")));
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

it("CR-013 --relogin 在 CLI 中进入初始化计划并拒绝与 --skip-credentials 混用", () => {
  const plan = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--relogin",
    "--dry-run",
  ]);
  expect(plan.status, plan.stdout + plan.stderr).toBe(0);
  expect(JSON.parse(plan.stdout)).toMatchObject({
    ok: true,
    dryRun: true,
    plan: { credentialSource: "initialize" },
  });

  const conflict = run([
    "--agent",
    "workbuddy",
    "--config",
    config,
    "--relogin",
    "--skip-credentials",
  ]);
  expect(conflict.status).toBe(2);
  expect(JSON.parse(conflict.stdout)).toMatchObject({
    ok: false,
    code: "INVALID_INPUT",
  });
});
