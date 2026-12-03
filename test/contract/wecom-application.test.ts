import { afterEach, expect, it, vi } from "vitest";
import { createWecomApplicationSender } from "../../src/api/wecom-application.ts";

const credentials = {
  corpId: "fixture-corp",
  agentId: 123456,
  recipient: "fixture-user",
  secret: "fixture-secret",
};
const portal = "https://workbench.invalid/";
const signal = new AbortController().signal;
const matched = { errcode: 0, userid: credentials.recipient, status: 1 };
const active = { errcode: 0, agentid: credentials.agentId, close: 0 };
function setup(
  options: {
    member?: unknown;
    app?: unknown;
    send?: unknown;
    http?: number;
    lost?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const clock = vi.fn(() => 0);
  const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    calls.push(url.pathname);
    expect(url.origin).toBe("https://qyapi.weixin.qq.com");
    expect(init?.redirect).toBe("error");
    if (url.pathname === "/cgi-bin/gettoken") {
      expect(url.searchParams.get("corpsecret")).toBe(credentials.secret);
      return Response.json({
        errcode: 0,
        access_token: "synthetic-token",
        expires_in: 7200,
      });
    }
    expect(url.searchParams.get("access_token")).toBe("synthetic-token");
    if (url.pathname === "/cgi-bin/agent/get") {
      expect(url.searchParams.get("agentid")).toBe(String(credentials.agentId));
      return Response.json(options.app ?? active);
    }
    if (url.pathname === "/cgi-bin/user/get") {
      expect(url.searchParams.get("userid")).toBe(credentials.recipient);
      return Response.json(options.member ?? matched);
    }
    if (options.lost) throw new Error("synthetic-token");
    bodies.push(JSON.parse(String(init?.body)) as unknown);
    return Response.json(options.send ?? { errcode: 0, msgid: "fixture-id" }, {
      status: options.http ?? 200,
    });
  });
  vi.stubGlobal("fetch", fetcher);
  return {
    sender: createWecomApplicationSender(credentials, portal, clock),
    calls,
    bodies,
    clock,
  };
}
afterEach(() => vi.unstubAllGlobals());

it("requires the exact enabled app and an eligible member before creating a send", async () => {
  for (const input of [
    { app: { ...active, agentid: 999 } },
    { app: { ...active, close: 1 } },
    { member: { ...matched, userid: "another-user" } },
    { member: { ...matched, status: 2 } },
    { member: { errcode: 60021 } },
  ]) {
    const { sender, calls } = setup(input);
    expect(await sender(signal)).toBeUndefined();
    expect(calls).not.toContain("/cgi-bin/message/send");
  }
});

it("keeps the sole destination and static card, while caching token only in memory", async () => {
  const { sender, calls, bodies } = setup();
  const send = await sender(signal);
  expect(await send?.(signal)).toBe("accepted");
  expect(bodies).toEqual([
    {
      touser: credentials.recipient,
      agentid: credentials.agentId,
      msgtype: "textcard",
      textcard: {
        title: "有新任务待处理",
        description: "请打开工作台查看。",
        url: portal,
        btntxt: "打开工作台",
      },
    },
  ]);
  await sender(signal);
  expect(calls.filter((path) => path === "/cgi-bin/gettoken")).toHaveLength(1);
});

it.each([
  [{ send: { errcode: 81013 } }, "failed"],
  [
    { send: { errcode: 0, invaliduser: "fixture-user", msgid: "id" } },
    "failed",
  ],
  [
    { send: { errcode: 0, unlicenseduser: "fixture-user", msgid: "id" } },
    "failed",
  ],
  [{ send: { errcode: 0 } }, "unknown"],
  [{ send: { errcode: 0, invaliduser: [], msgid: "id" } }, "unknown"],
  [{ http: 503 }, "unknown"],
  [{ lost: true }, "unknown"],
] as const)(
  "keeps provider rejection and unknown ACK distinct ($1)",
  async (options, expected) => {
    const { sender, calls } = setup(options);
    const send = await sender(signal);
    expect(await send?.(signal)).toBe(expected);
    expect(
      calls.filter((path) => path === "/cgi-bin/message/send"),
    ).toHaveLength(1);
  },
);

it("makes zero network calls for an already cancelled round", async () => {
  const { sender, calls } = setup();
  expect(await sender(AbortSignal.abort())).toBeUndefined();
  expect(calls).toEqual([]);
});
