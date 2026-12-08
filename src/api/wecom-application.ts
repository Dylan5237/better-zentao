import { z } from "zod";
import { fetchWecomApplication } from "./internal/wecom-application-transport.ts";
import { untilAbort } from "../core/abort.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv } from "../core/config.ts";
import {
  isVerifiedWorkbenchLink,
  notificationMessageSchema,
  type NotificationMessage,
} from "../core/notification-contract.ts";
import { wecomUserIdSchema } from "../core/wecom-identity.ts";
import { assertSafeNotificationData } from "../core/notification-privacy.ts";

/** 注入传输仅用于离线验证。URL 可含凭据，禁止写入日志。 */
export type WecomTransport = (request: {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly body?: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly status: number; readonly body: string }>;

export type WecomDeliveryResult =
  | { readonly status: "accepted"; readonly retryable: false }
  | {
      readonly status: "failed";
      readonly reasonCode: string;
      readonly retryable: boolean;
    }
  | {
      readonly status: "unknown";
      readonly reasonCode: string;
      readonly retryable: false;
    };

export interface WecomApplicationChannel {
  send(
    wecomUserId: string,
    message: NotificationMessage,
    signal?: AbortSignal,
    options?: {
      readonly beforeDispatch?: () =>
        string | undefined | Promise<string | undefined>;
    },
  ): Promise<WecomDeliveryResult>;
}

export type WecomRecipientVisibility =
  | { readonly visible: true }
  | {
      readonly visible: false;
      readonly reasonCode: string;
      readonly retryable: boolean;
    };

export interface WecomApplicationWithVisibility extends WecomApplicationChannel {
  configured(): boolean;
  checkRecipientVisible(
    wecomUserId: string,
    signal?: AbortSignal,
  ): Promise<WecomRecipientVisibility>;
}

export interface WecomApplicationOptions {
  readonly clock: Clock;
  readonly env?: ConfigEnv;
  readonly config?: {
    readonly corpId?: string;
    readonly agentId?: number;
    readonly verifiedWorkbenchUrl?: string;
    readonly allowInsecureWorkbenchHttp?: boolean;
  };
  readonly timeoutMs?: number;
  readonly transport?: WecomTransport;
}

const receipt = z.object({
  errcode: z.int(),
  invaliduser: z.string().optional(),
  unlicenseduser: z.string().optional(),
  invalidparty: z.string().optional(),
  invalidtag: z.string().optional(),
});
const sendMessageId = z.object({
  msgid: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\s\p{Cc}\p{Cf}]+$/u),
});
const tokenReceipt = z.object({
  access_token: z.string().trim().min(1),
  expires_in: z.int().positive(),
});
const agentReceipt = z.object({
  agentid: z.int().positive(),
  close: z.literal(0),
});
const userReceipt = z.object({ userid: z.string(), status: z.literal(1) });
const authCodes = new Set([40001, 40014, 42001]);
const transientCodes = new Set([-1, 45009, 45011]);
const authStatuses = new Set([401, 403]);
type Failed = Extract<WecomDeliveryResult, { status: "failed" }>;

function failed(reasonCode: string, retryable = false): Failed {
  return { status: "failed", reasonCode, retryable };
}

function bodyOf(
  wecomUserId: string,
  agentId: number,
  message: NotificationMessage,
) {
  const routing = {
    touser: wecomUserId,
    agentid: agentId,
    msgtype: message.type,
  };
  switch (message.type) {
    case "text":
      return { ...routing, text: { content: message.content } };
    case "markdown":
      return { ...routing, markdown: { content: message.content } };
    case "textcard": {
      const { title, description, url, btntxt } = message;
      return { ...routing, textcard: { title, description, url, btntxt } };
    }
  }
}

