import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { protectFixture } from "../helpers/setup-private-file.ts";
import {
  discoverCredentialCandidates,
  loadCredentialEnv,
  readEnvFile,
  validateZentaoCredentials,
  writeCredentials,
} from "../../src/services/credentials.ts";

const baseUrl = "https://zentao.test/team/";
const password = "  假密码 # \\ \" '  ";
const fields = { baseUrl, account: "tester", password };
const env = {
  ZENTAO_BASE_URL: baseUrl,
  ZENTAO_ACCOUNT: fields.account,
  ZENTAO_PASSWORD: password,
};
let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "bzt-credentials-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(homeDir, { recursive: true, force: true });
});

async function write(relative: string, text: string) {
  const path = join(homeDir, relative);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  if (relative.endsWith(".env")) protectFixture(path);
  return path;
}

it("CR-009 解析 Node 环境文件并只保留三项白名单键", async () => {
  const path = await write(
    "synthetic.env",
    "# fixture\r\nexport ZENTAO_ACCOUNT=tester\r\nZENTAO_PASSWORD=' a # b '\r\nUNRELATED=ignored\r\n",
  );
  expect(await readEnvFile(path)).toEqual({
    ZENTAO_ACCOUNT: "tester",
    ZENTAO_PASSWORD: " a # b ",
  });
});

