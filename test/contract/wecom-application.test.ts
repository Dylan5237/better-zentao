import { describe, expect, it, vi } from "vitest";
import { buildVerifiedWorkbenchLink } from "../../src/core/notification-contract.ts";
import {
  createWecomApplicationChannel,
  type WecomTransport,
} from "../../src/api/wecom-application.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

function setup(responses: Array<[number, object | string]> = [], extra = {}) {
  const transport = vi.fn<WecomTransport>(async ({ url }) => {
    const path = new URL(url).pathname;
    if (path === "/cgi-bin/gettoken")
      return {
        status: 200,
        body: JSON.stringify({
          errcode: 0,
          access_token: "fixture-access-value",
          expires_in: 7200,
        }),
      };
    if (path === "/cgi-bin/agent/get")
      return {
        status: 200,
        body: JSON.stringify({ errcode: 0, agentid: 1000001, close: 0 }),
      };
    const [status, body] =
      responses.shift() ??
      (path === "/cgi-bin/user/get"
        ? [200, { errcode: 0, userid: "wx-alice", status: 1 }]
        : [200, { errcode: 0, msgid: "fixture-receipt" }]);
    return {
      status,
      body: typeof body === "string" ? body : JSON.stringify(body),
    };
  });
  const channel = createWecomApplicationChannel({
    env: { BZT_WECOM_APP_SECRET: "fixture-secret-value" },
    config: { corpId: "corp-test", agentId: 1000001 },
    clock: () => 0,
    transport,
    ...extra,
  });
  return { transport, channel };
}

const message = { type: "text", content: "任务 #37 将到期" } as const;
const active = { errcode: 0, userid: "wx-alice", status: 1 };