export function createWecomApplicationChannel(
  options: WecomApplicationOptions,
): WecomApplicationWithVisibility {
  const {
    env = {},
    config,
    clock,
    transport = fetchWecomApplication,
    timeoutMs = 10_000,
  } = options;
  const corpId = config?.corpId ?? env.BZT_WECOM_CORP_ID?.trim();
  const agentId = z
    .int()
    .positive()
    .safeParse(config?.agentId ?? Number(env.BZT_WECOM_AGENT_ID));
  const secret = (env.BZT_WECOM_APP_SECRET ?? env.WECOM_APP_SECRET)?.trim();
  type Session = { readonly value: string; readonly expiresAt: number };
  let cachedToken: Session | undefined;
  let requestingToken: Promise<Session | Failed> | undefined;

  async function request(
    path: "gettoken" | "agent/get" | "user/get" | "message/send",
    query: Readonly<Record<string, string>>,
    outerSignal: AbortSignal | undefined,
    body?: object,
  ) {
    const url = new URL("/cgi-bin/" + path, "https://qyapi.weixin.qq.com");
    url.search = new URLSearchParams(query).toString();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = outerSignal
      ? AbortSignal.any([outerSignal, timeout])
      : timeout;
    let raw: unknown;
    let status: number;
    try {
      signal.throwIfAborted();
      const response = await untilAbort(
        transport({
          url: url.href,
          method: body === undefined ? "GET" : "POST",
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        }),
        signal,
      );
      signal.throwIfAborted();
      status = response.status;
      raw = status === 200 ? JSON.parse(response.body) : undefined;
    } catch {
      // 异常详情、URL 和响应原文可能含凭据或人员资料。
      return {
        reason: signal.aborted
          ? timeout.aborted
            ? "timeout"
            : "aborted"
          : "transport_error",
      };
    }
    return { status, raw, data: receipt.safeParse(raw).data };
  }

  type Reply = Awaited<ReturnType<typeof request>>;

  function preflightFailure(reply: Reply): Failed | undefined {
    if (reply.status === undefined || reply.status >= 500)
      return failed(reply.reason ?? "upstream_unavailable", true);
    if (reply.status === 429) return failed("rate_limited", true);
    if (reply.status === 403) return failed("app_auth_failed");
    if (reply.status === 401 || authCodes.has(reply.data?.errcode ?? 0))
      return failed("app_auth_failed", true);
    if (reply.status === 408) return failed("timeout", true);
    if (reply.status >= 400) return failed("preflight_rejected");
    if (reply.status !== 200 || !reply.data)
      return failed("invalid_preflight_receipt", true);
    if (transientCodes.has(reply.data.errcode))
      return failed(
        reply.data.errcode === -1 ? "upstream_unavailable" : "rate_limited",
        true,
      );
  }

  async function getToken(
    corp: string,
    appSecret: string,
    signal?: AbortSignal,
  ): Promise<Session | Failed> {
    if (signal?.aborted) return failed("aborted", true);
    if (cachedToken && clock() < cachedToken.expiresAt) return cachedToken;
    // 并发投递共享一次令牌读取，各自独立等待。
    requestingToken ??= requestToken(corp, appSecret).finally(() => {
      requestingToken = undefined;
    });
    try {
      return await untilAbort(requestingToken, signal);
    } catch {
      return failed(signal?.aborted ? "aborted" : "transport_error", true);
    }
  }

  async function requestToken(
    corp: string,
    appSecret: string,
  ): Promise<Session | Failed> {
    const started = clock();
    const reply = await request(
      "gettoken",
      { corpid: corp, corpsecret: appSecret },
      undefined,
    );
    const problem = preflightFailure(reply);
    if (problem) return problem;
    const token = tokenReceipt.safeParse(reply.raw);
    if (reply.data?.errcode !== 0 || !token.success)
      return failed("app_auth_failed");
    const { access_token: value, expires_in: lifetime } = token.data;
    cachedToken = {
      value,
      expiresAt: started + Math.max(0, Math.min(lifetime, 7200) - 60) * 1000,
    };
    return cachedToken;
  }

  function invalidate(token: Session): void {
    if (cachedToken === token) cachedToken = undefined;
  }

  async function checkRecipient(
    token: Session,
    application: number,
    recipient: string,
    signal?: AbortSignal,
  ): Promise<Failed | undefined> {
    const agent = await request(
      "agent/get",
      { access_token: token.value, agentid: String(application) },
      signal,
    );
    const appIssue = preflightFailure(agent);
    if (appIssue) return appIssue;
    if (
      agent.data?.errcode !== 0 ||
      agentReceipt.safeParse(agent.raw).data?.agentid !== application
    )
      return failed("invalid_agent");
    const user = await request(
      "user/get",
      { access_token: token.value, userid: recipient },
      signal,
    );
    const userIssue = preflightFailure(user);
    if (userIssue) return userIssue;
    const code = user.data?.errcode;
    if (code === 60011 || code === 81013) return failed("not_visible");
    const parsedUser = userReceipt.safeParse(user.raw);
    if (
      code !== 0 ||
      !parsedUser.success ||
      parsedUser.data.userid.toLowerCase() !== recipient.toLowerCase()
    )
      return failed("invalid_user");
  }

  async function recipientSession(
    wecomUserId: string,
    corp: string,
    appSecret: string,
    application: number,
    signal?: AbortSignal,
  ): Promise<Session | Failed> {
    for (let attempt = 0; ; attempt++) {
      const token = await getToken(corp, appSecret, signal);
      if ("status" in token) return token;
      const problem = await checkRecipient(
        token,
        application,
        wecomUserId,
        signal,
      );
      if (problem?.reasonCode === "app_auth_failed") {
        invalidate(token);
        if (problem.retryable && attempt === 0) continue;
      }
      return problem ?? token;
    }
  }

  async function checkRecipientVisible(
    wecomUserId: string,
    signal?: AbortSignal,
  ): Promise<WecomRecipientVisibility> {
    if (!wecomUserIdSchema.safeParse(wecomUserId).success)
      return { visible: false, reasonCode: "invalid_user", retryable: false };
    try {
      assertSafeNotificationData(wecomUserId, env);
    } catch {
      return { visible: false, reasonCode: "invalid_user", retryable: false };
    }
    if (!corpId || !agentId.success || !secret)
      return {
        visible: false,
        reasonCode: "app_config_missing",
        retryable: false,
      };
    const result = await recipientSession(
      wecomUserId,
      corpId,
      secret,
      agentId.data,
      signal,
    );
    return "status" in result
      ? {
          visible: false,
          reasonCode: result.reasonCode,
          retryable: result.retryable,
        }
      : { visible: true };
  }

  async function send(
    wecomUserId: string,
    message: NotificationMessage,
    signal?: AbortSignal,
    options?: {
      readonly beforeDispatch?: () =>
        string | undefined | Promise<string | undefined>;
    },
  ): Promise<WecomDeliveryResult> {
    if (!wecomUserIdSchema.safeParse(wecomUserId).success)
      return failed("invalid_user");
    const parsed = notificationMessageSchema.safeParse(message);
    if (!parsed.success) return failed("invalid_message");
    try {
      assertSafeNotificationData({ wecomUserId, message: parsed.data }, env);
    } catch {
      return failed("invalid_message");
    }
    if (
      parsed.data.type === "textcard" &&
      !isVerifiedWorkbenchLink(
        parsed.data.url,
        config?.verifiedWorkbenchUrl,
        config?.allowInsecureWorkbenchHttp === true,
      )
    )
      return failed("invalid_workbench_url");
    if (!corpId || !agentId.success || !secret)
      return failed("app_config_missing");

    const token = await recipientSession(
      wecomUserId,
      corpId,
      secret,
      agentId.data,
      signal,
    );
    if ("status" in token) return token;
    if (signal?.aborted) return failed("aborted", true);

    const reason = await options?.beforeDispatch?.();
    if (reason) return failed(reason);
    if (signal?.aborted) return failed("aborted", true);

    const reply = await request(
      "message/send",
      { access_token: token.value },
      signal,
      bodyOf(wecomUserId, agentId.data, parsed.data),
    );
    const { status, data } = reply;
    if (authStatuses.has(status ?? 0) || authCodes.has(data?.errcode ?? 0)) {
      invalidate(token);
      return failed("app_auth_failed", status !== 403);
    }
    if (status === 429) return failed("rate_limited", true);
    if (status === 408)
      return { status: "unknown", reasonCode: "timeout", retryable: false };
    if (status !== undefined && status >= 400 && status < 500)
      return failed("message_rejected");
    if (status !== 200 || !data)
      return {
        status: "unknown",
        reasonCode: reply.reason ?? "invalid_send_receipt",
        retryable: false,
      };
    if (
      data.invaliduser ||
      data.unlicenseduser ||
      data.invalidparty ||
      data.invalidtag
    )
      return failed("invalid_recipient");
    if (data.errcode === 81013) return failed("not_visible");
    if (data.errcode !== 0)
      return failed(
        data.errcode === -1
          ? "upstream_unavailable"
          : transientCodes.has(data.errcode)
            ? "rate_limited"
            : "message_rejected",
        transientCodes.has(data.errcode),
      );
    if (!sendMessageId.safeParse(reply.raw).success)
      return {
        status: "unknown",
        reasonCode: "missing_msgid",
        retryable: false,
      };
    return { status: "accepted", retryable: false };
  }

  return {
    send,
    checkRecipientVisible,
    configured: () => Boolean(corpId && agentId.success && secret),
  };
}
