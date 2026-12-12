import { z } from "zod";
import { agentLoginSchema, agentPaths } from "../../contracts/central-agent.ts";
import {
  toolErrorMessages,
  toolErrorSchema,
  type ToolError,
} from "../../contracts/error.ts";
import { normalizeCredentialInstance } from "../../services/credentials.ts";

type AgentFailure = { readonly ok: false; readonly error: ToolError };
export type AgentCallResult =
  { readonly ok: true; readonly value: unknown } | AgentFailure;

function failure(code: ToolError["code"]): AgentFailure {
  return {
    ok: false,
    error: {
      ok: false,
      code,
      message: toolErrorMessages[code],
      retryable: code === "ZENTAO_UNAVAILABLE",
    },
  };
}

const loginResponse = z.strictObject({
  instanceId: z.string(),
  account: z.string(),
  csrfToken: z.string().regex(/^[0-9a-f]{64}$/u),
});

interface Session {
  readonly cookie: string;
  readonly csrf: string;
}

export function createCentralAgentClient(
  env: Readonly<Record<string, string | undefined>>,
) {
  const origin = env.BZT_CENTRAL_ORIGIN?.trim() ?? "";
  const url = URL.parse(origin);
  let baseUrl: string;
  try {
    baseUrl = normalizeCredentialInstance(env.ZENTAO_BASE_URL ?? "");
  } catch {
    return failure("CONFIG_MISSING");
  }
  const credentials = agentLoginSchema.safeParse({
    instanceId: env.BZT_CENTRAL_INSTANCE?.trim(),
    baseUrl,
    account: env.ZENTAO_ACCOUNT,
    password: env.ZENTAO_PASSWORD,
  });
  if (
    !url ||
    origin !== url.origin ||
    !credentials.success ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    return failure("CONFIG_MISSING");
  const loginInput = credentials.data;

  let active: Session | undefined;
  let pending: Promise<{ ok: true; value: Session } | AgentFailure> | undefined;

  async function request(path: string, input: unknown, session?: Session) {
    try {
      const response = await fetch(origin + path, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          ...(session
            ? { Cookie: session.cookie, "X-Bzt-Csrf": session.csrf }
            : {}),
        },
        body: JSON.stringify(input),
      });
      if (response.status === 404) return failure("CAPABILITY_DISABLED");
      const value: unknown = await response.json();
      if (response.ok)
        return { ok: true as const, value, headers: response.headers };
      const error = toolErrorSchema.safeParse(value);
      if (error.success) return failure(error.data.code);
      if (response.status === 401) return failure("AUTH_FAILED");
      if (response.status === 403) return failure("PERMISSION_DENIED");
      if (response.status === 400) return failure("INVALID_INPUT");
      return failure("ZENTAO_UNAVAILABLE");
    } catch {
      return failure("ZENTAO_UNAVAILABLE");
    }
  }

  async function login() {
    const result = await request(agentPaths.login, loginInput);
    if (!result.ok) return result;
    const identity = loginResponse.safeParse(result.value);
    const cookie = result.headers.getSetCookie()[0]?.split(";")[0];
    if (
      !identity.success ||
      identity.data.instanceId !== loginInput.instanceId ||
      identity.data.account !== loginInput.account ||
      !cookie ||
      !/^(?:__Host-bzt_agent_session|bzt_agent_session_\d{1,5})=[0-9a-f]{64}$/u.test(
        cookie,
      )
    )
      return failure("ZENTAO_SCHEMA_MISMATCH");
    active = { cookie, csrf: identity.data.csrfToken };
    return { ok: true as const, value: active };
  }

  async function connect() {
    if (active) return { ok: true as const, value: active };
    return (pending ??= login().finally(() => {
      pending = undefined;
    }));
  }

  return {
    ok: true as const,
    async verify() {
      return (await connect()).ok;
    },
    async call(tool: string, input: unknown): Promise<AgentCallResult> {
      const session = await connect();
      if (!session.ok) return session;
      const result = await request(
        agentPaths.call,
        { tool, input },
        session.value,
      );
      // A later explicit call can log in again. Never replay this call after failure.
      if (
        !result.ok &&
        result.error.code === "AUTH_FAILED" &&
        active === session.value
      )
        active = undefined;
      return result;
    },
    async close() {
      await pending;
      const session = active;
      active = undefined;
      if (session) await request(agentPaths.logout, {}, session);
    },
  };
}
