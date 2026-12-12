import { createHash } from "node:crypto";
import { z } from "zod";
import { currentZentaoWriteAuthorization } from "./write-authorization.ts";
import { untilAbort } from "../../core/abort.ts";
import type { Clock } from "../../core/clock.ts";
import { resolveZentaoTimeout } from "../../core/config.ts";
import { currentUserDto } from "../../core/dto/org.ts";
import { storyAssignmentTargetDto } from "../../core/dto/story.ts";
import { BztError } from "../../core/errors.ts";
import {
  readRetryDelaysMs,
  withInstanceWriteLock,
  withReadSlot,
  type PartitionedReadPool,
} from "../../core/http-policy.ts";
import {
  httpLogIds,
  httpPathTemplate,
  writeHttpLog,
  writeServerEvent,
} from "../../core/logger.ts";
import type { HttpLogIds } from "../../core/logger.ts";
import { authFailed, createZentaoAuth } from "./auth.ts";
import { normalizeZentaoBaseUrl } from "./base-url.ts";
import { assertNoBusinessError } from "./business-error.ts";
import { currentReadScope, withFreshReads } from "../../core/read-cache.ts";
import { withSharedTokenSlot } from "../../core/token-queue.ts";

const tokenPath = "/api.php/v1/tokens";
const viewerPath = "/api.php/v1/user";
const storyDetailPath = "/api.php/v1/stories/{id}";
const writeMethod = z.enum(["POST", "PUT", "PATCH", "DELETE"]);
const objectId = z.int().positive();
const nonBlankCredential = z.string().refine((value) => value.trim() !== "");
const loginCredentials = z.object({
  account: nonBlankCredential,
  password: nonBlankCredential,
});

export interface ZentaoHttpOptions {
  readonly baseUrl: string;
  readonly account: string;
  /** 密码登录模式必填；Token-only 模式（传入 token）省略。 */
  readonly password?: string;
  readonly clock: Clock;
  readonly env?: Readonly<{
    ZENTAO_TIMEOUT_MS?: string;
    BZT_LOG_LEVEL?: string;
  }>;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logSink?: (line: string) => void;
  /**
   * ADR-22 Token-only 模式：持有静态 Token 而非密码。
   * 读取 401 先按 ADR-24 复核身份；确认失效才清除 Token 并上抛 AUTH_FAILED。
   */
  readonly token?: string;
  /** Token-only 模式下复核确认 Token 失效时触发，供服务端立即撤销会话。 */
  readonly onAuthFailed?: () => void;
  /** 发送前最终撤销检查（在取得写锁与异步等待之后、实际 fetch 之前调用）。 */
  readonly isRevoked?: () => boolean;
  /** 可选分区读取并发池（Server 1.0）。 */
  readonly readPool?: PartitionedReadPool;
  /** 仅多通道客户端在分区池中按令牌分流。单通道保留原有的认证复核排队顺序。 */
  readonly pooledReads?: boolean;
  /** 分区并发池所需的实例哈希键。 */
  readonly instanceHash?: string;
  /** 服务端生成的审计关联标识，独立于凭据与浏览器会话 ID。 */
  readonly sessionTraceId?: string;
}

