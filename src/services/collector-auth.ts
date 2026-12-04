import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { platform } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  createScopedCollectorClient,
  createZentaoReadClient,
  exchangeZentaoSessionToken,
  revokeZentaoReadClient,
  type CollectorReadScope,
  type ZentaoReadClient,
  type ZentaoTokenExchangeConfig,
} from "../api/client.ts";
import { getCurrentUser } from "../api/org.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv } from "../core/config.ts";
import { BztError, type ErrorCode } from "../core/errors.ts";

export { createScopedCollectorClient };

const credentialsSchema = z.strictObject({
  account: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
  password: z
    .string()
    .max(4096)
    .refine((value) => value.trim() !== ""),
});
type CollectorCredentials = z.input<typeof credentialsSchema>;
export type CollectorCredentialProvider =
  | {
      readonly kind: "os_credential_file";
      readonly path?: string;
      readonly env?: ConfigEnv;
    }
  | { readonly kind: "env_secret"; readonly env?: ConfigEnv }
  | { readonly kind: "manual_memory" };

function validateCredentials(input: unknown): CollectorCredentials {
  const result = credentialsSchema.safeParse(input);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "采集凭据格式不合法。");
  return result.data;
}

export async function loadCollectorCredentials(
  provider: CollectorCredentialProvider,
): Promise<CollectorCredentials | undefined> {
  if (provider.kind === "manual_memory") return;
  const env = provider.env ?? {};
  if (provider.kind === "env_secret") {
    const { BZT_COLLECTOR_ACCOUNT: account, BZT_COLLECTOR_PASSWORD: password } =
      env;
    if (account === undefined && password === undefined) return;
    return validateCredentials({ account, password });
  }
  const dir = env.CREDENTIALS_DIRECTORY;
  const path =
    provider.path ?? (dir ? join(dir, "collector-auth.json") : undefined);
  if (path === undefined) return;
  if (!isAbsolute(path))
    throw new BztError("INVALID_INPUT", "采集凭据路径必须为绝对路径。");
  const windows = platform() === "win32";
  try {
    const file = await open(
      path,
      constants.O_RDONLY |
        (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK),
    );
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || (!windows && (metadata.mode & 0o077) !== 0))
        throw new BztError(
          "PERMISSION_DENIED",
          "采集凭据必须为仅属主可访问的普通文件。",
        );
      if (metadata.size > 8192)
        throw new BztError("INVALID_INPUT", "采集凭据文件大小不合法。");
      try {
        return validateCredentials(JSON.parse(await file.readFile("utf8")));
      } catch {
        throw new BztError("INVALID_INPUT", "采集凭据文件无法解析。");
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof BztError) throw error;
    throw new BztError("CONFIG_MISSING", "无法读取采集凭据文件。");
  }
}

type CollectorAuthState =
  "ready" | "recovering" | "auth_failed" | "revoked" | "unconfigured";

interface CollectorAuthStatus {
  readonly state: CollectorAuthState;
  readonly lastAuthenticatedAt: number | null;
  readonly errorCode: ErrorCode | null;
  readonly scope: Readonly<CollectorReadScope>;
}

