import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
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
import { readPrivateCredentialFile } from "./credential-file-access.ts";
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

async function readSmallFile(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 1024 * 1024) {
    throw new BztError("INVALID_INPUT", "本机凭据来源不是有效的配置文件。");
  }
  return readFile(path, "utf8");
}

export async function readEnvFile(
  path: string,
  windowsRoot?: string,
): Promise<CredentialEnv> {
  try {
    const env = parseEnv(
      (await readPrivateCredentialFile(path, windowsRoot)).replace(
        /^\uFEFF/u,
        "",
      ),
    );
    if (Object.keys(env).some((key) => key.toUpperCase() === "NODE_OPTIONS"))
      throw new BztError("INVALID_INPUT", "凭据文件不能指定 Node 启动选项。");
    const credentials: CredentialEnv = {};
    for (const key of credentialKeys) {
      if (env[key] !== undefined) credentials[key] = env[key];
    }
    return credentials;
  } catch (error) {
    if (error instanceof BztError) throw error;
    throw new BztError("INVALID_INPUT", "无法读取本机禅道凭据文件。");
  }
}

const jsonHost = z.object({
  mcpServers: z.object({
    "better-zentao": z.object({
      args: z.array(z.string()),
      cwd: z.string().optional(),
    }),
  }),
});

// Consume strings and comments before looking for TOML table or array boundaries.
const tomlTokens =
  /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\r?\n|[[\]{},]|[\s\S]/gu;
const codexTable =
  /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:better-zentao|"better-zentao"|'better-zentao')\s*\]$/u;
const tomlString = /"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'/gu;

function codexArgs(text: string): string[] {
  let managed = false;
  let found = false;
  let args: string[] | undefined;
  let line = "";
  const nesting: string[] = [];
  for (const [token] of (text + "\n").matchAll(tomlTokens)) {
    if (token.startsWith("#")) continue;
    if (token === '"' || token === "'") return [];
    if (token === "[" || token === "{") nesting.push(token);
    if (
      (token === "]" && nesting.pop() !== "[") ||
      (token === "}" && nesting.pop() !== "{")
    )
      return [];
    if (nesting.length || !token.endsWith("\n")) {
      line += token;
      continue;
    }
    const statement = line.trim();
    line = "";
    if (statement.startsWith("[")) {
      managed = codexTable.test(statement);
      if (managed && found) return [];
      found ||= managed;
    } else if (managed) {
      const value = /^(?:args|"args"|'args')\s*=\s*([\s\S]*)$/u.exec(
        statement,
      )?.[1];
      if (value === undefined) continue;
      if (args || !value.startsWith("[") || !value.endsWith("]")) return [];
      const array = value.slice(1, -1);
      if (
        !/^\s*(?:s(?:\s*,\s*s)*\s*,?)?\s*$/u.test(
          array.replace(tomlString, "s"),
        )
      )
        return [];
      args = [...array.matchAll(tomlString)].map(([quoted]) => {
        if (quoted.startsWith("'")) return quoted.slice(1, -1);
        return z.string().parse(JSON.parse(quoted));
      });
    }
  }
  return nesting.length ? [] : (args ?? []);
}

function envFilePaths(args: string[], cwd?: string): string[] {
  const paths: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg?.startsWith("-") || arg === "--" || arg === "-") break;
    const flag = /^--env-file(?:-if-exists)?(?:=(.*))?$/u.exec(arg);
    if (!flag) continue;
    const path = flag[1] ?? args[++index];
    if (!path || path.includes("\0")) continue;
    if (isAbsolute(path)) paths.push(resolve(path));
    else if (cwd && isAbsolute(cwd)) paths.push(resolve(cwd, path));
  }
  return paths;
}

async function readHostPaths(homeDir: string) {
  return Promise.all(
    [
      ".codex/config.toml",
      ".claude.json",
      ".gemini/settings.json",
      ".workbuddy/mcp.json",
    ].map(async (name) => {
      try {
        const text = (await readSmallFile(join(homeDir, name))).replace(
          /^\uFEFF/u,
          "",
        );
        if (name.endsWith(".toml")) return envFilePaths(codexArgs(text));
        const entry = jsonHost.parse(JSON.parse(text)).mcpServers[
          "better-zentao"
        ];
        return envFilePaths(entry.args, entry.cwd);
      } catch {
        return [];
      }
    }),
  );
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
  const paths = homeDir?.trim()
    ? (await readHostPaths(homeDir.trim())).flat()
    : [];
  const stateDir =
    env.BZT_HOME?.trim() ||
    (homeDir?.trim() && join(homeDir.trim(), ".better-zentao"));
  const files: { path: string; kind: "mcp-env-file" | "credentials-file" }[] = [
    ...new Set(paths),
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
        if (file.kind !== "mcp-env-file") return undefined;
        return {
          ...file,
          hasAll: false,
          matchesTarget: false,
          ...(error instanceof BztError &&
            error.code === "PERMISSION_DENIED" && { accessDenied: true }),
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
    restrictToCurrentUser?: (path: string) => Promise<boolean>;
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
  const pending = join(dir, ".credentials-" + randomUUID() + ".tmp");
  let ownsPending = false;
  try {
    options.signal?.throwIfAborted();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || (!windows && info.uid !== userInfo().uid)) {
      throw new BztError("INVALID_INPUT", "本机凭据目录必须由当前用户控制。");
    }
    if (!windows) await chmod(dir, 0o700);
    const file = await open(pending, "wx", 0o600);
    ownsPending = true;
    try {
      if (windows) {
        const restricted = await options
          .restrictToCurrentUser?.(pending)
          .catch(() => false);
        if (!restricted) return { path, saved: false, acl: "failed" };
      } else {
        await file.chmod(0o600);
      }
      options.signal?.throwIfAborted();
      await file.writeFile(content, "utf8");
      await file.sync();
    } finally {
      await file.close();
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
    if (error instanceof BztError) throw error;
    throw new BztError("INVALID_INPUT", "无法安全保存本机禅道凭据。");
  } finally {
    if (ownsPending) await rm(pending, { force: true }).catch(() => undefined);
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