/** ADR-22：一次性换取禅道 Token，不保留密码。 */
export async function exchangeZentaoToken(options: {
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
  readonly fetch?: typeof fetch;
}): Promise<{ readonly token: string }> {
  const credentials = loginCredentials.safeParse(options);
  if (!credentials.success)
    throw new BztError("INVALID_INPUT", "禅道账号和密码不能为空白。");
  const normalized = normalizeZentaoBaseUrl(options.baseUrl);
  if (!normalized) throw new BztError("INVALID_INPUT", "禅道基础地址不合法。");
  const url = new URL(tokenPath.slice(1), normalized.href).href;
  const timeoutMs = resolveZentaoTimeout(options.env);
  const started = options.clock();
  const perform = async () => {
    const controller = new AbortController();
    const expired = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => {
      expired.resolve("timeout");
      controller.abort();
    }, timeoutMs);
    const exchange = async (): Promise<
      | { kind: "ok"; status: number; text: string }
      | { kind: "http-error"; status: number }
      | { kind: "network" }
    > => {
      try {
        const response = await (options.fetch ?? fetch)(url, {
          method: "POST",
          // SSRF 防线：凭据绝不随重定向转发（docs/06 §2.2）。
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(credentials.data),
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) {
          void response.body?.cancel().catch(() => {});
          return { kind: "http-error", status: response.status };
        }
        return {
          kind: "ok",
          status: response.status,
          text: await response.text(),
        };
      } catch {
        return { kind: "network" };
      }
    };
    const outcome = await Promise.race([exchange(), expired.promise]).finally(
      () => clearTimeout(timer),
    );
    const status =
      outcome === "timeout" || outcome.kind === "network" ? 0 : outcome.status;
    try {
      writeHttpLog(
        {
          method: "POST",
          pathTemplate: tokenPath,
          status,
          durationMs: Math.max(0, options.clock() - started),
        },
        options.logSink,
        options.env,
      );
    } catch {
      // 日志输出失败不掩盖认证响应。
    }
    if (outcome === "timeout") {
      throw new BztError("ZENTAO_TIMEOUT", "禅道认证请求超时。");
    }
    if (outcome.kind === "network") {
      throw new BztError("ZENTAO_UNAVAILABLE", "无法连接禅道。");
    }
    if (outcome.kind === "http-error") {
      if (outcome.status === 429)
        throw new BztError("ZENTAO_UNAVAILABLE", "禅道认证请求受到频率限制。", {
          status: 429,
        });
      if ([400, 401, 403, 423].includes(outcome.status)) throw authFailed();
      if (outcome.status >= 400 && outcome.status < 500)
        throw new BztError("CONFIG_MISSING", "禅道认证入口不可用。");
      throw new BztError("ZENTAO_UNAVAILABLE", "无法连接禅道。", {
        status: outcome.status,
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(outcome.text);
    } catch {
      throw authFailed();
    }
    const parsed = z
      .object({ token: z.string().refine((value) => value.trim() !== "") })
      .safeParse(payload);
    if (!parsed.success) throw authFailed();
    // 校验 Fetch 实际发送的头值，无效 Token 不能进入后续业务请求。
    if (
      new Headers({ Token: parsed.data.token }).get("Token") !==
      parsed.data.token
    )
      throw authFailed();
    return { token: parsed.data.token };
  };
  if (options.readPool && options.instanceHash) {
    return options.readPool.withReadSlot(
      {
        instanceHash: options.instanceHash,
        account: credentials.data.account,
        priority: "auth",
      },
      perform,
    );
  }
  return perform();
}

export interface ReadRequest extends HttpLogIds {
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean;
  readonly roundDeadline?: number;
  readonly pathTemplate: string;
  readonly params?: Readonly<Record<string, number>>;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly schemaFields?: readonly string[];
}

export interface ReadCapture {
  readonly observeSession: (token: string) => void;
}

export interface ReadResponse<T> {
  readonly status: number;
  readonly body: T;
}

interface WriteRequest extends ReadRequest {
  readonly beforeSend?: () => Promise<void>;
  readonly method: z.infer<typeof writeMethod>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly allowReceiptMessage?: boolean;
}

interface PreparedRequest extends HttpLogIds {
  readonly method: "GET" | WriteRequest["method"];
  readonly url: string;
  readonly pathTemplate: string;
  readonly body?: string;
}

type FailedAttempt =
  | { kind: "timeout" }
  | { kind: "network" }
  | { kind: "http-error"; status: number };
type Attempt =
  { kind: "success"; text: string; status: number } | FailedAttempt;

interface SharedRead {
  readonly promise: Promise<Attempt>;
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
  settled: boolean;
}

const unknownWrite = Object.freeze({
  status: "unknown",
  retryable: false,
  message: "禅道写入结果无法确认，请回读或反查，禁止重新创建。",
} as const);
type WriteReceipt<T> = { status: "accepted"; data: T } | typeof unknownWrite;

/** CR-008 §4.4：发送前（getSession 阶段）认证失败，写入未派发。 */
function preSendAuthFailure(cause: BztError): BztError {
  return new BztError("AUTH_FAILED", cause.message, { phase: "pre_send" });
}

function preSendScopeDenied(
  message = "无法确认需求仍属于本次授权产品。",
): BztError {
  return new BztError("PERMISSION_DENIED", message, { phase: "pre_send" });
}

/** CR-008 §4.4：派发后收到 401，写入可能已进入禅道业务处理。 */
function postSendAuthFailure(): BztError {
  return new BztError(
    "AUTH_FAILED",
    "禅道认证失败，无法确认该写入是否已执行。",
    { phase: "post_send" },
  );
}

function requestUrl(baseUrl: string, request: ReadRequest): string {
  const { pathTemplate, params = {}, query = {} } = request;
  if (
    !httpPathTemplate.safeParse(pathTemplate).success ||
    pathTemplate === tokenPath
  ) {
    throw new BztError("INVALID_INPUT", "禅道业务请求路径模板不合法。");
  }
  const placeholders = new Set<string>();
  const path = pathTemplate
    .slice(1)
    .replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (_match, key: string) => {
      const id = objectId.safeParse(params[key]);
      if (!Object.hasOwn(params, key) || !id.success) {
        throw new BztError("INVALID_INPUT", "禅道路径参数必须为正整数。");
      }
      placeholders.add(key);
      return String(id.data);
    });
  if (Object.keys(params).some((key) => !placeholders.has(key))) {
    throw new BztError("INVALID_INPUT", "禅道路径参数与模板不匹配。");
  }
  const url = new URL(path, baseUrl);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, String(value));
  return url.href;
}