export function createBackgroundCollectorAuth(options: {
  readonly baseUrl: string;
  readonly instanceId: string;
  readonly clock: Clock;
  readonly credentials?: CollectorCredentialProvider;
  readonly scope: CollectorReadScope;
  readonly env?: ZentaoTokenExchangeConfig["env"];
  readonly logSink?: ZentaoTokenExchangeConfig["logSink"];
  readonly audit?: (
    event: Omit<CollectorAuthStatus, "scope"> & {
      readonly event: "collector_auth";
      readonly instanceId: string;
    },
  ) => void;
}) {
  const { clock, instanceId, credentials } = options;
  const instance = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
  const ids = z.array(z.int().positive());
  if (
    !instance.safeParse(instanceId).success ||
    !ids.safeParse(options.scope.products).success ||
    !ids.safeParse(options.scope.projects).success
  )
    throw new BztError("INVALID_INPUT", "采集实例或授权范围不合法。");
  const scope = Object.freeze({
    products: Object.freeze([...new Set(options.scope.products)]),
    projects: Object.freeze([...new Set(options.scope.projects)]),
    allowDirectory: options.scope.allowDirectory === true,
  });
  const automatic =
    credentials !== undefined && credentials.kind !== "manual_memory";
  const transport = {
    baseUrl: options.baseUrl,
    clock,
    env: options.env,
    logSink: options.logSink,
  };
  let current: { base: ZentaoReadClient; scoped: ZentaoReadClient } | undefined;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let failures = 0;
  let retryAt = 0;
  let status: CollectorAuthStatus = {
    state: "unconfigured",
    lastAuthenticatedAt: null,
    errorCode: null,
    scope,
  };

  function transition(
    state: CollectorAuthState,
    errorCode: ErrorCode | null = null,
  ): void {
    const lastAuthenticatedAt =
      state === "ready" ? clock() : status.lastAuthenticatedAt;
    status = Object.freeze({ state, errorCode, lastAuthenticatedAt, scope });
    try {
      options.audit?.({
        event: "collector_auth",
        instanceId,
        state,
        lastAuthenticatedAt,
        errorCode,
      });
    } catch {
      // 认证与撤销不能依赖审计回调是否可用。
    }
  }

  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function drop(): void {
    if (current) {
      revokeZentaoReadClient(current.scoped);
      revokeZentaoReadClient(current.base);
      current = undefined;
    }
  }

  function reset(): void {
    generation++;
    clearTimer();
    drop();
    inFlight = undefined;
    failures = 0;
    retryAt = 0;
  }

  async function authenticate(
    version: number,
    manual?: CollectorCredentials,
  ): Promise<void> {
    let base: ZentaoReadClient | undefined;
    try {
      const secret =
        manual ??
        (credentials && (await loadCollectorCredentials(credentials)));
      if (version !== generation) return;
      if (!secret) {
        transition("unconfigured");
        return;
      }
      const { token } = await exchangeZentaoSessionToken({
        ...transport,
        ...secret,
      });
      if (version !== generation) return;
      const account = secret.account;
      base = createZentaoReadClient({
        ...transport,
        account,
        token,
        isRevoked: () => version !== generation,
        onAuthFailed() {
          if (current?.base !== base) return;
          reset();
          transition(automatic ? "recovering" : "unconfigured", "AUTH_FAILED");
          if (automatic) void start();
        },
      });
      const viewer = await getCurrentUser(base);
      if (version !== generation) return;
      if (viewer.account !== account)
        throw new BztError("AUTH_FAILED", "采集身份复核未通过。");
      current = { base, scoped: createScopedCollectorClient(base, scope) };
      failures = 0;
      retryAt = 0;
      transition("ready");
    } catch (error) {
      if (version !== generation) return;
      failures++;
      const code =
        error instanceof BztError ? error.code : "ZENTAO_UNAVAILABLE";
      transition("auth_failed", code);
      if (automatic && failures < 5) {
        const delay = Math.min(60_000, 1000 * 2 ** (failures - 1));
        retryAt = clock() + delay;
        timer = setTimeout(() => {
          retryAt = 0;
          void start();
        }, delay);
        timer.unref();
      }
    } finally {
      if (base && current?.base !== base) revokeZentaoReadClient(base);
    }
  }

  function start(manual?: CollectorCredentials): Promise<void> {
    if (inFlight) return inFlight;
    if (
      current ||
      status.state === "revoked" ||
      failures >= 5 ||
      retryAt > clock() ||
      (!automatic && !manual)
    )
      return Promise.resolve();
    clearTimer();
    const version = generation;
    inFlight = Promise.resolve()
      .then(async () => {
        if (version !== generation) return;
        transition("recovering");
        await authenticate(version, manual);
      })
      .finally(() => {
        if (version === generation) inFlight = undefined;
      });
    return inFlight;
  }

  void start();
  return {
    start: () => start(),
    status: () => status,
    client(): ZentaoReadClient {
      if (!current) throw new BztError("AUTH_FAILED", "采集会话尚不可用。");
      return current.scoped;
    },
    rotate(): Promise<void> {
      reset();
      transition("unconfigured");
      return start();
    },
    login(input: CollectorCredentials): Promise<void> {
      if (credentials?.kind !== "manual_memory")
        throw new BztError("PERMISSION_DENIED", "当前采集模式未启用手工认证。");
      const manual = validateCredentials(input);
      reset();
      transition("unconfigured");
      return start(manual);
    },
    revoke(): void {
      reset();
      transition("revoked");
    },
  };
}
