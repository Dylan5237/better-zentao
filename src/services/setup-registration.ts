import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { readCodexSetupRegistration } from "./install-agent-toml.ts";

export type SetupAgentName = "codex" | "claude" | "gemini" | "workbuddy";
export interface SetupRegistration {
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
    const path = isAbsolute(value)
      ? resolve(value)
      : cwd && isAbsolute(cwd)
        ? resolve(cwd, value)
        : undefined;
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
            : resolve(dirname(path), cwd),
      cwdIsStable: cwd !== undefined,
    };
  }
  const entry = jsonRegistration.parse(JSON.parse(text)).mcpServers?.[
    "better-zentao"
  ];
  const cwd =
    agent === "claude" && runtimeCwd
      ? resolve(runtimeCwd, entry?.cwd ?? ".")
      : entry?.cwd;
  return {
    registered: entry !== undefined,
    args: entry?.args,
    cwd,
    cwdIsStable: isAbsolute(cwd ?? ""),
    config: entry?.env?.BZT_CONFIG,
    setupTarget: entry?.env?.BZT_SETUP_TARGET,
    registeredBaseUrl: entry?.env?.ZENTAO_BASE_URL,
    passwordInRegistration: entry?.env?.ZENTAO_PASSWORD !== undefined,
    accountInRegistration: entry?.env?.ZENTAO_ACCOUNT !== undefined,
  };
}
