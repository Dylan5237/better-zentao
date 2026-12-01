import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rmdir,
  rm,
  stat,
} from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  createZentaoReadClient,
  revokeZentaoReadClient,
} from "../api/client.ts";
import { getCurrentUser } from "../api/org.ts";
import { normalizeZentaoBaseUrl } from "../core/base-url.ts";
import {
  findMissingEnv,
  loadConfig,
  loadFileConfig,
  type ConfigEnv,
} from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import {
  checkInstallTargetPaths,
  InstallTargetPathError,
  isCredentialPermissionMismatch,
  readPrivateCredentialFile,
  SecurityCheckError,
  writePrivateWindowsCredentialFile,
} from "./credential-file-access.ts";
import { statIfPresent } from "./skill-assets.ts";
import type { WorkbenchRuntime } from "./workbench.ts";

const credentialKeys = [
  "ZENTAO_BASE_URL",
  "ZENTAO_ACCOUNT",
  "ZENTAO_PASSWORD",
] as const;
const credentialsName = "credentials.env";

export function credentialInitError(
  message: string,
  permissionDenied = false,
): BztError {
  return new BztError(
    permissionDenied ? "PERMISSION_DENIED" : "INVALID_INPUT",
    message,
  );
}

type CredentialEnv = Partial<Record<(typeof credentialKeys)[number], string>>;

export interface CredentialInput {
  baseUrl: string;
  account: string;
  password: string;
}

export type CredentialCandidate = {
  hasAll: boolean;
  matchesTarget: boolean;
  baseUrl?: string;
  account?: string;
  accessDenied?: boolean;
} & (
  | { kind: "ambient-env"; path?: never }
  | { kind: "mcp-env-file" | "credentials-file"; path: string }
);

export async function readEnvFile(
  path: string,
  windowsRoot?: string,
): Promise<CredentialEnv> {
  try {
    return parseCredentialEnv(
      await readPrivateCredentialFile(path, windowsRoot),
    );
  } catch (error) {
    if (error instanceof BztError || error instanceof SecurityCheckError)
      throw error;
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM")
    )
      throw new BztError("PERMISSION_DENIED", "无法访问本机禅道凭据文件。");
    throw new BztError("INVALID_INPUT", "无法读取本机禅道凭据文件。");
  }
}

function parseCredentialEnv(content: string): CredentialEnv {
  const env = parseEnv(content.replace(/^\uFEFF/u, ""));
  if (Object.keys(env).some((key) => key.toUpperCase() === "NODE_OPTIONS"))
    throw new BztError("INVALID_INPUT", "凭据文件不能指定 Node 启动选项。");
  const credentials: CredentialEnv = {};
  for (const key of credentialKeys) {
    if (env[key] !== undefined) credentials[key] = env[key];
  }
  return credentials;
}

/** Node already loaded this explicitly registered file. Re-read only to keep all three values from one source. */
export async function readLauncherEnvFile(
  path: string,
): Promise<CredentialEnv> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 1024 * 1024)
    throw new BztError("INVALID_INPUT", "MCP 凭据文件无法读取。");
  return parseCredentialEnv(await readFile(path, "utf8"));
}

function identity(env: ConfigEnv) {
  const baseUrl = normalizeZentaoBaseUrl(
    env.ZENTAO_BASE_URL?.trim() ?? "",
  )?.href;
  const account = env.ZENTAO_ACCOUNT?.trim() || undefined;
  return {
    ...(baseUrl && { baseUrl }),
    ...(account && { account }),
    hasAll: findMissingEnv(env).length === 0,
  };
}

export function normalizeCredentialInstance(value: string): string {
  const url = normalizeZentaoBaseUrl(value.trim());
  if (!url) throw new BztError("INVALID_INPUT", "目标禅道实例地址不合法。");
  return url.href;
}

