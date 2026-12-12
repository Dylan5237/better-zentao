import {
  normalizeCredentialInstance,
  readEnvFile,
  readLauncherEnvFile,
} from "../../services/credentials.ts";
import { credentialReferences } from "../../services/setup-registration.ts";
import type { SetupOptions } from "../../services/setup.ts";
type ConfigEnv = SetupOptions["env"];

export async function resolveMcpCredentialEnvironment({
  env,
  execArgs,
  cwd,
  requirePrivateFile = false,
}: {
  env: ConfigEnv;
  execArgs?: string[];
  cwd?: string;
  requirePrivateFile?: boolean;
}) {
  const { resolved: refs, hasUnresolved } = credentialReferences(
    execArgs ?? [],
    cwd,
    true,
  );
  if (hasUnresolved) return invalidSource();
  try {
    const target = env.BZT_SETUP_TARGET;
    const validationTarget = target && normalizeCredentialInstance(target);
    if (!refs.length) {
      if (requirePrivateFile)
        return {
          ok: false as const,
          code: "CONFIG_MISSING",
          message: "集中包需要单独的受保护凭据文件，请重新运行 setup。",
        };
      if (
        validationTarget &&
        (!env.ZENTAO_BASE_URL ||
          normalizeCredentialInstance(env.ZENTAO_BASE_URL) !== validationTarget)
      )
        return mismatch();
      return { ok: true as const, values: env };
    }
    const source = refs.length === 1 && refs[0];
    if (!source) return invalidSource();
    const values = requirePrivateFile
      ? await readEnvFile(source.path, env.SystemRoot ?? env.SYSTEMROOT)
      : await readLauncherEnvFile(source.path);
    if (
      !values.ZENTAO_BASE_URL ||
      !values.ZENTAO_ACCOUNT?.trim() ||
      !values.ZENTAO_PASSWORD?.trim()
    )
      return invalidSource();
    const instance = normalizeCredentialInstance(values.ZENTAO_BASE_URL);
    if (
      (validationTarget && validationTarget !== instance) ||
      (env.ZENTAO_BASE_URL &&
        normalizeCredentialInstance(env.ZENTAO_BASE_URL) !== instance)
    )
      return mismatch();
    return {
      ok: true as const,
      values: { ...env, ...values, ZENTAO_BASE_URL: instance },
    };
  } catch {
    return invalidSource();
  }
}

function mismatch() {
  return {
    ok: false as const,
    code: "CREDENTIAL_INSTANCE_MISMATCH",
    message: "本机凭据的禅道实例与 MCP 启动地址不匹配。",
  };
}

function invalidSource() {
  return {
    ok: false as const,
    code: "CONFIG_REQUIRED",
    message: "MCP 启动需要同一可读文件中的完整禅道凭据。",
  };
}
