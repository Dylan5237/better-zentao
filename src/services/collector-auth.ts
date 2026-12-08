import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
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
import {
  createPartitionedReadPool,
  type PartitionedReadPool,
} from "../core/http-policy.ts";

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
const instance = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const credentialsDocument = z.strictObject({
  instances: z.record(instance, credentialsSchema),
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

export interface CredentialPathStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
}

/**
 * 校验采集凭据文件权限：默认要求仅属主可访问，兼容 systemd LoadCredential 只读 ACL 挂载（0440 root:root）。
 */
export function isAllowedCollectorCredentialFile(
  fileStat: Pick<CredentialPathStat, "isFile" | "mode" | "uid" | "gid">,
  dirStat: CredentialPathStat | undefined,
  fromCredentialsDir: boolean,
  currentPlatform: NodeJS.Platform = platform(),
): boolean {
  if (!fileStat.isFile()) return false;
  if (currentPlatform === "win32") return true;
  if ((fileStat.mode & 0o077) === 0) return true;
  if (!fromCredentialsDir || !dirStat) return false;
  return (
    fileStat.uid === 0 &&
    fileStat.gid === 0 &&
    (fileStat.mode & 0o7337) === 0 &&
    dirStat.isDirectory() &&
    !dirStat.isSymbolicLink() &&
    dirStat.uid === 0 &&
    dirStat.gid === 0 &&
    (dirStat.mode & 0o027) === 0
  );
}

export async function loadCollectorCredentials(
  provider: CollectorCredentialProvider,
  instanceId?: string,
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
  const fromCredentialsDir = provider.path === undefined && dir !== undefined;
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
      const dirMetadata =
        fromCredentialsDir && !windows && dir ? await lstat(dir) : undefined;
      if (
        !isAllowedCollectorCredentialFile(
          metadata,
          dirMetadata,
          fromCredentialsDir,
        )
      )
        throw new BztError(
          "PERMISSION_DENIED",
          "采集凭据必须为仅属主可访问的普通文件。",
        );
      if (metadata.size > 8192)
        throw new BztError("INVALID_INPUT", "采集凭据文件大小不合法。");
      try {
        const content: unknown = JSON.parse(await file.readFile("utf8"));
        const document = credentialsDocument.safeParse(content);
        if (document.success)
          return instanceId === undefined
            ? undefined
            : document.data.instances[instanceId];
        // 旧格式仅供不指定实例的独立调用，避免跨实例复用凭据。
        if (instanceId === undefined) return validateCredentials(content);
        throw new BztError("INVALID_INPUT", "采集凭据须按实例登记。");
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
  | "ready"
  | "recovering"
  | "auth_failed"
  | "suspended"
  | "revoked"
  | "unconfigured";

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
  readonly protection?: {
    readonly read: () => number;
    readonly save: (rejections: number) => void;
  };
  readonly env?: ZentaoTokenExchangeConfig["env"];
  readonly logSink?: ZentaoTokenExchangeConfig["logSink"];
  readonly readPool?: PartitionedReadPool;
  readonly instanceHash?: string;
  readonly audit?: (
    event: Omit<CollectorAuthStatus, "scope"> & {
      readonly event: "collector_auth";
      readonly instanceId: string;
    },
  ) => void;
}) {
  const { clock, instanceId, credentials } = options;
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
  const readPool =
    options.readPool ??
    createPartitionedReadPool({
      perInstanceLimit: 4,
      perUserLimit: 1,
      authReserve: 2,
    });
  const instanceHash = options.instanceHash ?? options.instanceId;
  const transport = {
    baseUrl: options.baseUrl,
    clock,
    env: options.env,
    logSink: options.logSink,
    readPool,
    instanceHash,
  };
  let current: { base: ZentaoReadClient; scoped: ZentaoReadClient } | undefined;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let failures = 0;
  let rejections = 0;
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
    if (
      status.state === state &&
      status.errorCode === errorCode &&
      state !== "ready"
    )
      return;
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
        (credentials &&
          (await loadCollectorCredentials(credentials, instanceId)));
      if (version !== generation) return;
      if (!secret) {
        transition("unconfigured");
        return;
      }
      rejections = options.protection?.read() ?? rejections;
      if (rejections >= 2) {
        transition("suspended", "AUTH_FAILED");
        return;
      }
      transition("recovering");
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
      options.protection?.save(0);
      rejections = 0;
      current = { base, scoped: createScopedCollectorClient(base, scope) };
      failures = 0;
      retryAt = 0;
      transition("ready");
    } catch (error) {
      if (version !== generation) return;
      const code =
        error instanceof BztError ? error.code : "ZENTAO_UNAVAILABLE";
      if (code === "AUTH_FAILED" && !base) {
        rejections++;
        try {
          options.protection?.save(rejections);
        } catch {
          transition("suspended", code);
          return;
        }
        if (rejections >= 2) {
          transition("suspended", code);
          return;
        }
      }
      transition("auth_failed", code);
      if (
        automatic &&
        ((!base && code === "AUTH_FAILED") ||
          (error instanceof BztError && error.retryable))
      ) {
        const delay = Math.min(300_000, 5000 * 2 ** Math.min(failures++, 6));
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
      status.state === "suspended" ||
      retryAt > clock() ||
      (!automatic && !manual)
    )
      return Promise.resolve();
    clearTimer();
    const version = generation;
    inFlight = Promise.resolve()
      .then(async () => {
        if (version !== generation) return;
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
    async canRotate() {
      if (credentials?.kind !== "os_credential_file") return false;
      return loadCollectorCredentials(credentials, instanceId).then(
        Boolean,
        () => false,
      );
    },
    client(): ZentaoReadClient {
      if (!current) throw new BztError("AUTH_FAILED", "采集会话尚不可用。");
      return current.scoped;
    },
    rotate(): Promise<void> {
      options.protection?.save(0);
      rejections = 0;
      reset();
      transition("unconfigured");
      return start();
    },
    login(input: CollectorCredentials): Promise<void> {
      if (credentials?.kind !== "manual_memory")
        throw new BztError("PERMISSION_DENIED", "当前采集模式未启用手工认证。");
      const manual = validateCredentials(input);
      options.protection?.save(0);
      rejections = 0;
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
