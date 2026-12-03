import { untilAbort } from "../../core/abort.ts";

type WecomPath =
  | "/cgi-bin/gettoken"
  | "/cgi-bin/agent/get"
  | "/cgi-bin/user/get"
  | "/cgi-bin/message/send";

export async function requestWecomApplication(
  path: WecomPath,
  query: Readonly<Record<string, string>>,
  signal: AbortSignal,
  body?: object,
): Promise<{ http?: number; body?: unknown }> {
  let http: number | undefined;
  try {
    signal.throwIfAborted();
    const url = new URL(path, "https://qyapi.weixin.qq.com");
    url.search = new URLSearchParams(query).toString();
    const response = await untilAbort(
      fetch(url, {
        method: body ? "POST" : "GET",
        ...(body
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
        redirect: "error",
        signal,
      }),
      signal,
    );
    http = response.status;
    if (http >= 500 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      return { http };
    }
    const data: unknown = await untilAbort(response.json(), signal);
    return { http, body: data };
  } catch {
    // The URL, exception and original response must remain inside the transport.
    return { http };
  }
}
