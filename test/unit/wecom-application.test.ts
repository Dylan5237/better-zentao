import { describe, expect, it, vi } from "vitest";
import {
  createWecomApplicationChannel,
  type WecomApplicationOptions,
  type WecomTransport,
} from "../../src/api/wecom-application.ts";
import type { WecomRecipientCandidate } from "../../src/services/recipient-authorization.ts";

function reply(data: object, status = 200) {
  return { status, body: JSON.stringify(data) };
}

function token(value = "fixture-token") {
  return reply({ errcode: 0, access_token: value, expires_in: 7200 });
}

const agent = { errcode: 0, agentid: 1000001, close: 0 };
const party = { ...agent, allow_partys: { partyid: [2] } };
const department = reply({
  errcode: 0,
  department: [
    { id: 2, name: "研发", parentid: 0, department_leader: ["fixture-leader"] },
    { id: 3, name: "测试", parentid: 2, order: 10 },
  ],
});
const member = { userid: "wx-test", name: "测试人员", department: [2] };
const privateFields = {
  mobile: "fixture-mobile",
  email: "fixture@example.invalid",
  telephone: "fixture-telephone",
  avatar: "https://example.invalid/avatar",
  extattr: { attrs: [{ value: "fixture-private-note" }] },
  direct_leader: ["fixture-leader"],
  alias: "fixture-alias",
  qr_code: "https://example.invalid/qr",
  external_profile: { external_corp_name: "fixture-external-profile" },
};

function setup(
  responses: readonly Awaited<ReturnType<WecomTransport>>[] = [],
  options: Partial<WecomApplicationOptions> = {},
) {
  const transport = vi.fn<WecomTransport>(async () => {
    throw new Error("unexpected offline request");
  });
  for (const response of responses) transport.mockResolvedValueOnce(response);
  const channel = createWecomApplicationChannel({
    config: { corpId: "fixture-corp", agentId: agent.agentid },
    env: { BZT_WECOM_APP_SECRET: "fixture-secret" },
    clock: () => 0,
    transport,
    ...options,
  });
  const requests = () =>
    transport.mock.calls.map(([{ method, url }]) => {
      const { pathname, searchParams } = new URL(url);
      return [method, pathname, Object.fromEntries(searchParams)];
    });
  return { channel, transport, requests };
}