it("SETUP-04 拒绝共享凭据和经联接目录到达的凭据", async () => {
  const shared = join(homeDir, "shared.env");
  await writeFile(shared, "ZENTAO_PASSWORD=synthetic-only", { mode: 0o644 });
  await expect(readEnvFile(shared)).rejects.toMatchObject({
    code: "PERMISSION_DENIED",
  });

  const file = await write(
    "genuine/credentials.env",
    "ZENTAO_PASSWORD=synthetic-only",
  );
  const link = join(homeDir, "linked");
  await symlink(
    dirname(file),
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    readEnvFile(join(link, "credentials.env")),
  ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("CR-009 按进程、四种宿主注册和 BZT_HOME 顺序输出脱敏候选", async () => {
  const content =
    "ZENTAO_BASE_URL=HTTPS://ZENTAO.TEST:443/team\nZENTAO_ACCOUNT=tester\nZENTAO_PASSWORD=synthetic-only\n";
  const codex = await write("codex with spaces.env", content);
  const claude = await write("claude.env", "ZENTAO_ACCOUNT=partial\n");
  const gemini = await write("gemini.env", content.replace("/team", "/other"));
  const workbuddy = await write("workbuddy.env", content);
  const file = await write("custom-state/credentials.env", content);
  await write(
    ".codex/config.toml",
    `[mcp_servers."better-zentao"]\nargs = [\n  ${JSON.stringify("--env-file-if-exists=" + codex)}, # comment\n  "dist/bzt.js", "mcp",\n]\n`,
  );
  for (const [config, arg] of [
    [".claude.json", "--env-file=" + claude],
    [".gemini/settings.json", "--env-file=" + gemini],
    [".workbuddy/mcp.json", "--env-file-if-exists=" + workbuddy],
  ]) {
    await write(
      config!,
      JSON.stringify({
        mcpServers: {
          "better-zentao": {
            command: "node",
            args: [arg, "dist/bzt.js", "mcp"],
          },
          unrelated: { args: ["--env-file=" + file] },
        },
      }),
    );
  }
  const processEnv = { ...env, BZT_HOME: dirname(file) };
  const candidates = await discoverCredentialCandidates({
    homeDir,
    env: processEnv,
    targetBaseUrl: baseUrl,
  });
  expect(
    candidates.map(({ kind, path, hasAll, matchesTarget }) => [
      kind,
      path,
      hasAll,
      matchesTarget,
    ]),
  ).toEqual([
    ["ambient-env", undefined, true, true],
    ["mcp-env-file", codex, true, true],
    ["mcp-env-file", claude, false, false],
    ["mcp-env-file", gemini, true, false],
    ["mcp-env-file", workbuddy, true, true],
    ["credentials-file", file, true, true],
  ]);
  expect(candidates[0]).toEqual({
    kind: "ambient-env",
    hasAll: true,
    matchesTarget: true,
    baseUrl,
    account: "tester",
  });
  expect(JSON.stringify(candidates)).not.toMatch(
    /password|synthetic-only|假密码/iu,
  );
  expect(await loadCredentialEnv(candidates[0]!, processEnv)).toEqual(env);
  expect((await loadCredentialEnv(candidates[1]!)).ZENTAO_PASSWORD).toBe(
    "synthetic-only",
  );
  await expect(loadCredentialEnv(candidates[3]!)).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
  await write("codex with spaces.env", content.replace("/team", "/different"));
  await expect(loadCredentialEnv(candidates[1]!)).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
}, 45_000);

it("CR-009 只接受真实注册节与可确定的文件路径", async () => {
  const file = await write(
    ".better-zentao/credentials.env",
    "ZENTAO_BASE_URL=https://zentao.test/team/\n",
  );
  await write(
    ".codex/config.toml",
    `notes = """\n[mcp_servers.better-zentao]\nargs = [${JSON.stringify("--env-file=" + file)}]\n"""\n`,
  );
  await write(
    ".claude.json",
    JSON.stringify({
      mcpServers: {
        "better-zentao": {
          args: [
            "--env-file=unknown-relative.env",
            "dist/bzt.js",
            "--env-file=" + file,
          ],
        },
      },
    }),
  );
  await write(".gemini/settings.json", "{");
  expect(
    await discoverCredentialCandidates({
      homeDir,
      env: { ZENTAO_ACCOUNT: "partial" },
      targetBaseUrl: baseUrl,
    }),
  ).toEqual([
    {
      kind: "credentials-file",
      path: file,
      hasAll: false,
      matchesTarget: true,
      baseUrl,
    },
  ]);
});

it("CR-009 原子替换只产生可由 Node 读取的三行并限制 POSIX 权限", async () => {
  const restrictToCurrentUser = vi.fn(async (path: string) => {
    expect(await readFile(path, "utf8")).toBe("");
    return true;
  });
  const state = join(homeDir, "state");
  const first = await writeCredentials(
    { ...fields, homeDir: state },
    { restrictToCurrentUser },
  );
  expect(first.saved).toBe(true);
  expect(JSON.stringify(first)).not.toContain(password);
  const next = await writeCredentials(
    { ...fields, homeDir: state, password: "new#password" },
    { restrictToCurrentUser },
  );
  const body = await readFile(next.path, "utf8");
  expect(body.trimEnd().split("\n")).toHaveLength(3);
  expect(parseEnv(body)).toEqual({ ...env, ZENTAO_PASSWORD: "new#password" });
  expect(await readdir(state)).toEqual(["credentials.env"]);
  if (process.platform === "win32") {
    expect(first.acl).toBe("restricted");
    expect(restrictToCurrentUser).toHaveBeenCalledTimes(2);
  } else {
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(next.path)).mode & 0o777).toBe(0o600);
  }
});

it("CR-009 ACL 失败保留旧文件，非法换行拒绝写入", async () => {
  const file = await write("state/credentials.env", "synthetic previous");
  const options = {
    platform: "win32" as const,
    restrictToCurrentUser: vi.fn(async () => false),
  };
  const input = { ...fields, homeDir: dirname(file) };
  expect(await writeCredentials(input, options)).toEqual({
    path: file,
    saved: false,
    acl: "failed",
  });
  await expect(
    writeCredentials(
      { ...input, password: "foo\nZENTAO_ACCOUNT=bar" },
      options,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await readFile(file, "utf8")).toBe("synthetic previous");
  expect(await readdir(dirname(file))).toEqual(["credentials.env"]);
});

it("CR-009 本机校验只登录和读取当前用户，并要求账号精确匹配", async () => {
  const requests: string[] = [];
  let returnedAccount = "tester";
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const path = new URL(input).pathname;
    requests.push((init?.method ?? "GET") + " " + path);
    if (path.endsWith("/tokens"))
      return Response.json({ token: "test-token" }, { status: 201 });
    return Response.json({
      profile: {
        id: 1,
        account: returnedAccount,
        realname: "Tester",
        dept: 1,
        role: null,
      },
    });
  });
  const runtime = {
    env: { BZT_HOME: homeDir, BZT_CONFIG: await write("team.json", "{}") },
    homeDir,
    clock: () => 0,
    logSink: vi.fn(),
  };
  await expect(
    validateZentaoCredentials(runtime, fields),
  ).resolves.toBeUndefined();
  returnedAccount = "someone-else";
  await expect(
    validateZentaoCredentials(runtime, fields),
  ).rejects.toMatchObject({ code: "AUTH_FAILED" });
  expect(requests).toEqual([
    "POST /team/api.php/v1/tokens",
    "GET /team/api.php/v1/user",
    "POST /team/api.php/v1/tokens",
    "GET /team/api.php/v1/user",
  ]);
  expect(await readdir(homeDir)).toEqual(["team.json"]);
  expect(runtime.logSink).not.toHaveBeenCalled();
});

it("CR-009 原子替换失败时移除暂存文件并保留原路径", async () => {
  const file = await write(
    "state/credentials.env/keep.txt",
    "synthetic previous",
  );
  const state = dirname(dirname(file));
  await expect(
    writeCredentials(
      { ...fields, homeDir: state },
      {
        restrictToCurrentUser: async () => true,
      },
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await readFile(file, "utf8")).toBe("synthetic previous");
  expect(await readdir(state)).toEqual(["credentials.env"]);
});
