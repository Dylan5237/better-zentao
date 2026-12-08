import { z } from "zod";
import { fetchWecomApplication } from "./internal/wecom-application-transport.ts";
import { untilAbort } from "../core/abort.ts";
import type { Clock } from "../core/clock.ts";
import type { ConfigEnv } from "../core/config.ts";
import {
  wecomDirectoryDepartmentsSchema,
  wecomDirectoryMemberSchema,
  wecomDirectoryMembersSchema,
  type WecomDirectoryDepartment,
  type WecomDirectoryGap,
  type WecomDirectoryMember,
  type WecomDirectorySyncResult,
} from "../core/dto/wecom-directory.ts";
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

export type { WecomDirectorySyncResult } from "../core/dto/wecom-directory.ts";

export interface WecomApplicationWithVisibility extends WecomApplicationChannel {
  configured(): boolean;
  checkRecipientVisible(
    wecomUserId: string,
    signal?: AbortSignal,
  ): Promise<WecomRecipientVisibility>;
  readVisibleDirectory(signal?: AbortSignal): Promise<WecomDirectorySyncResult>;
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
type DirectoryFailure = Extract<WecomDirectorySyncResult, { ok: false }>;
type DirectoryPath =
  | "agent/get"
  | "department/list"
  | "user/list"
  | "user/simplelist"
  | "user/get";

const scopeIds = z.array(z.int().positive());
const directoryAgentReceipt = agentReceipt.extend({
  allow_partys: z.object({ partyid: scopeIds }).optional(),
  allow_userinfos: z
    .object({ user: z.array(z.object({ userid: wecomUserIdSchema })) })
    .optional(),
  allow_tags: z.object({ tagid: scopeIds }).optional(),
});

function directoryFailure(
  reasonCode: string,
  retryable = false,
): DirectoryFailure {
  return { ok: false, reasonCode, retryable };
}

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
    path: "gettoken" | DirectoryPath | "message/send",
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

  async function readVisibleDirectory(
    signal?: AbortSignal,
  ): Promise<WecomDirectorySyncResult> {
    if (!corpId || !agentId.success || !secret)
      return directoryFailure("app_config_missing");

    let authRetryAvailable = true;
    let token = await getToken(corpId, secret, signal);
    if (
      "status" in token &&
      token.reasonCode === "app_auth_failed" &&
      token.retryable
    ) {
      authRetryAvailable = false;
      token = await getToken(corpId, secret, signal);
    }
    if ("status" in token)
      return directoryFailure(token.reasonCode, token.retryable);
    let session = token;

    // 整轮只允许一次刷新，仅重读鉴权被拒绝的端点。
    const read = async (
      path: DirectoryPath,
      query: Readonly<Record<string, string>>,
    ): Promise<Reply | DirectoryFailure> => {
      for (;;) {
        const reply = await request(
          path,
          { ...query, access_token: session.value },
          signal,
        );
        const problem = preflightFailure(reply);
        if (!problem) return reply;
        if (problem.reasonCode === "app_auth_failed") {
          invalidate(session);
          if (problem.retryable && authRetryAvailable) {
            authRetryAvailable = false;
            const fresh = await getToken(corpId, secret, signal);
            if ("status" in fresh)
              return directoryFailure(fresh.reasonCode, fresh.retryable);
            session = fresh;
            continue;
          }
        }
        return directoryFailure(problem.reasonCode, problem.retryable);
      }
    };

    const agent = await read("agent/get", { agentid: String(agentId.data) });
    if ("ok" in agent) return agent;
    const scope = directoryAgentReceipt.safeParse(agent.raw);
    if (
      agent.data?.errcode !== 0 ||
      !scope.success ||
      scope.data.agentid !== agentId.data
    )
      return directoryFailure("invalid_agent");

    const departments = new Map<number, WecomDirectoryDepartment>();
    const members = new Map<string, WecomDirectoryMember>();
    const gaps: WecomDirectoryGap[] = [];
    if (scope.data.allow_tags?.tagid.length)
      gaps.push({ source: "tags", reasonCode: "tag_scope_not_expanded" });
    let usedSimplelist = false;

    for (const partyId of new Set(scope.data.allow_partys?.partyid)) {
      const id = String(partyId);
      const tree = await read("department/list", { id });
      if ("ok" in tree) return tree;
      const parsedDepartments = wecomDirectoryDepartmentsSchema.safeParse(
        tree.raw,
      );
      if (!parsedDepartments.success)
        return directoryFailure("invalid_directory_receipt");
      for (const department of parsedDepartments.data.department)
        departments.set(department.id, department);

      const query = { department_id: id, fetch_child: "1" };
      let list = await read("user/list", query);
      if ("ok" in list) return list;
      if (list.data?.errcode === 60011 || list.data?.errcode === 48002) {
        list = await read("user/simplelist", query);
        if ("ok" in list) return list;
        usedSimplelist = true;
      }
      const parsedMembers = wecomDirectoryMembersSchema.safeParse(list.raw);
      if (!parsedMembers.success)
        return directoryFailure("invalid_directory_receipt");
      for (const member of parsedMembers.data.userlist) {
        if (!wecomUserIdSchema.safeParse(member.userId).success)
          return directoryFailure("invalid_user");
        const key = member.userId.toLowerCase();
        const previous = members.get(key);
        if (!previous) {
          members.set(key, member);
          continue;
        }
        // 同一成员的记录冲突时，不能用启用或未知状态覆盖停用证据。
        const status =
          previous.status !== undefined && previous.status !== 1
            ? previous.status
            : (member.status ?? previous.status);
        members.set(key, {
          ...previous,
          departmentIds: [
            ...new Set([...previous.departmentIds, ...member.departmentIds]),
          ],
          mainDepartmentId:
            previous.mainDepartmentId ?? member.mainDepartmentId,
          ...(status === undefined ? {} : { status }),
          enabled: previous.enabled && member.enabled,
        });
      }
    }
    if (usedSimplelist)
      gaps.push({ source: "user_list", reasonCode: "simplelist_fallback" });

    for (const { userid } of scope.data.allow_userinfos?.user ?? []) {
      const key = userid.toLowerCase();
      if (members.has(key)) continue;
      const user = await read("user/get", { userid });
      if ("ok" in user) return user;
      const member = wecomDirectoryMemberSchema.safeParse(user.raw);
      if (
        user.data?.errcode !== 0 ||
        !member.success ||
        member.data.userId.toLowerCase() !== key
      )
        return directoryFailure("invalid_user");
      members.set(key, member.data);
    }

    if (signal?.aborted) return directoryFailure("aborted", true);
    return {
      ok: true,
      departments: [...departments.values()],
      candidates: [...members.values()].map((member) => {
        const id = member.mainDepartmentId ?? member.departmentIds[0];
        const department = id === undefined ? undefined : departments.get(id);
        return department
          ? { ...member, departmentName: department.name }
          : member;
      }),
      completeness: gaps.length ? "partial" : "complete",
      gaps,
    };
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
    readVisibleDirectory,
    configured: () => Boolean(corpId && agentId.success && secret),
  };
}