describe("企微应用可见目录（WP-M0-2A / Q14）", () => {
  it("只读取应用可见部门和子部门成员，且只返回白名单字段", async () => {
    const { channel, requests } = setup([
      token(),
      reply(party),
      department,
      reply({
        errcode: 0,
        userlist: [
          {
            ...member,
            department: [2, 3],
            main_department: 3,
            status: 1,
            enable: 1,
            ...privateFields,
          },
        ],
      }),
    ]);
    const result = await channel.readVisibleDirectory();
    expect(result).toStrictEqual({
      ok: true,
      departments: [
        { id: 2, name: "研发", parentId: null },
        { id: 3, name: "测试", parentId: 2 },
      ],
      candidates: [
        {
          userId: "wx-test",
          realname: "测试人员",
          departmentIds: [2, 3],
          mainDepartmentId: 3,
          departmentName: "测试",
          status: 1,
          enabled: true,
        },
      ],
      completeness: "complete",
      gaps: [],
    });
    if (result.ok) {
      const candidates: readonly WecomRecipientCandidate[] = result.candidates;
      expect(candidates).toHaveLength(1);
    }
    expect(requests()).toEqual([
      [
        "GET",
        "/cgi-bin/gettoken",
        { corpid: "fixture-corp", corpsecret: "fixture-secret" },
      ],
      [
        "GET",
        "/cgi-bin/agent/get",
        { agentid: "1000001", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/department/list",
        { id: "2", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/user/list",
        { department_id: "2", fetch_child: "1", access_token: "fixture-token" },
      ],
    ]);
  });

  it("合并重叠部门和大小写不同的成员，只单查未枚举的显式授权成员", async () => {
    const { channel, requests } = setup([
      token(),
      reply({
        ...agent,
        allow_partys: { partyid: [2, 3, 2] },
        allow_userinfos: {
          user: [
            { userid: "WX-TEST" },
            { userid: "external-test" },
            { userid: "EXTERNAL-TEST" },
          ],
        },
      }),
      department,
      reply({
        errcode: 0,
        userlist: [{ ...member, department: [2, 2], status: 1 }],
      }),
      reply({ errcode: 0, department: [{ id: 3, name: "测试", parentid: 2 }] }),
      reply({
        errcode: 0,
        userlist: [
          { ...member, userid: "Wx-Test", department: [3, 2], status: 4 },
        ],
      }),
      reply({
        errcode: 0,
        ...member,
        userid: "External-Test",
        department: [3],
        ...privateFields,
      }),
    ]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: true,
      departments: [
        { id: 2, name: "研发", parentId: null },
        { id: 3, name: "测试", parentId: 2 },
      ],
      candidates: [
        {
          userId: "wx-test",
          realname: "测试人员",
          departmentIds: [2, 3],
          mainDepartmentId: null,
          departmentName: "研发",
          status: 4,
          enabled: false,
        },
        {
          userId: "External-Test",
          realname: "测试人员",
          departmentIds: [3],
          mainDepartmentId: null,
          departmentName: "测试",
          enabled: true,
        },
      ],
      completeness: "complete",
      gaps: [],
    });
    expect(requests().slice(2)).toEqual([
      [
        "GET",
        "/cgi-bin/department/list",
        { id: "2", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/user/list",
        { department_id: "2", fetch_child: "1", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/department/list",
        { id: "3", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/user/list",
        { department_id: "3", fetch_child: "1", access_token: "fixture-token" },
      ],
      [
        "GET",
        "/cgi-bin/user/get",
        { userid: "external-test", access_token: "fixture-token" },
      ],
    ]);
  });

  it.each([60011, 48002])(
    "成员详情列表返回 %i 时降级并标记缺口",
    async (errcode) => {
      const { channel, requests } = setup([
        token(),
        reply(party),
        department,
        reply({ errcode }),
        reply({
          errcode: 0,
          userlist: [
            { ...member, ...privateFields },
            { userid: "wx-no-dept", name: "无已知部门" },
          ],
        }),
      ]);
      const result = await channel.readVisibleDirectory();
      expect(result).toMatchObject({
        ok: true,
        completeness: "partial",
        gaps: [{ source: "user_list", reasonCode: "simplelist_fallback" }],
      });
      expect(result.ok && result.candidates).toStrictEqual([
        {
          userId: "wx-test",
          realname: "测试人员",
          departmentIds: [2],
          mainDepartmentId: null,
          departmentName: "研发",
          enabled: true,
        },
        {
          userId: "wx-no-dept",
          realname: "无已知部门",
          departmentIds: [],
          mainDepartmentId: null,
          enabled: true,
        },
      ]);
      expect(requests().at(-1)).toEqual([
        "GET",
        "/cgi-bin/user/simplelist",
        { department_id: "2", fetch_child: "1", access_token: "fixture-token" },
      ]);
    },
  );

  it("标签范围未枚举时显式报告不完整，不越出已知授权范围", async () => {
    const { channel, transport } = setup([
      token(),
      reply({ ...agent, allow_tags: { tagid: [7] } }),
    ]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: true,
      departments: [],
      candidates: [],
      completeness: "partial",
      gaps: [{ source: "tags", reasonCode: "tag_scope_not_expanded" }],
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([40001, 40014, 42001])(
    "成员读取遇 %i 时刷新 token 并仅重试失败请求",
    async (errcode) => {
      const { channel, requests } = setup([
        token(),
        reply(party),
        department,
        reply({ errcode }),
        token("refreshed-token"),
        reply({ errcode: 0, userlist: [member] }),
      ]);
      expect(await channel.readVisibleDirectory()).toMatchObject({
        ok: true,
        completeness: "complete",
      });
      expect(requests().map(([, path]) => path)).toEqual([
        "/cgi-bin/gettoken",
        "/cgi-bin/agent/get",
        "/cgi-bin/department/list",
        "/cgi-bin/user/list",
        "/cgi-bin/gettoken",
        "/cgi-bin/user/list",
      ]);
      expect(requests().at(-1)?.[2]).toMatchObject({
        access_token: "refreshed-token",
      });
    },
  );

  it("gettoken 遇鉴权错误也只重试一次，重复拒绝不透传诊断", async () => {
    const rejection = reply({
      errcode: 40001,
      errmsg: "fixture-secret plus URL or member details",
    });
    const { channel, transport } = setup([rejection, rejection]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "app_auth_failed",
      retryable: true,
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("刷新后的鉴权再失败不继续重试，也不返回已读目录", async () => {
    const { channel, transport } = setup([
      token(),
      reply(party),
      department,
      reply({ errcode: 42001 }),
      token("refreshed-token"),
      reply({ errcode: 40014 }),
    ]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "app_auth_failed",
      retryable: true,
    });
    expect(transport).toHaveBeenCalledTimes(6);
  });

  it.each([{ status: 4 }, { status: 1, enable: 0 }])(
    "按 %j 投影停用成员",
    async (fields) => {
      const { channel } = setup([
        token(),
        reply(party),
        department,
        reply({ errcode: 0, userlist: [{ ...member, ...fields }] }),
      ]);
      expect(await channel.readVisibleDirectory()).toMatchObject({
        ok: true,
        candidates: [
          { userId: member.userid, status: fields.status, enabled: false },
        ],
      });
    },
  );

  it("配置缺失时不发起请求", async () => {
    const { channel, transport } = setup([], { env: {} });
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "app_config_missing",
      retryable: false,
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    { ...party, agentid: agent.agentid + 1 },
    { ...party, close: 1 },
    { ...agent, allow_partys: { partyid: 2 } },
  ])("关闭、错配或范围畸形的应用不读取通讯录", async (invalidAgent) => {
    const { channel, transport } = setup([token(), reply(invalidAgent)]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "invalid_agent",
      retryable: false,
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("单查返回错配成员 ID 时关闭整个同步", async () => {
    const { channel } = setup([
      token(),
      reply({
        ...agent,
        allow_userinfos: { user: [{ userid: "another-test" }] },
      }),
      reply({ errcode: 0, ...member, ...privateFields }),
    ]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "invalid_user",
      retryable: false,
    });
  });

  it.each([
    reply({ errmsg: "fixture-private-text" }, 429),
    reply({ errcode: 45009 }),
  ])("限流不返回部分目录", async (limited) => {
    const { channel } = setup([token(), reply(party), department, limited]);
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "rate_limited",
      retryable: true,
    });
  });

  it("传输异常不返回部分目录或异常详情", async () => {
    const { channel, transport } = setup([token(), reply(party), department]);
    transport.mockRejectedValueOnce(
      new Error(
        "https://example.invalid/?access_token=fixture-token fixture-private-text",
      ),
    );
    expect(await channel.readVisibleDirectory()).toStrictEqual({
      ok: false,
      reasonCode: "transport_error",
      retryable: true,
    });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("取消进行中的列表读取，不返回已有部门且不继续请求", async () => {
    const { channel, transport } = setup([token(), reply(party), department]);
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    transport.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const sync = channel.readVisibleDirectory(abort.signal);
    await Promise.race([started.promise, sync]);
    abort.abort(new Error("fixture-private-abort-reason"));
    expect(await sync).toStrictEqual({
      ok: false,
      reasonCode: "aborted",
      retryable: true,
    });
    expect(transport).toHaveBeenCalledTimes(4);
  });
});
