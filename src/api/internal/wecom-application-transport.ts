import type { WecomTransport } from "../wecom-application.ts";

export const fetchWecomApplication: WecomTransport = async ({
  url,
  method,
  body,
  signal,
}) => {
  const response = await fetch(url, {
    method,
    body,
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    return { status: response.redirected ? 302 : response.status, body: "" };
  }
  return { status: response.status, body: await response.text() };
};
