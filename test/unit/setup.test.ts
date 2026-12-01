import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { discoverCredentialCandidates } from "../../src/services/credentials.ts";
import { installAgent } from "../../src/services/install-agent.ts";
import { setupAgent } from "../../src/services/setup.ts";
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