describe("企微应用离线发送契约", () => {
  it("主管可见性预检不派发消息", async () => {
    const { channel, transport } = setup();
    expect(await channel.checkRecipientVisible("wx-alice")).toEqual({
      visible: true,
    });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(
      transport.mock.calls.some(([{ url }]) => url.includes("message/send")),
    ).toBe(false);
    const denied = setup([[200, { errcode: 60011 }]]);
    expect(await denied.channel.checkRecipientVisible("wx-alice")).toEqual({
      visible: false,
      reasonCode: "not_visible",
      retryable: false,
    });
  });

  it("企微回传不同大小写的成员 ID 时，预检通过且发送保留配置值", async () => {
    const { channel, transport } = setup();
    const recipient = "Wx-Alice";
    await expect
      .soft(channel.checkRecipientVisible(recipient))
      .resolves.toEqual({
        visible: true,
      });
    await expect.soft(channel.send(recipient, message)).resolves.toEqual({
      status: "accepted",
      retryable: false,
    });
    const sends = transport.mock.calls.filter(
      ([{ url }]) => new URL(url).pathname === "/cgi-bin/message/send",
    );
    expect(sends).toHaveLength(1);
    expect(JSON.parse(sends[0]?.[0].body ?? "{}")).toMatchObject({
      touser: recipient,
    });
  });

  it("企微回传不同成员 ID 时，预检和发送均拒绝且不派发", async () => {
    const { channel, transport } = setup();
    expect(await channel.checkRecipientVisible("wx-bob")).toEqual({
      visible: false,
      reasonCode: "invalid_user",
      retryable: false,
    });
    expect(await channel.send("wx-bob", message)).toEqual({
      status: "failed",
      reasonCode: "invalid_user",
      retryable: false,
    });
    expect(
      transport.mock.calls.some(
        ([{ url }]) => new URL(url).pathname === "/cgi-bin/message/send",
      ),
    ).toBe(false);
  });

  it("按顺序核对应用和可见性，逐人发送文本和 Markdown，复用 token", async () => {
    const { channel, transport } = setup();
    for (const type of ["text", "markdown"] as const) {
      const result = await channel.send("wx-alice", { ...message, type });
      expect(result).toEqual({ status: "accepted", retryable: false });
      assertNoSensitiveData(result, [
        "fixture-secret-value",
        "fixture-access-value",
        "fixture-receipt",
      ]);
    }
    expect(
      transport.mock.calls.map(([request]) => new URL(request.url).pathname),
    ).toEqual([
      "/cgi-bin/gettoken",
      "/cgi-bin/agent/get",
      "/cgi-bin/user/get",
      "/cgi-bin/message/send",
      "/cgi-bin/agent/get",
      "/cgi-bin/user/get",
      "/cgi-bin/message/send",
    ]);
    expect(JSON.parse(transport.mock.calls[3]?.[0].body ?? "{}")).toEqual({
      touser: "wx-alice",
      agentid: 1000001,
      msgtype: "text",
      text: { content: message.content },
    });
  });

  it("只允许验证过的工作台卡片链接", async () => {
    const { channel, transport } = setup([], {
      config: {
        corpId: "corp-test",
        agentId: 1000001,
        verifiedWorkbenchUrl: "https://work.internal.example/workbench/",
      },
    });
    const card = {
      type: "textcard",
      title: "待办",
      description: "任务 #37",
      url: "https://work.internal.example/workbench/task/37",
    } as const;
    for (const url of [
      "https://erp.zoesoft.com.cn/workbench/task/37",
      "https://forged.example/workbench/task/37",
      "https://work.internal.example/workbench-other/task/37",
      "https://work.internal.example/workbench/%2f%2fforged.example",
    ]) {
      expect(await channel.send("wx-alice", { ...card, url })).toMatchObject({
        status: "failed",
        reasonCode: "invalid_workbench_url",
        retryable: false,
      });
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await channel.send("wx-alice", card)).toMatchObject({
      status: "accepted",
    });
    const deepLink = buildVerifiedWorkbenchLink(
      "https://work.internal.example/workbench/",
      { view: "task-deadline", taskId: 37 },
    );
    expect(deepLink).toBe(
      "https://work.internal.example/workbench/?view=task-deadline&taskId=37",
    );
    expect(
      await channel.send("wx-alice", { ...card, url: deepLink! }),
    ).toMatchObject({ status: "accepted" });
    transport.mockClear();
    expect(
      await channel.send("wx-alice", {
        ...card,
        url: "https://work.internal.example/workbench/?view=task-deadline&next=https://forged.example",
      }),
    ).toMatchObject({
      status: "failed",
      reasonCode: "invalid_workbench_url",
      retryable: false,
    });
    expect(transport).not.toHaveBeenCalled();
    expect(await setup().channel.send("wx-alice", card)).toMatchObject({
      reasonCode: "invalid_workbench_url",
    });
  });

  it("并发预检共享令牌请求，每条消息仍独立核对成员", async () => {
    const { channel, transport } = setup();
    const results = await Promise.all([
      channel.send("wx-alice", message),
      channel.send("wx-alice", { ...message, type: "markdown" }),
    ]);
    expect(results.map(({ status }) => status)).toEqual([
      "accepted",
      "accepted",
    ]);
    const paths = transport.mock.calls.map(
      ([{ url }]) => new URL(url).pathname,
    );
    expect(paths.filter((path) => path.endsWith("/gettoken"))).toHaveLength(1);
    expect(paths.filter((path) => path.endsWith("/user/get"))).toHaveLength(2);
  });

  it.each(["@all", "ALL", "x|y", "x y"])(
    "发送前拒绝非法接收人 %s",
    async (account) => {
      const { channel, transport } = setup();
      expect(await channel.send(account, message)).toMatchObject({
        status: "failed",
        reasonCode: "invalid_user",
        retryable: false,
      });
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it.each([
    [60011, "not_visible"],
    [60111, "invalid_user"],
    [40003, "invalid_user"],
  ])("用户校验错误 %s", async (errcode, reasonCode) => {
    const { channel, transport } = setup([[200, { errcode }]]);
    expect(await channel.send("wx-alice", message)).toMatchObject({
      status: "failed",
      reasonCode,
      retryable: false,
    });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each([40014, 42001])(
    "预检令牌错误 %s 刷新并复核，发送端拒绝只安排后续重试",
    async (errcode) => {
      const { channel, transport } = setup([
        [200, { errcode }],
        [200, active],
        [200, { errcode }],
      ]);
      expect(await channel.send("wx-alice", message)).toMatchObject({
        status: "failed",
        retryable: true,
      });
      expect(await channel.send("wx-alice", message)).toMatchObject({
        status: "accepted",
      });
      expect(
        transport.mock.calls.filter(([{ url }]) => url.includes("/gettoken")),
      ).toHaveLength(3);
      expect(
        transport.mock.calls.filter(([{ url }]) =>
          url.includes("/message/send"),
        ),
      ).toHaveLength(2);
    },
  );

  it.each([
    { invaliduser: "wx-alice" },
    { unlicenseduser: "wx-alice" },
    { invalidparty: "1" },
    { invalidtag: "1" },
    { errcode: 81013 },
    { errcode: 60020 },
  ])("接收端拒绝 %j 不重试", async (failure) => {
    const { channel } = setup([
      [200, active],
      [200, { errcode: 0, msgid: "receipt", ...failure }],
    ]);
    expect(await channel.send("wx-alice", message)).toMatchObject({
      status: "failed",
      retryable: false,
    });
  });

  it.each([
    [500, {}],
    [302, {}],
    [200, "invalid json"],
    [200, { errcode: 0 }],
  ] as const)("回执未确认 HTTP %i", async (status, body) => {
    const { channel } = setup([
      [200, active],
      [status, body],
    ]);
    expect(await channel.send("wx-alice", message)).toMatchObject({
      status: "unknown",
      retryable: false,
    });
  });

  it("发送超时后仅返回未知", async () => {
    const transport: WecomTransport = async ({ url }) => {
      if (url.includes("/message/send")) return new Promise(() => {});
      if (url.includes("/gettoken"))
        return {
          status: 200,
          body: '{"errcode":0,"access_token":"fixture-access","expires_in":7200}',
        };
      if (url.includes("/agent/get"))
        return {
          status: 200,
          body: '{"errcode":0,"agentid":1000001,"close":0}',
        };
      return { status: 200, body: JSON.stringify(active) };
    };
    const { channel } = setup([], { transport, timeoutMs: 30 });
    expect(await channel.send("wx-alice", message)).toMatchObject({
      status: "unknown",
      retryable: false,
    });
  });

  it("令牌按 7200 秒上限提前 60 秒刷新，环境变量仅补充缺失配置", async () => {
    let now = 0;
    const transport = vi.fn<WecomTransport>(async ({ url }) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/gettoken"))
        return {
          status: 200,
          body: '{"errcode":0,"access_token":"fixture-access","expires_in":100000}',
        };
      if (path.endsWith("/agent/get"))
        return {
          status: 200,
          body: '{"errcode":0,"agentid":1000001,"close":0}',
        };
      if (path.endsWith("/user/get"))
        return { status: 200, body: JSON.stringify(active) };
      return { status: 200, body: '{"errcode":0,"msgid":"offline-receipt"}' };
    });
    const channel = createWecomApplicationChannel({
      transport,
      clock: () => now,
      config: { corpId: "config-corp" },
      env: {
        BZT_WECOM_CORP_ID: "fallback-corp",
        BZT_WECOM_AGENT_ID: "1000001",
        WECOM_APP_SECRET: "legacy-fixture-secret",
      },
    });
    for (now of [0, 7_139_999, 7_140_000])
      expect(await channel.send("wx-alice", message)).toMatchObject({
        status: "accepted",
      });
    const logins = transport.mock.calls.filter(([{ url }]) =>
      url.includes("/gettoken"),
    );
    expect(logins).toHaveLength(2);
    const login = new URL(logins[0]![0].url);
    expect(login.searchParams.get("corpid")).toBe("config-corp");
    expect(login.searchParams.get("corpsecret")).toBe("legacy-fixture-secret");
  });

  it("预检传输故障可重试，关闭应用与停用成员明确终止", async () => {
    const transient = setup([[503, {}]]);
    expect(await transient.channel.send("wx-alice", message)).toMatchObject({
      status: "failed",
      retryable: true,
    });
    expect(transient.transport).toHaveBeenCalledTimes(3);
    expect(
      await setup([[200, { ...active, status: 4 }]]).channel.send(
        "wx-alice",
        message,
      ),
    ).toMatchObject({ reasonCode: "invalid_user", retryable: false });
    const transport = vi
      .fn<WecomTransport>()
      .mockResolvedValueOnce({
        status: 200,
        body: '{"errcode":0,"access_token":"fixture-access","expires_in":60}',
      })
      .mockResolvedValueOnce({
        status: 200,
        body: '{"errcode":0,"agentid":1000001,"close":1}',
      });
    expect(
      await setup([], { transport }).channel.send("wx-alice", message),
    ).toMatchObject({ reasonCode: "invalid_agent", retryable: false });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("内置传输禁止跟随重定向，故障结果不带上游诊断正文", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          errcode: 0,
          access_token: "fixture-access",
          expires_in: 7200,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ errcode: 0, agentid: 1000001, close: 0 }),
      )
      .mockResolvedValueOnce(Response.json(active))
      .mockRejectedValueOnce(new Error("fixture-error-with-credential"));
    vi.stubGlobal("fetch", fetcher);
    try {
      const channel = createWecomApplicationChannel({
        config: { corpId: "fixture-corp", agentId: 1000001 },
        clock: () => 0,
        env: { BZT_WECOM_APP_SECRET: "fixture-app-secret" },
      });
      const result = await channel.send("wx-alice", message);
      expect(result).toMatchObject({ status: "unknown", retryable: false });
      expect(
        fetcher.mock.calls.every(
          ([, init]) => init?.redirect === "error" && init.signal,
        ),
      ).toBe(true);
      assertNoSensitiveData(result, [
        "fixture-app-secret",
        "fixture-error-with-credential",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