function prepareRequest(
  baseUrl: string,
  method: PreparedRequest["method"],
  request: ReadRequest,
): PreparedRequest {
  const logIds = httpLogIds.safeParse(request);
  if (!logIds.success)
    throw new BztError("INVALID_INPUT", "禅道请求日志标识不合法。");
  return {
    method,
    url: requestUrl(baseUrl, request),
    pathTemplate: request.pathTemplate,
    ...logIds.data,
  };
}

function encodeBody(body: WriteRequest["body"]): string | undefined {
  if (body === undefined) return undefined;
  try {
    const encoded = JSON.stringify(body);
    if (encoded !== undefined) return encoded;
  } catch {
    // 序列化错误不应带出写入正文。
  }
  throw new BztError("INVALID_INPUT", "禅道写入正文无法编码为 JSON。");
}

function isTransient(result: FailedAttempt): boolean {
  return (
    result.kind !== "http-error" ||
    result.status === 408 ||
    result.status === 429 ||
    result.status >= 500
  );
}

function requestError(result: FailedAttempt): BztError {
  if (result.kind === "timeout")
    return new BztError("ZENTAO_TIMEOUT", "禅道请求超时。");
  if (result.kind === "network")
    return new BztError("ZENTAO_UNAVAILABLE", "无法连接禅道。");
  const { status } = result;
  if (status === 408) return new BztError("ZENTAO_TIMEOUT", "禅道请求超时。");
  if (status === 429)
    return new BztError("ZENTAO_UNAVAILABLE", "禅道请求受到频率限制。", {
      status,
    });
  if (status === 401) return authFailed();
  if (status === 403)
    return new BztError("PERMISSION_DENIED", "禅道拒绝访问该资源。");
  if (status === 404)
    return new BztError("NOT_FOUND", "禅道对象不存在或不可见。");
  if (status >= 400 && status < 500) {
    return new BztError("ZENTAO_BUSINESS_ERROR", "禅道返回业务错误。", {
      status,
    });
  }
  return new BztError("ZENTAO_UNAVAILABLE", "禅道返回异常状态。", { status });
}

type AuthRecheck =
  | { outcome: "valid" | "invalid" | "not_dispatched" }
  | { outcome: "unavailable"; error: BztError };

function classifyAuthRecheck(
  probe: Attempt | undefined,
  account: string,
): AuthRecheck {
  if (probe === undefined) return { outcome: "not_dispatched" };
  if (probe.kind === "success") {
    try {
      const viewer = decodeJson(probe.text, currentUserDto);
      return { outcome: viewer.account === account ? "valid" : "invalid" };
    } catch {
      // 无法解码的响应无法证明 Token 已失效。
    }
  } else if (probe.kind === "http-error" && probe.status === 401) {
    return { outcome: "invalid" };
  } else if (isTransient(probe)) {
    return { outcome: "unavailable", error: requestError(probe) };
  }
  return {
    outcome: "unavailable",
    error: new BztError(
      "ZENTAO_UNAVAILABLE",
      "无法确认禅道登录状态，请稍后重试。",
    ),
  };
}

const executionAccessDenied = z.object({
  status: z.literal("fail"),
  message: z.enum(["您无权访问该迭代！", "您无权访问该迭代!"]),
});

