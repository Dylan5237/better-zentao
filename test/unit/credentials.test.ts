import { execFile, execFileSync } from "node:child_process";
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
  checkInstallTargetPaths,
  writePrivateWindowsCredentialFile,
} from "../../src/services/credential-file-access.ts";
import {
  discoverCredentialCandidates,
  loadCredentialEnv,
  readEnvFile,
  validateZentaoCredentials,
  writeCredentials,
} from "../../src/services/credentials.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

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

it("CI-REG 主目录本身是联接时仍可读取凭据并安装", async () => {
  // A relocated profile or a redirected temp directory puts a link at or above the home directory.
  const realHome = join(homeDir, "real-home");
  const linkedHome = join(homeDir, "home-link");
  const outside = join(homeDir, "outside");
  await mkdir(join(realHome, ".better-zentao"), { recursive: true });
  await mkdir(join(realHome, ".codex"), { recursive: true });
  await mkdir(outside);
  const kind = process.platform === "win32" ? "junction" : "dir";
  await symlink(realHome, linkedHome, kind);
  const file = join(linkedHome, ".better-zentao", "credentials.env");
  await writeFile(file, "ZENTAO_ACCOUNT=tester");
  protectFixture(file);
  const previous = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  process.env.USERPROFILE = linkedHome;
  process.env.HOME = linkedHome;
  try {
    expect(await readEnvFile(file)).toEqual({ ZENTAO_ACCOUNT: "tester" });
    await expect(
      checkInstallTargetPaths([
        join(linkedHome, ".workbuddy", "skills", "better-zentao", "SKILL.md"),
      ]),
    ).resolves.toBeUndefined();
    await symlink(realHome, join(realHome, "back-to-home"), kind);
    await expect(
      checkInstallTargetPaths([join(linkedHome, "back-to-home", "mcp.json")]),
    ).rejects.toMatchObject({ code: "TARGET_PATH_LINKED" });
    await expect(
      readEnvFile(
        join(linkedHome, "back-to-home", ".better-zentao", "credentials.env"),
      ),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reason: "linked-path" },
    });
    await symlink(outside, join(realHome, ".codex", "skills"), kind);
    await expect(
      checkInstallTargetPaths([
        join(linkedHome, ".codex", "skills", "better-zentao", "SKILL.md"),
      ]),
    ).rejects.toMatchObject({ code: "TARGET_PATH_LINKED" });
  } finally {
    for (const key of ["USERPROFILE", "HOME"] as const) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}, 60_000);

it("CR-010 凭据目录的祖先是联接时不创建目录也不改写原文件", async () => {
  const file = await write("state/credentials.env", "synthetic previous");
  const link = join(homeDir, "linked");
  await symlink(
    dirname(file),
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    writeCredentials({ ...fields, homeDir: join(link, "new-state") }),
  ).rejects.toMatchObject({ code: "TARGET_PATH_LINKED" });
  expect(await readFile(file, "utf8")).toBe("synthetic previous");
  expect(await readdir(dirname(file))).toEqual(["credentials.env"]);
});

it.skipIf(process.platform !== "win32")(
  "CI-REG Windows 创建凭据时不继承父目录的授权且拒绝打开已有文件",
  async () => {
    const file = join(homeDir, "created.env");
    const icacls = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "icacls.exe",
    );
    execFileSync(icacls, [homeDir, "/grant", "*S-1-1-0:(OI)(CI)(R)"], {
      timeout: 40_000,
      windowsHide: true,
    });
    const content = "ZENTAO_ACCOUNT=tester";
    await expect(
      writePrivateWindowsCredentialFile(file, content),
    ).resolves.toBe(true);
    const [command, args, options] = vi.mocked(execFile).mock.lastCall!;
    expect(JSON.stringify([command, args, options])).not.toContain(content);
    await expect(
      writePrivateWindowsCredentialFile(file, "ignored"),
    ).resolves.toBe(false);
    await expect(readEnvFile(file)).resolves.toEqual({
      ZENTAO_ACCOUNT: "tester",
    });
    await expect(
      writePrivateWindowsCredentialFile(file, content, "relative-system-root"),
    ).rejects.toMatchObject({
      code: "SECURITY_CHECK_UNAVAILABLE",
      retryable: true,
    });
  },
  60_000,
);

it.skipIf(process.platform !== "win32")(
  "CI-REG Windows 安全检查未完成时报告可重试结果而非权限不足",
  async () => {
    // A missing PowerShell cannot say anything about the file, so it must not be called unsafe.
    const file = await write("protected.env", "ZENTAO_ACCOUNT=tester");
    await expect(
      readEnvFile(file, join(homeDir, "no-windows")),
    ).rejects.toMatchObject({
      code: "SECURITY_CHECK_UNAVAILABLE",
      retryable: true,
    });
    await expect(
      writePrivateWindowsCredentialFile(
        file,
        "ignored",
        join(homeDir, "no-windows"),
      ),
    ).rejects.toMatchObject({
      code: "SECURITY_CHECK_UNAVAILABLE",
      retryable: true,
      details: { reason: "unavailable" },
    });
  },
);

