import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { discoverCredentialCandidates } from "../../src/services/credentials.ts";
import { hasCodexLegacyServer } from "../../src/services/install-agent-toml.ts";
import {
  hasLegacyZentaoMcp,
  installAgent,
} from "../../src/services/install-agent.ts";
import { setupAgent } from "../../src/services/setup.ts";
import { credentialReferences } from "../../src/services/setup-registration.ts";
import { rendererSha256 } from "../../src/services/skill-assets.ts";
import { protectFixture } from "../helpers/setup-private-file.ts";

vi.setConfig({ testTimeout: 60_000 });

const skillDir = fileURLToPath(
  new URL("../../skills/better-zentao", import.meta.url),
);
const secret = "synthetic-setup-secret";
const baseUrl = "https://fixture.test/";
let homeDir: string;
let config: string;
let entry: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "bzt-setup-unit-"));
  config = join(homeDir, "team.json");
  entry = join(homeDir, "bzt.mjs");
  await writeFile(config, "{}");
  await writeFile(entry, "");
});
afterEach(async () => rm(homeDir, { recursive: true, force: true }));

function options() {
  return {
    agent: "workbuddy",
    config,
    entry,
    skillDir,
    homeDir,
    env: { ZENTAO_BASE_URL: baseUrl },
    node: process.execPath,
    nodeVersion: "24.11.0",
    clock: () => 0,
  };
}

it.runIf(process.platform === "win32")(
  "resolves Windows credential paths using only the host drive or share",
  () => {
    const original = (value: string, cwd?: string) =>
      credentialReferences(["--env-file", value], cwd);
    for (const [value, cwd, expected] of [
      ["\\accounts\\old.env", "D:\\host", "D:\\accounts\\old.env"],
      ["/accounts/old.env", "C:\\host", "C:\\accounts\\old.env"],
      ["D:old.env", "D:\\host", "D:\\host\\old.env"],
      [
        "\\accounts\\old.env",
        "\\\\server\\share\\host",
        "\\\\server\\share\\accounts\\old.env",
      ],
      ["\\\\server\\share\\old.env", undefined, "\\\\server\\share\\old.env"],
    ] as const) {
      expect(original(value, cwd)).toMatchObject({
        hasUnresolved: false,
        resolved: [{ path: expected }],
      });
    }
    for (const [value, cwd] of [
      ["\\accounts\\old.env", undefined],
      ["\\accounts\\old.env", "\\host"],
      ["D:old.env", "C:\\host"],
    ] as const) {
      expect(original(value, cwd)).toEqual({
        hasUnresolved: true,
        resolved: [],
      });
    }
  },
);