function decodeJson<T>(
  text: string,
  schema: z.ZodType<T>,
  schemaFields?: readonly string[],
  allowReceiptMessage = false,
  executionTasks = false,
): T {
  let payload: unknown;
  let decoded: z.ZodSafeParseResult<T> | undefined;
  try {
    payload = text === "" ? undefined : JSON.parse(text);
    decoded = schema.safeParse(payload);
  } catch (error) {
    if (error instanceof BztError) throw error;
    // ZenTao 22.6 may append a task list after rejecting an inaccessible execution.
    if (executionTasks) {
      const prefix = /^\s*(\{[^{}]{1,400}\})\s*(?:\{|$)/u.exec(text)?.[1];
      if (prefix) {
        try {
          payload = JSON.parse(prefix);
        } catch {
          /* 保留正常的解码失败。 */
        }
        if (!executionAccessDenied.safeParse(payload).success)
          payload = undefined;
      }
    }
  }
  if (executionTasks && executionAccessDenied.safeParse(payload).success)
    throw new BztError("PERMISSION_DENIED", "当前账号没有该迭代的查看权限。");
  // 即使端点解码异常，响应中明确的业务失败仍可安全识别。
  assertNoBusinessError(
    payload,
    decoded?.success === true,
    allowReceiptMessage,
  );
  if (decoded?.success) return decoded.data;
  const fields = new Set<string>();
  for (const issue of decoded?.error?.issues ?? []) {
    const [first, second] = issue.path;
    const field =
      Array.isArray(payload) && typeof first === "number" ? second : first;
    if (typeof field === "string" && schemaFields?.includes(field))
      fields.add(field);
  }
  throw new BztError(
    "ZENTAO_SCHEMA_MISMATCH",
    "禅道响应无法按预期结构解码。",
    fields.size > 0 ? { fields: [...fields] } : undefined,
  );
}

export async function decodeReadResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  schemaFields?: readonly string[],
): Promise<T> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw requestError({ kind: "http-error", status: response.status });
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw requestError({ kind: "network" });
  }
  return decodeJson(text, schema, schemaFields);
}