export async function discoverCredentialCandidates(options: {
  homeDir?: string;
  registeredPaths?: readonly string[];
  env: ConfigEnv;
  targetBaseUrl: string;
}): Promise<CredentialCandidate[]> {
  const { env, homeDir } = options;
  const target = normalizeCredentialInstance(options.targetBaseUrl);
  const describe = (values: ConfigEnv) => {
    const metadata = identity(values);
    return { ...metadata, matchesTarget: metadata.baseUrl === target };
  };

  const ambient = describe(env);
  const candidates: CredentialCandidate[] = ambient.hasAll
    ? [{ kind: "ambient-env", ...ambient }]
    : [];
  const stateDir =
    env.BZT_HOME?.trim() ||
    (homeDir?.trim() && join(homeDir.trim(), ".better-zentao"));
  const files: { path: string; kind: "mcp-env-file" | "credentials-file" }[] = [
    ...new Set(options.registeredPaths),
  ].map((path) => ({ kind: "mcp-env-file", path }));
  if (stateDir)
    files.push({
      kind: "credentials-file",
      path: resolve(stateDir, credentialsName),
    });
  const discovered = await Promise.all(
    files.map(async (file): Promise<CredentialCandidate | undefined> => {
      try {
        return {
          ...file,
          ...describe(
            await readEnvFile(file.path, env.SystemRoot ?? env.SYSTEMROOT),
          ),
        };
      } catch (error) {
        if (error instanceof SecurityCheckError) throw error;
        const accessDenied = isCredentialPermissionMismatch(error);
        if (
          error instanceof BztError &&
          error.code === "PERMISSION_DENIED" &&
          !accessDenied
        )
          throw error;
        if (file.kind !== "mcp-env-file") return undefined;
        return {
          ...file,
          hasAll: false,
          matchesTarget: false,
          ...(accessDenied && { accessDenied: true }),
        };
      }
    }),
  );
  candidates.push(...discovered.filter((candidate) => candidate !== undefined));
  return candidates;
}

/** Load only the three variables needed by the selected launcher or validator. */
export async function loadCredentialEnv(
  candidate: CredentialCandidate,
  env: ConfigEnv = {},
): Promise<Record<(typeof credentialKeys)[number], string>> {
  const changed = () =>
    new BztError("AUTH_FAILED", "本机凭据不可用或与选定账号和实例不匹配。");
  if (!candidate.hasAll || !candidate.matchesTarget) throw changed();
  const values =
    candidate.kind === "ambient-env"
      ? env
      : await readEnvFile(candidate.path, env.SystemRoot ?? env.SYSTEMROOT);
  const actual = identity(values);
  const password = values.ZENTAO_PASSWORD;
  if (
    !actual.baseUrl ||
    actual.baseUrl !== candidate.baseUrl ||
    !actual.account ||
    actual.account !== candidate.account ||
    !password?.trim()
  ) {
    throw changed();
  }
  return {
    ZENTAO_BASE_URL: actual.baseUrl,
    ZENTAO_ACCOUNT: actual.account,
    ZENTAO_PASSWORD: password,
  };
}

function envLine(key: string, value: string): string {
  if (!value.trim() || !value.isWellFormed() || /[\r\n\0]/u.test(value)) {
    throw new BztError("INVALID_INPUT", "禅道凭据包含无法保存的值。");
  }
  // Node treats quoted text literally. Pick a form only if its own parser round-trips it.
  for (const quote of ["", '"', "'", "`"]) {
    const line = key + "=" + quote + value + quote;
    if (parseEnv(line)[key] === value) return line;
  }
  throw new BztError("INVALID_INPUT", "禅道凭据包含无法保存的值。");
}

export type CredentialWriteResult =
  | { path: string; saved: true; acl: "restricted" | "not-applicable" }
  | { path: string; saved: false; acl: "failed" };