function dependencies() {
  return {
    install: vi.fn(installAgent),
    discover: vi.fn(async () => []),
    initialize: vi.fn<(baseUrl: string, runtime: unknown) => Promise<string>>(
      async () => {
        const dir = join(homeDir, ".better-zentao");
        const path = join(dir, "credentials.env");
        await mkdir(dir, { recursive: true });
        await writeFile(
          path,
          `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
        );
        protectFixture(path);
        return path;
      },
    ),
    load: vi.fn(async () => ({
      ZENTAO_BASE_URL: baseUrl,
      ZENTAO_ACCOUNT: "alice",
      ZENTAO_PASSWORD: secret,
    })),
    verifyRenderer: vi.fn(async () => {}),
    doctor: vi.fn(async () => true),
  };
}

it("SETUP-01 installs, initializes, and checks the selected credentials without emitting them", async () => {
  const deps = dependencies();
  const result = await setupAgent(options(), deps);
  expect(result).toMatchObject({
    ok: true,
    status: "installed",
    credentialStatus: "initialized",
    verification: { assets: "passed", offline: "passed", live: "passed" },
  });
  expect(deps.initialize).toHaveBeenCalledWith(baseUrl, expect.anything());
  expect(
    deps.install.mock.calls.some(([call]) => !call.dryRun && call.envFilePath),
  ).toBe(true);
  expect(deps.doctor.mock.calls).toHaveLength(2);
  expect(JSON.stringify(result)).not.toContain(secret);
});

it("SETUP-02 reuses the first complete same-instance candidate without opening the page", async () => {
  const deps = {
    ...dependencies(),
    discover: vi.fn(async () => [
      { kind: "ambient-env" as const, hasAll: true, matchesTarget: true },
    ]),
  };
  const result = await setupAgent(options(), deps);
  expect(result).toMatchObject({
    ok: true,
    credentialStatus: "reused",
    plan: { credentialSource: "ambient-env" },
  });
  expect(deps.initialize).not.toHaveBeenCalled();
  expect(deps.install.mock.calls.every(([call]) => !call.envFilePath)).toBe(
    true,
  );
});

it("SETUP-02 stops before installation on an instance mismatch", async () => {
  const deps = {
    ...dependencies(),
    discover: vi.fn(async () => [
      {
        kind: "credentials-file" as const,
        path: join(homeDir, ".better-zentao", "credentials.env"),
        hasAll: true,
        matchesTarget: false,
        baseUrl: "https://previous.fixture.test/",
      },
    ]),
  };
  const result = await setupAgent(options(), deps);
  expect(result).toMatchObject({
    ok: false,
    code: "CREDENTIAL_INSTANCE_MISMATCH",
  });
  expect(deps.install).not.toHaveBeenCalled();
  expect(deps.initialize).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "win32")(
  "CI-REG 凭据安全检查未完成时停止接入并提示重试",
  async () => {
    const path = join(homeDir, ".better-zentao", "credentials.env");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
    );
    protectFixture(path);
    const deps = {
      ...dependencies(),
      discover: vi.fn(discoverCredentialCandidates),
    };
    const result = await setupAgent(
      {
        ...options(),
        env: {
          ZENTAO_BASE_URL: baseUrl,
          SystemRoot: join(homeDir, "no-windows"),
        },
      },
      deps,
    );
    if (result.ok) throw new Error("接入不应完成");
    expect(result.code).toBe("SECURITY_CHECK_UNAVAILABLE");
    expect(result.message).toContain("重新运行");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(deps.initialize).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
  },
);

it("SETUP-03 uses the exact repository renderer digest", async () => {
  const bytes = await readFile(join(skillDir, "scripts", "am.mjs"));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(rendererSha256);
});

it("CR-013 relogin 忽略已有匹配的凭据候选并重新打开登录页初始化", async () => {
  const existingPath = join(homeDir, ".better-zentao", "credentials.env");
  await mkdir(dirname(existingPath), { recursive: true });
  await writeFile(
    existingPath,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(existingPath);
  const deps = {
    ...dependencies(),
    discover: vi.fn(async () => [
      {
        kind: "credentials-file" as const,
        path: existingPath,
        hasAll: true,
        matchesTarget: true,
        baseUrl,
      },
      { kind: "ambient-env" as const, hasAll: true, matchesTarget: true },
    ]),
  };
  const result = await setupAgent({ ...options(), relogin: true }, deps);
  expect(result).toMatchObject({
    ok: true,
    credentialStatus: "initialized",
    plan: { credentialSource: "initialize" },
    verification: { assets: "passed", offline: "passed", live: "passed" },
  });
  expect(deps.initialize).toHaveBeenCalledWith(baseUrl, expect.anything());
  expect(JSON.stringify(result)).not.toContain(secret);
});

it("CR-013 relogin 与 skipCredentials、credentials 或缺失目标实例组合时拒绝", async () => {
  const deps = dependencies();
  const withSkip = await setupAgent(
    { ...options(), relogin: true, skipCredentials: true },
    deps,
  );
  expect(withSkip).toMatchObject({
    ok: false,
    exitCode: 2,
    code: "INVALID_INPUT",
  });
  const withExplicit = await setupAgent(
    {
      ...options(),
      relogin: true,
      credentials: join(homeDir, "credentials.env"),
    },
    deps,
  );
  expect(withExplicit).toMatchObject({
    ok: false,
    exitCode: 2,
    code: "INVALID_INPUT",
  });
  const withoutTarget = await setupAgent(
    {
      ...options(),
      config: undefined,
      env: {},
      relogin: true,
    },
    deps,
  );
  expect(withoutTarget).toMatchObject({
    ok: false,
    exitCode: 1,
    code: "CONFIG_REQUIRED",
  });
  expect(deps.initialize).not.toHaveBeenCalled();
});

it("CR-013 联机自检失败按凭据来源给出自助恢复提示且不泄露敏感路径", async () => {
  const filePath = join(homeDir, ".better-zentao", "credentials.env");
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    `ZENTAO_BASE_URL=${baseUrl}\nZENTAO_ACCOUNT=alice\nZENTAO_PASSWORD=${secret}\n`,
  );
  protectFixture(filePath);
  const fromFile = await setupAgent(options(), {
    ...dependencies(),
    discover: vi.fn(async () => [
      {
        kind: "credentials-file" as const,
        path: filePath,
        hasAll: true,
        matchesTarget: true,
        baseUrl,
      },
    ]),
    doctor: vi.fn(async (_env, _home, live) => !live),
  });
  expect(fromFile).toMatchObject({
    ok: false,
    code: "VERIFICATION_FAILED",
  });
  if (fromFile.ok) throw new Error("预期失败");
  expect(fromFile.message).toContain("--relogin");
  expect(fromFile.message).not.toContain(filePath);
  expect(fromFile.message).not.toContain(secret);

  const fromAmbient = await setupAgent(options(), {
    ...dependencies(),
    discover: vi.fn(async () => [
      { kind: "ambient-env" as const, hasAll: true, matchesTarget: true },
    ]),
    doctor: vi.fn(async (_env, _home, live) => !live),
  });
  expect(fromAmbient).toMatchObject({
    ok: false,
    code: "VERIFICATION_FAILED",
  });
  if (fromAmbient.ok) throw new Error("预期失败");
  expect(fromAmbient.message).toContain("环境变量");
  expect(fromAmbient.message).not.toContain("--relogin");
});

it.each([
  [
    "workbuddy" as const,
    undefined,
    ".workbuddy/mcp.json",
    JSON.stringify({
      mcpServers: {
        "zentao-mcp": { command: "node", args: ["legacy.js"] },
      },
    }),
  ],
  [
    "claude" as const,
    undefined,
    ".claude.json",
    JSON.stringify({
      mcpServers: {
        "zentao-mcp": { command: "node", args: ["legacy.js"] },
      },
    }),
  ],
  [
    "claude" as const,
    "project-dir",
    "project-dir/.mcp.json",
    JSON.stringify({
      mcpServers: {
        "zentao-mcp": { command: "node", args: ["legacy.js"] },
      },
    }),
  ],
  [
    "gemini" as const,
    undefined,
    ".gemini/settings.json",
    JSON.stringify({
      mcpServers: {
        "zentao-mcp": { command: "node", args: ["legacy.js"] },
      },
    }),
  ],
  [
    "codex" as const,
    undefined,
    ".codex/config.toml",
    '[mcp_servers.zentao-mcp]\ncommand = "node"\nargs = ["legacy.js"]\n',
  ],
])(
  "CR-013 %s 检测到旧版 zentao-mcp 时输出 LEGACY_MCP_DETECTED 警告且保留原条目",
  async (agent, projectSubdir, configRel, initialContent) => {
    const project = projectSubdir ? join(homeDir, projectSubdir) : undefined;
    const configPath = join(homeDir, configRel);
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, initialContent);

    const preview = await setupAgent(
      {
        ...options(),
        agent,
        project,
        skipCredentials: true,
        dryRun: true,
      },
      dependencies(),
    );
    expect(preview).toMatchObject({
      ok: true,
      dryRun: true,
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: "LEGACY_MCP_DETECTED",
          path: configPath,
          message: expect.stringContaining("zentao-mcp"),
        }),
      ]),
      plan: {
        warnings: expect.arrayContaining([
          expect.objectContaining({ code: "LEGACY_MCP_DETECTED" }),
        ]),
      },
    });

    const applied = await setupAgent(
      { ...options(), agent, project, skipCredentials: true },
      dependencies(),
    );
    expect(applied).toMatchObject({
      ok: true,
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: "LEGACY_MCP_DETECTED",
          path: configPath,
        }),
      ]),
    });
    const finalContent = await readFile(configPath, "utf8");
    expect(finalContent).toContain("zentao-mcp");
  },
);

it("CR-013 旧版 zentao-mcp 检测遇到损坏或缺失配置文件时安全返回且不阻塞接入", async () => {
  const broken = join(homeDir, ".workbuddy", "mcp.json");
  await mkdir(dirname(broken), { recursive: true });
  await writeFile(broken, "{not-valid-json");
  await expect(
    hasLegacyZentaoMcp(homeDir, "workbuddy"),
  ).resolves.toBeUndefined();
  expect(hasCodexLegacyServer("[unclosed")).toBe(false);

  await writeFile(broken, JSON.stringify({ mcpServers: {} }));
  const result = await setupAgent(
    { ...options(), dryRun: true, skipCredentials: true },
    dependencies(),
  );
  expect(result).toMatchObject({ ok: true, dryRun: true });
  if (result.ok) expect(result.warnings).toBeUndefined();
});
