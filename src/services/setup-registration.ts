import { dirname, isAbsolute, parse, resolve, sep } from "node:path";
import { z } from "zod";
import { readCodexSetupRegistration } from "./install-agent-toml.ts";

export type SetupAgentName = "codex" | "claude" | "gemini" | "workbuddy";
export interface CentralDestination {
  readonly origin: string;
  readonly instance: string;
  readonly baseUrl: string;
}

export function centralEnvironment(
  central?: CentralDestination,
): Record<string, string> {
  return central
    ? {
        BZT_CENTRAL_ORIGIN: central.origin,
        BZT_CENTRAL_INSTANCE: central.instance,
      }
    : {};
}

export function matchesDestination(
  saved: SetupRegistration,
  central?: CentralDestination,
) {
  if (!saved.registered && !saved.args) return true;
  if (!central)
    return (
      saved.centralOrigin === undefined &&
      saved.centralInstance === undefined &&
      !saved.args?.includes("--central")
    );
  return (
    saved.centralOrigin === central.origin &&
    saved.centralInstance === central.instance &&
    saved.setupTarget === central.baseUrl &&
    saved.args?.at(-1) === "--central" &&
    !saved.accountInRegistration &&
    !saved.passwordInRegistration
  );
}

export interface SetupRegistration {
  centralOrigin?: string;
  centralInstance?: string;
  registered?: boolean;
  args?: string[];
  config?: string;
  cwd?: string;
  cwdIsStable?: boolean;
  passwordInRegistration?: boolean;
  accountInRegistration?: boolean;
  registeredBaseUrl?: string;
  setupTarget?: string;
}

export interface CredentialReference {
  path: string;
  args: string[];
}

export function isFullyQualifiedPath(path: string) {
  return isAbsolute(path) && (sep !== "\\" || parse(path).root.length > 1);
}

function resolveHostPath(path: string, cwd?: string) {
  if (isFullyQualifiedPath(path)) return resolve(path);
  if (!cwd || !isFullyQualifiedPath(cwd)) return undefined;
  // Windows 的 D:file 依赖 D 盘的工作目录；安装进程的每盘工作目录不属于宿主。
  if (
    sep === "\\" &&
    /^[a-z]:/iu.test(path) &&
    path.slice(0, 2).toLowerCase() !== cwd.slice(0, 2).toLowerCase()
  )
    return undefined;
  return resolve(cwd, path);
}

export function credentialReferences(
  args: string[],
  cwd?: string,
  nodeOptionsOnly = false,
) {
  const resolved: CredentialReference[] = [];
  let hasUnresolved = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg?.startsWith("-") || arg === "--" || arg === "-") {
      if (nodeOptionsOnly) continue;
      break;
    }
    const flag = /^--env-file(?:-if-exists)?(?:=(.*))?$/u.exec(arg);
    if (!flag) continue;
    const value = flag[1] ?? args[++index];
    if (!value || /[\p{Cc}\u2028\u2029]/u.test(value)) {
      hasUnresolved = true;
      continue;
    }
    const path = resolveHostPath(value, cwd);
    if (!path) {
      hasUnresolved = true;
      continue;
    }
    resolved.push({ path, args: flag[1] === undefined ? [arg, value] : [arg] });
  }
  return { resolved, hasUnresolved };
}

const jsonRegistration = z.object({
  mcpServers: z
    .object({
      "better-zentao": z
        .object({
          args: z.array(z.string()).optional(),
          cwd: z.string().optional(),
          env: z
            .object({
              BZT_CENTRAL_ORIGIN: z.string().optional(),
              BZT_CENTRAL_INSTANCE: z.string().optional(),
              BZT_CONFIG: z.string().optional(),
              BZT_SETUP_TARGET: z.string().optional(),
              ZENTAO_BASE_URL: z.string().optional(),
              ZENTAO_ACCOUNT: z.unknown().optional(),
              ZENTAO_PASSWORD: z.unknown().optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

export function parseSetupRegistration(
  content: string | undefined,
  path: string,
  agent: SetupAgentName,
  home: string,
  runtimeCwd?: string,
): SetupRegistration {
  if (content === undefined) return {};
  if (Buffer.byteLength(content) > 1024 * 1024)
    throw new Error("无效的宿主配置。");
  const text = content.replace(/^\uFEFF/u, "");
  if (agent === "codex") {
    const entry = readCodexSetupRegistration(text);
    const cwd = entry.cwd;
    return {
      ...entry,
      cwd:
        cwd === undefined
          ? runtimeCwd
          : /^~(?:[/\\]|$)/u.test(cwd)
            ? resolve(home, "." + cwd.slice(1))
            : resolveHostPath(cwd, dirname(path)),
      cwdIsStable: cwd !== undefined,
    };
  }
  const entry = jsonRegistration.parse(JSON.parse(text)).mcpServers?.[
    "better-zentao"
  ];
  const cwd =
    agent === "claude" && runtimeCwd
      ? resolveHostPath(entry?.cwd ?? ".", runtimeCwd)
      : entry?.cwd;
  return {
    registered: entry !== undefined,
    args: entry?.args,
    cwd,
    cwdIsStable: isFullyQualifiedPath(cwd ?? ""),
    centralOrigin: entry?.env?.BZT_CENTRAL_ORIGIN,
    centralInstance: entry?.env?.BZT_CENTRAL_INSTANCE,
    config: entry?.env?.BZT_CONFIG,
    setupTarget: entry?.env?.BZT_SETUP_TARGET,
    registeredBaseUrl: entry?.env?.ZENTAO_BASE_URL,
    passwordInRegistration: entry?.env?.ZENTAO_PASSWORD !== undefined,
    accountInRegistration: entry?.env?.ZENTAO_ACCOUNT !== undefined,
  };
}