function failNextWindowsProcess(error: Error, stdout = "") {
  vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, done) => {
    queueMicrotask(() => done?.(error, stdout, ""));
    return {} as ReturnType<typeof execFile>;
  });
}

it("CR-010 Windows 权限进程超时后仍可重新检查", async () => {
  const file = join(homeDir, "timeout.env");
  const content = "ZENTAO_ACCOUNT=tester";
  failNextWindowsProcess(Object.assign(new Error(), { killed: true }));
  await expect(
    writePrivateWindowsCredentialFile(file, content),
  ).rejects.toMatchObject({
    code: "SECURITY_CHECK_UNAVAILABLE",
    retryable: true,
    details: { reason: "timeout" },
  });
  if (process.platform === "win32")
    await expect(
      writePrivateWindowsCredentialFile(file, content),
    ).resolves.toBe(true);
});

it.skipIf(process.platform !== "win32")(
  "CR-012 安装路径还需通过 Windows ReparsePoint 检查",
  async () => {
    const path = await write("settings.json", "{}");
    failNextWindowsProcess(Object.assign(new Error(), { code: 15 }), "0");
    await expect(checkInstallTargetPaths([path])).rejects.toMatchObject({
      code: "TARGET_PATH_LINKED",
      path,
    });
    await expect(
      checkInstallTargetPaths([path], join(homeDir, "no-windows")),
    ).rejects.toMatchObject({ code: "SECURITY_CHECK_UNAVAILABLE" });
    await expect(checkInstallTargetPaths([path])).resolves.toBeUndefined();
  },
);

it.skipIf(process.platform !== "win32").each(["W", "DE"])(
  "FX1-F5 rejects a protected Windows credential file granting Everyone (%s)",
  async (rights) => {
    const file = await write("restricted.env", "ZENTAO_ACCOUNT=synthetic");
    execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
      [file, "/grant", "*S-1-1-0:(" + rights + ")"],
      { timeout: 40_000, windowsHide: true },
    );
    await expect(readEnvFile(file)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  },
  60_000,
);

it("CR-009 按进程、当前宿主引用和 BZT_HOME 顺序输出脱敏候选", async () => {
  const content =
    "ZENTAO_BASE_URL=HTTPS://ZENTAO.TEST:443/team\nZENTAO_ACCOUNT=tester\nZENTAO_PASSWORD=synthetic-only\n";
  const host = await write("host with spaces.env", content);
  const mismatched = await write(
    "other-instance.env",
    content.replace("/team", "/other"),
  );
  const file = await write("custom-state/credentials.env", content);
  const processEnv = { ...env, BZT_HOME: dirname(file) };
  const candidates = await discoverCredentialCandidates({
    homeDir,
    registeredPaths: [host, mismatched, host],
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
    ["mcp-env-file", host, true, true],
    ["mcp-env-file", mismatched, true, false],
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
  await expect(loadCredentialEnv(candidates[2]!)).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
  await write("host with spaces.env", content.replace("/team", "/different"));
  await expect(loadCredentialEnv(candidates[1]!)).rejects.toMatchObject({
    code: "AUTH_FAILED",
  });
}, 45_000);

it("CR-009 没有当前宿主引用时只检查本机凭据文件", async () => {
  const file = await write(
    ".better-zentao/credentials.env",
    "ZENTAO_BASE_URL=https://zentao.test/team/\n",
  );
  await write(
    ".codex/config.toml",
    "[mcp_servers.better-zentao]\nargs = [" +
      JSON.stringify("--env-file=" + file) +
      "]\n",
  );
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
  const writeWindowsFile = vi.fn(writePrivateWindowsCredentialFile);
  const state = join(homeDir, "state");
  const first = await writeCredentials(
    { ...fields, homeDir: state },
    { writeWindowsFile },
  );
  expect(first.saved).toBe(true);
  expect(JSON.stringify(first)).not.toContain(password);
  const next = await writeCredentials(
    { ...fields, homeDir: state, password: "new#password" },
    { writeWindowsFile },
  );
  const body = await readFile(next.path, "utf8");
  expect(body.trimEnd().split("\n")).toHaveLength(3);
  expect(parseEnv(body)).toEqual({ ...env, ZENTAO_PASSWORD: "new#password" });
  expect(await readdir(state)).toEqual(["credentials.env"]);
  if (process.platform === "win32") {
    expect(first.acl).toBe("restricted");
    expect(writeWindowsFile).toHaveBeenCalledTimes(2);
  } else {
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(next.path)).mode & 0o777).toBe(0o600);
  }
});

it("CR-009 ACL 失败保留旧文件，非法换行拒绝写入", async () => {
  const file = await write("state/credentials.env", "synthetic previous");
  const options = {
    platform: "win32" as const,
    writeWindowsFile: vi.fn(async () => false),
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
    writeCredentials({ ...fields, homeDir: state }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await readFile(file, "utf8")).toBe("synthetic previous");
  expect(await readdir(state)).toEqual(["credentials.env"]);
});