export function createZentaoHttp(options: ZentaoHttpOptions) {
  const tokenOnly = options.token !== undefined;
  const credentials = tokenOnly
    ? undefined
    : loginCredentials.safeParse(options);
  if (!tokenOnly && !credentials?.success)
    throw new BztError("INVALID_INPUT", "禅道账号和密码不能为空白。");
  if (tokenOnly && !nonBlankCredential.safeParse(options.token).success)
    throw new BztError("INVALID_INPUT", "禅道 Token 不能为空白。");
  const normalized = normalizeZentaoBaseUrl(options.baseUrl);
  if (!normalized) throw new BztError("INVALID_INPUT", "禅道基础地址不合法。");
  const baseUrl = normalized.href;
  const {
    env,
    clock,
    logSink,
    account,
    readPool,
    instanceHash,
    onAuthFailed,
    isRevoked,
  } = options;
  const timeoutMs = resolveZentaoTimeout(env);
  const fetcher = options.fetch ?? fetch;
  const sleep =
    options.sleep ??
    ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function logResult(
    request: Pick<
      PreparedRequest,
      "method" | "pathTemplate" | "opId" | "objectId"
    >,
    status: number,
    started: number,
  ): void {
    const { method, pathTemplate, opId, objectId } = request;
    try {
      writeHttpLog(
        {
          method,
          pathTemplate,
          status,
          durationMs: Math.max(0, clock() - started),
          opId,
          objectId,
        },
        logSink,
        env,
      );
    } catch {
      // 日志输出失败时仍须保留已经取得的传输回执。
    }
  }

  const inflightReads = new Map<string, SharedRead>();
  // 同一令牌只能串行发送。让实例池跳过仍在等待它的读取，给其他通道保留额度。
  // 写入、探查和跨读取池互斥仍以 withSharedTokenSlot 为准。
  const tokenKey = tokenOnly
    ? createHash("sha256")
        .update(baseUrl)
        .update("\n")
        .update(options.token)
        .digest("hex")
    : undefined;
  const serialKey = options.pooledReads ? tokenKey : undefined;

  /**
   * M2 性能治理：同一 Token 的上游请求串行发送。
   * 禅道 22.6 的 ztSessionHandler 读不加锁、写为原地覆盖，同一 Token 的并发
   * 请求可能读到空会话并回写，导致 401。串行化只包住实际 fetch，不包 401
   * 复核与重试流程，避免复核探针被自己阻塞。密码模式（本地 CLI）保持原行为；
   * 队列在进程内按实例 + Token 共享，覆盖同一 Token 的多个客户端。
   */
  async function withTokenSlot<T>(
    token: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!tokenKey || token === undefined) return run();
    return withSharedTokenSlot(tokenKey, run);
  }

  async function sendDirect(
    request: PreparedRequest,
    token?: string,
    roundSignal?: AbortSignal,
  ): Promise<Attempt> {
    const { url, method, body } = request;
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token !== undefined) headers.Token = token;
    const started = clock();
    const controller = new AbortController();
    const expired = Promise.withResolvers<Attempt>();
    const timer = setTimeout(() => {
      expired.resolve({ kind: "timeout" });
      controller.abort();
    }, timeoutMs);

    async function exchange(): Promise<Attempt> {
      try {
        roundSignal?.throwIfAborted();
        const response = await fetcher(url, {
          method,
          headers,
          body,
          redirect: "error",
          signal: roundSignal
            ? AbortSignal.any([controller.signal, roundSignal])
            : controller.signal,
        });
        if (!response.ok || controller.signal.aborted || roundSignal?.aborted) {
          // 失败正文不会参与重试、错误摘要或日志。
          void response.body?.cancel().catch(() => {});
          return { kind: "http-error", status: response.status };
        }
        return {
          kind: "success",
          text: await response.text(),
          status: response.status,
        };
      } catch {
        return { kind: "network" };
      }
    }

    try {
      const result = await untilAbort(
        Promise.race([exchange(), expired.promise]),
        roundSignal,
      );
      logResult(request, "status" in result ? result.status : 0, started);
      return result;
    } catch (error) {
      logResult(request, 0, started);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(
    request: PreparedRequest,
    token?: string,
    roundSignal?: AbortSignal,
    guard?: () => void,
  ): Promise<Attempt> {
    return withTokenSlot(token, () => {
      guard?.();
      return sendDirect(request, token, roundSignal);
    });
  }

  const loginRequest: PreparedRequest | undefined = credentials?.success
    ? {
        method: "POST",
        pathTemplate: tokenPath,
        url: new URL(tokenPath.slice(1), baseUrl).href,
        body: JSON.stringify(credentials.data),
      }
    : undefined;
  const auth = createZentaoAuth(async () => {
    if (tokenOnly) {
      // ADR-22：Token 失效后不自动重登，直接拒绝。
      throw new BztError("AUTH_FAILED", "禅道 Token 已失效，请重新认证。", {
        phase: "pre_send",
      });
    }
    if (!loginRequest) throw authFailed();
    const result = await withReadSlot(() => send(loginRequest));
    if (result.kind === "success") return result.text;
    if (
      result.kind === "http-error" &&
      result.status >= 400 &&
      !isTransient(result)
    )
      throw authFailed();
    throw requestError(result);
  });
  if (tokenOnly) {
    // 预注入静态 Token；401 时由 invalidate 清除，不再重登。
    auth.seedSession(options.token);
  }
  let tokenRevoked = false;
  const isReadSessionRevoked = () => tokenRevoked || isRevoked?.() === true;

  const viewerRequest = prepareRequest(baseUrl, "GET", {
    pathTemplate: viewerPath,
  });

  let authRecheck: Promise<AuthRecheck> | undefined;

  /**
   * ADR-24：读取收到 401 后先用同一 Token 复核身份。
   * 只有 /user 返回 401 或已核对的账号不匹配才撤销会话。
   * 并发 401 共用一次复核并走认证保留通道。
   */
  async function confirmTokenUsable(
    session: Awaited<ReturnType<typeof auth.getSession>>,
    failed: Pick<PreparedRequest, "pathTemplate" | "objectId">,
  ): Promise<AuthRecheck> {
    if (authRecheck) return authRecheck;
    const pending = (async () => {
      const started = clock();
      // 排队取得认证槽位后再次检查撤销：等待期间用户可能已退出或重新登录，
      // 不能再用旧 Token 发出复核请求。
      let dispatched = false;
      const runProbe = () => {
        if (isReadSessionRevoked()) throw authFailed();
        return send(viewerRequest, session.token, undefined, () => {
          if (isReadSessionRevoked()) throw authFailed();
          dispatched = true;
        });
      };
      let probe: Attempt | undefined;
      try {
        probe =
          readPool && instanceHash
            ? await readPool.withReadSlot(
                { instanceHash, account, priority: "auth" },
                runProbe,
              )
            : await withReadSlot(runProbe);
      } catch {
        probe = undefined;
      }
      const result = classifyAuthRecheck(probe, account);
      if (options.sessionTraceId !== undefined) {
        try {
          writeServerEvent(
            {
              event: "auth_recheck",
              sessionTraceId: options.sessionTraceId,
              account,
              ...(instanceHash === undefined ? {} : { instanceHash }),
              pathTemplate: failed.pathTemplate,
              ...(failed.objectId === undefined
                ? {}
                : { objectId: failed.objectId }),
              probeDispatched: dispatched,
              probeStatus: probe && "status" in probe ? probe.status : 0,
              outcome: result.outcome,
              tokenUsable: result.outcome === "valid",
              durationMs: Math.max(0, clock() - started),
            },
            logSink,
            env,
          );
        } catch {
          // 日志输出失败不改变鉴权结论。
        }
      }
      // 该复核由会话共享，单个读取取消后仍要处理已确认的会话失效。
      if (result.outcome === "invalid" && !isReadSessionRevoked()) {
        auth.invalidate(session);
        onAuthFailed?.();
      }
      return result;
    })();
    authRecheck = pending.finally(() => {
      authRecheck = undefined;
    });
    return authRecheck;
  }

  async function getProbeSender(
    request: Pick<PreparedRequest, "method" | "pathTemplate" | "objectId">,
  ): Promise<{ send: typeof fetch; sessionToken: string }> {
    const session = await auth.getSession();
    const send: typeof fetch = async (input, init) => {
      if (
        !(input instanceof URL) ||
        !input.href.startsWith(baseUrl) ||
        init?.redirect !== "error" ||
        init.method !== request.method
      ) {
        throw new BztError("PERMISSION_DENIED", "探查发送地址或方法不合法。");
      }
      const started = clock();
      let status = 0;
      try {
        const response = await withTokenSlot(session.token, () => {
          if (isRevoked?.()) throw authFailed();
          return fetcher(input, {
            method: request.method,
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              Token: session.token,
            },
            body: init.body,
            signal: init.signal,
          });
        });
        status = response.status;
        if (status === 401) auth.invalidate(session);
        // 发送层的中止信号覆盖响应正文。保留服务器的状态码供探查判定。
        const body = await response.text();
        return new Response(body === "" ? null : body, { status });
      } finally {
        logResult(request, status, started);
      }
    };
    return { send, sessionToken: session.token };
  }

  function read<T>(request: ReadRequest, schema: z.ZodType<T>): Promise<T>;
  function read<T>(
    request: ReadRequest,
    schema: z.ZodType<T>,
    capture: ReadCapture,
  ): Promise<ReadResponse<T>>;
  async function read<T>(
    request: ReadRequest,
    schema: z.ZodType<T>,
    capture?: ReadCapture,
  ): Promise<T | ReadResponse<T>> {
    const prepared = prepareRequest(baseUrl, "GET", request);
    const { roundDeadline, isAuthorized } = request;
    if (roundDeadline !== undefined && !Number.isSafeInteger(roundDeadline))
      throw new BztError("INVALID_INPUT", "禅道读取轮次截止时间不合法。");
    const timeLeft =
      roundDeadline === undefined ? undefined : roundDeadline - clock();
    const deadlineSignal =
      timeLeft === undefined
        ? undefined
        : timeLeft <= 0
          ? AbortSignal.abort()
          : AbortSignal.timeout(Math.min(timeLeft, 2_147_483_647));
    const signal =
      deadlineSignal && request.signal
        ? AbortSignal.any([deadlineSignal, request.signal])
        : (deadlineSignal ?? request.signal);
    const ensureReadable = () => {
      if (
        deadlineSignal?.aborted ||
        (roundDeadline !== undefined && clock() >= roundDeadline)
      )
        throw new BztError("ZENTAO_TIMEOUT", "禅道读取轮次已达到截止时间。");
      if (isReadSessionRevoked() || isAuthorized?.() === false)
        throw authFailed();
      signal?.throwIfAborted();
    };
    const wait = async <R>(result: Promise<R>) => {
      try {
        return await untilAbort(result, signal);
      } catch (error) {
        if (signal?.aborted) ensureReadable();
        throw error;
      }
    };
    let replayed = false;
    let retries = 0;
    for (;;) {
      ensureReadable();
      const session = await (signal
        ? wait(auth.getSession())
        : auth.getSession());
      capture?.observeSession(session.token);
      // M2 性能治理：同一 Token 的重复 GET 合并为一次上游读取。
      // 共享发送使用独立的取消控制器：单个调用方取消只释放自己的等待；
      // 最后一个等待方取消时才中止实际发送，避免取消耦合与无谓请求。
      // 客户端私有的在途表已隔离实例与静态会话。复核、探查和写入不加入旧读取。
      const scope = currentReadScope();
      const dedupeKey =
        tokenOnly &&
        scope !== null &&
        !capture &&
        prepared.pathTemplate !== viewerPath &&
        !currentZentaoWriteAuthorization()
          ? scope + "\n" + prepared.url
          : undefined;
      let result: Attempt;
      if (dedupeKey) {
        let entry = inflightReads.get(dedupeKey);
        if (!entry) {
          const controller = new AbortController();
          const waiters = new Set([ensureReadable]);
          // 共享发送不绑定任何单一等待方的轮次截止或取消信号：各等待方在
          // 自己的等待上执行截止检查，最后一个等待方离开时才中止发送。
          const sharedSignal = controller.signal;
          const ensureSharedDispatch = () => {
            sharedSignal.throwIfAborted();
            for (const ensureWaiterReadable of waiters) {
              try {
                ensureWaiterReadable();
                return;
              } catch {
                // 该等待方已失效，继续查找仍能授权本次发送的调用方。
              }
            }
            throw authFailed();
          };
          const runRead = () =>
            send(prepared, session.token, sharedSignal, ensureSharedDispatch);
          const promise =
            readPool && instanceHash
              ? readPool.withReadSlot(
                  {
                    instanceHash,
                    account,
                    serialKey,
                    signal: sharedSignal,
                  },
                  runRead,
                )
              : withReadSlot(runRead, sharedSignal);
          const created: SharedRead = {
            promise,
            controller,
            waiters,
            settled: false,
          };
          entry = created;
          inflightReads.set(dedupeKey, created);
          void promise
            .finally(() => {
              created.settled = true;
              if (inflightReads.get(dedupeKey) === created)
                inflightReads.delete(dedupeKey);
            })
            .catch(() => {});
        }
        const sharedEntry = entry;
        const sharedKey = dedupeKey;
        sharedEntry.waiters.add(ensureReadable);
        function release() {
          if (!sharedEntry.waiters.delete(ensureReadable)) return;
          signal?.removeEventListener("abort", onAbort);
          if (sharedEntry.waiters.size === 0 && !sharedEntry.settled) {
            // 最后一个等待方离开：立即摘下共享条目再中止，晚到的调用方重新发起读取。
            if (inflightReads.get(sharedKey) === sharedEntry)
              inflightReads.delete(sharedKey);
            sharedEntry.controller.abort(signal?.reason);
          }
        }
        function onAbort() {
          release();
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          result = await (signal
            ? wait(sharedEntry.promise)
            : sharedEntry.promise);
        } catch (error) {
          // 共享发送被拒绝时，各等待方仍报告自身的授权、取消或超时原因。
          ensureReadable();
          throw error;
        } finally {
          release();
        }
      } else {
        const runRead = () => {
          ensureReadable();
          return send(prepared, session.token, signal, ensureReadable);
        };
        result =
          readPool && instanceHash
            ? await readPool.withReadSlot(
                { instanceHash, account, serialKey, signal },
                runRead,
              )
            : await withReadSlot(runRead, signal);
      }
      // 迟到响应：等待期间会话撤销、授权失效、调用方取消或轮次超时，都不交付。
      ensureReadable();
      if (result.kind === "success") {
        const body = decodeJson(
          result.text,
          schema,
          request.schemaFields,
          false,
          request.pathTemplate === "/api.php/v1/executions/{id}/tasks",
        );
        return capture ? { status: result.status, body } : body;
      }
      if (result.kind === "http-error" && result.status === 401) {
        if (tokenOnly) {
          // ADR-24：禅道可能对单个产品/需求返回 401，而 Token 仍然有效。
          ensureReadable();
          if (prepared.pathTemplate === viewerPath) {
            auth.invalidate(session);
            onAuthFailed?.();
            throw authFailed();
          }
          const probe = confirmTokenUsable(session, prepared);
          const recheck = await (signal ? wait(probe) : probe);
          ensureReadable();
          if (
            recheck.outcome === "unavailable" ||
            recheck.outcome === "not_dispatched"
          ) {
            const error =
              recheck.outcome === "unavailable" ? recheck.error : undefined;
            throw new BztError(
              error?.code ?? "ZENTAO_UNAVAILABLE",
              error?.message ?? "无法确认禅道登录状态，请稍后重试。",
              { ...error?.details, phase: "auth_recheck" },
            );
          }
          if (recheck.outcome === "invalid") throw authFailed();
          throw new BztError(
            "PERMISSION_DENIED",
            "禅道拒绝了该次读取，但登录仍然有效。",
          );
        }
        auth.invalidate(session);
        if (replayed) throw authFailed();
        replayed = true;
        continue;
      }
      const delay = readRetryDelaysMs[retries];
      if (!isTransient(result) || delay === undefined)
        throw requestError(result);
      retries++;
      await (signal ? wait(sleep(delay)) : sleep(delay));
    }
  }

  async function write<T>(
    request: WriteRequest,
    schema: z.ZodType<T>,
  ): Promise<WriteReceipt<T>> {
    const authorization = currentZentaoWriteAuthorization();
    if (!writeMethod.safeParse(request.method).success) {
      throw new BztError("INVALID_INPUT", "禅道写入方法不合法。");
    }
    const prepared: PreparedRequest = {
      ...prepareRequest(baseUrl, request.method, request),
      body: encodeBody(request.body),
    };
    return withInstanceWriteLock(baseUrl, async () => {
      if (isRevoked?.()) throw preSendAuthFailure(authFailed());
      let session;
      try {
        session = await auth.getSession();
      } catch (error) {
        // 发送前认证失败（含 Token 失效重登被拒）是明确的 pre_send 拒绝。
        if (error instanceof BztError && error.code === "AUTH_FAILED")
          throw preSendAuthFailure(error);
        throw error;
      }
      if (request.beforeSend) await withFreshReads(request.beforeSend);
      if (
        isRevoked?.() ||
        request.isAuthorized?.() === false ||
        request.signal?.aborted
      ) {
        auth.invalidate(session);
        throw preSendAuthFailure(authFailed());
      }
      const guard = () => {
        if (
          isRevoked?.() ||
          request.isAuthorized?.() === false ||
          request.signal?.aborted
        ) {
          auth.invalidate(session);
          throw preSendAuthFailure(authFailed());
        }
        try {
          authorization?.assertCurrent();
        } catch (error) {
          if (error instanceof BztError && error.code === "AUTH_FAILED")
            throw preSendAuthFailure(error);
          if (
            authorization?.storyTargets &&
            error instanceof BztError &&
            error.code === "PERMISSION_DENIED"
          )
            throw preSendScopeDenied(error.message);
          throw error;
        }
      };
      const storyTargets = authorization?.storyTargets;
      const result = storyTargets
        ? await withTokenSlot(session.token, async () => {
            guard();
            const id = request.params?.id;
            const product = id === undefined ? undefined : storyTargets.get(id);
            if (
              !tokenOnly ||
              request.method !== "POST" ||
              request.pathTemplate !== `${storyDetailPath}/assign` ||
              id === undefined ||
              product === undefined
            )
              throw preSendScopeDenied();
            // 同一个真实 Token 槽位内连续回读与发送，避免经 read() 再次排队。
            let target: z.output<typeof storyAssignmentTargetDto> | undefined;
            try {
              const proof = await sendDirect(
                prepareRequest(baseUrl, "GET", {
                  pathTemplate: storyDetailPath,
                  params: { id },
                  objectId: id,
                  opId: prepared.opId,
                }),
                session.token,
                request.signal,
              );
              if (proof.kind === "success")
                target = decodeJson(proof.text, storyAssignmentTargetDto);
            } catch {
              // 没有可信的回读，下面拒绝派发。
            }
            guard();
            if (
              target?.id !== id ||
              target.product !== product ||
              target.deleted
            )
              throw preSendScopeDenied();
            return sendDirect(prepared, session.token);
          })
        : await send(prepared, session.token, undefined, guard);
      if (result.kind === "success") {
        try {
          return {
            status: "accepted",
            data: decodeJson(
              result.text,
              schema,
              undefined,
              request.allowReceiptMessage,
            ),
          };
        } catch (error) {
          if (
            error instanceof BztError &&
            error.code === "ZENTAO_SCHEMA_MISMATCH"
          )
            return unknownWrite;
          throw error;
        }
      }
      if (
        result.kind === "http-error" &&
        result.status >= 400 &&
        !isTransient(result)
      ) {
        // docs/06 §2.2 无法证明 401 的写请求未进入业务处理。
        if (result.status === 401) {
          auth.invalidate(session);
          if (tokenOnly) onAuthFailed?.();
          throw postSendAuthFailure();
        }
        throw requestError(result);
      }
      return unknownWrite;
    });
  }

  function revoke(): void {
    tokenRevoked = tokenOnly;
    auth.clearSession();
  }

  return { read, write, getProbeSender, revoke };
}