export async function writeCredentials(
  input: CredentialInput & { homeDir: string },
  options: {
    platform?: NodeJS.Platform;
    windowsSystemRoot?: string;
    writeWindowsFile?: typeof writePrivateWindowsCredentialFile;
    signal?: AbortSignal;
  } = {},
): Promise<CredentialWriteResult> {
  const baseUrl = normalizeCredentialInstance(input.baseUrl);
  if (!input.homeDir.trim()) {
    throw new BztError("INVALID_INPUT", "本机凭据目录不合法。");
  }
  const content =
    [
      envLine("ZENTAO_BASE_URL", baseUrl),
      envLine("ZENTAO_ACCOUNT", input.account.trim()),
      envLine("ZENTAO_PASSWORD", input.password),
    ].join("\n") + "\n";
  const windows = (options.platform ?? platform()) === "win32";
  const dir = resolve(input.homeDir);
  const path = join(dir, credentialsName);
  let pending = join(dir, ".credentials-" + randomUUID() + ".tmp");
  let staging: string | undefined;
  let ownsPending = false;
  try {
    options.signal?.throwIfAborted();
    await checkInstallTargetPaths([path], options.windowsSystemRoot);
    if ((await statIfPresent(path, false))?.isFile() === false)
      throw new BztError("INVALID_INPUT", "本机凭据路径必须指向普通文件。");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || (!windows && info.uid !== userInfo().uid)) {
      throw new BztError("INVALID_INPUT", "本机凭据目录必须由当前用户控制。");
    }
    if (windows) {
      // Own the staging directory even if PowerShell stops before reporting whether it created the file.
      staging = await mkdtemp(join(dir, ".credentials-"));
      pending = join(staging, "pending");
      ownsPending = true;
      const write =
        options.writeWindowsFile ?? writePrivateWindowsCredentialFile;
      if (
        !(await write(
          pending,
          content,
          options.windowsSystemRoot,
          options.signal,
        ))
      )
        return { path, saved: false, acl: "failed" };
    } else {
      await chmod(dir, 0o700);
      const file = await open(pending, "wx", 0o600);
      ownsPending = true;
      try {
        await file.chmod(0o600);
        options.signal?.throwIfAborted();
        await file.writeFile(content, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
    }
    options.signal?.throwIfAborted();
    await rename(pending, path);
    ownsPending = false;
    return {
      path,
      saved: true,
      acl: windows ? "restricted" : "not-applicable",
    };
  } catch (error) {
    if (
      error instanceof BztError ||
      error instanceof SecurityCheckError ||
      error instanceof InstallTargetPathError
    )
      throw error;
    throw new BztError("INVALID_INPUT", "无法安全保存本机禅道凭据。");
  } finally {
    if (ownsPending) await rm(pending, { force: true }).catch(() => undefined);
    if (staging) await rmdir(staging).catch(() => undefined);
  }
}

export async function validateZentaoCredentials(
  runtime: WorkbenchRuntime,
  input: CredentialInput,
  signal?: AbortSignal,
): Promise<void> {
  const env = {
    BZT_CONFIG: runtime.env.BZT_CONFIG,
    BZT_HOME: runtime.env.BZT_HOME,
    ZENTAO_TIMEOUT_MS: runtime.env.ZENTAO_TIMEOUT_MS,
    ZENTAO_BASE_URL: input.baseUrl,
    ZENTAO_ACCOUNT: input.account.trim(),
    ZENTAO_PASSWORD: input.password,
  };
  const config = await loadConfig({ homeDir: runtime.homeDir, env });
  signal?.throwIfAborted();
  // The portal uses the same authenticated read path. Initialization needs no local business database.
  const client = createZentaoReadClient({
    baseUrl: config.zentao.baseUrl,
    account: env.ZENTAO_ACCOUNT,
    password: input.password,
    timezone: config.timezone,
    clock: runtime.clock,
    env,
    logSink: () => {},
    isRevoked: () => signal?.aborted === true,
  });
  try {
    const viewer = await getCurrentUser(client);
    if (viewer.account !== env.ZENTAO_ACCOUNT) {
      throw new BztError("AUTH_FAILED", "登录账号与禅道返回的身份不一致。");
    }
  } finally {
    revokeZentaoReadClient(client);
  }
}

export async function prepareCredentialValidation(runtime: WorkbenchRuntime) {
  const { stateDir } = await loadFileConfig(runtime);
  if (!stateDir) {
    throw new BztError(
      "CONFIG_MISSING",
      "无法确定本机凭据目录，请设置 BZT_HOME。",
    );
  }
  return {
    homeDir: stateDir,
    validate: (input: CredentialInput, signal: AbortSignal) =>
      validateZentaoCredentials(runtime, input, signal),
  };
}
