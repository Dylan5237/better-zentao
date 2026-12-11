import type { Clock } from "../core/clock.ts";
import type { PartitionedReadPool } from "../core/http-policy.ts";
import { exchangeZentaoToken } from "./internal/http.ts";
import { withZentaoWriteAuthorization as runWithWriteAuthorization } from "./internal/write-authorization.ts";
import {
  getReadClient,
  registerReadClient,
  registerScopedCollectorReadClient,
  revokeReadClient,
} from "./internal/read-client.ts";

const readClientBrand: unique symbol = Symbol("ZentaoReadClient");

export type ZentaoReadClient = Readonly<{ [readClientBrand]: true }>;

export function withZentaoWriteAuthorization<T>(
  assertCurrent: () => void,
  run: () => Promise<T>,
  storyTargets?: ReadonlyMap<number, number>,
): Promise<T> {
  return runWithWriteAuthorization(assertCurrent, run, storyTargets);
}

type ZentaoReadCredentials =
  | { readonly password: string; readonly token?: never }
  | { readonly token: string; readonly password?: never };

export type ZentaoReadConfig = ZentaoReadCredentials & {
  readonly baseUrl: string;
  readonly account: string;
  /** 读取池的额外登录 Token（ADR-27 提议）；省略时与单 Token 行为完全一致。 */
  readonly tokens?: readonly string[];
  readonly clock: Clock;
  readonly timezone?: string;
  readonly env?: Readonly<{
    ZENTAO_TIMEOUT_MS?: string;
    BZT_LOG_LEVEL?: string;
  }>;
  readonly logSink?: (line: string) => void;
  readonly onAuthFailed?: () => void;
  readonly isRevoked?: () => boolean;
  readonly readPool?: PartitionedReadPool;
  readonly instanceHash?: string;
  readonly sessionTraceId?: string;
};

export interface ZentaoTokenExchangeConfig {
  readonly baseUrl: string;
  readonly account: string;
  readonly password: string;
  readonly clock: Clock;
  readonly env?: Readonly<{
    ZENTAO_TIMEOUT_MS?: string;
    BZT_LOG_LEVEL?: string;
  }>;
  readonly logSink?: (line: string) => void;
  readonly readPool?: PartitionedReadPool;
  readonly instanceHash?: string;
}

export function exchangeZentaoSessionToken(
  config: ZentaoTokenExchangeConfig,
): Promise<{ readonly token: string }> {
  return exchangeZentaoToken(config);
}

export function createZentaoReadClient(
  config: ZentaoReadConfig,
): ZentaoReadClient {
  const client = newReadClient();
  registerReadClient(client, config);
  return client;
}

function newReadClient(): ZentaoReadClient {
  const client: ZentaoReadClient = Object.freeze(
    Object.defineProperty(
      { [readClientBrand]: true as const },
      readClientBrand,
      { enumerable: false },
    ),
  );
  return client;
}

export interface CollectorReadScope {
  readonly products: readonly number[];
  readonly projects: readonly number[];
  readonly allowDirectory?: boolean;
}

export function createScopedCollectorClient(
  base: ZentaoReadClient,
  scope: CollectorReadScope,
): ZentaoReadClient {
  const client = newReadClient();
  registerScopedCollectorReadClient(client, base, scope);
  return client;
}

export function isScopedCollectorClient(client: ZentaoReadClient): boolean {
  return getReadClient(client).collector === true;
}

export function revokeZentaoReadClient(client: ZentaoReadClient): void {
  revokeReadClient(client);
}
