import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createColleagueClient,
  trustedView,
} from "../../src/adapters/colleague/client.ts";

const origin = "https://portal.example.test";
const base = "https://native.example.test/zentao/";
const target = {
  origin,
  instanceId: "office",
  baseHash: createHash("sha256").update(base).digest("hex"),
};
const account = "sample";
const password = "example-only";
const cookie = "__Host-bzt_session=" + "d".repeat(64);
const csrfToken = "a".repeat(64);
const roles = ["FB", "RD"].map((id) => ({ id, actions: ["get_my_work"] }));
const identity = {
  instanceId: target.instanceId,
  account,
  csrfToken,
  readOnly: true,
  dataMonth: "2026-12",
  roles,
  displayName: "private_display",
  notificationAdmin: true,
};
const startup = {
  mode: "server",
  readOnly: true,
  instances: [{ id: target.instanceId, name: "office" }],
};
const task = {
  id: 41,
  name: "<pending>",
  url: base + "task-view-41.html",
  status: "wait",
  timeState: "due_today",
  isParent: false,
  untrusted: true,
  deadline: "2026-12-12",
  assignedTo: { account, realname: "private_name", untrusted: true },
  story: { id: 717, title: "private_related", untrusted: true },
  execution: { id: 97, name: "private_execution", untrusted: true },
};
const story = {
  id: 55,
  title: "test request",
  url: base + "index.php?m=story&f=view&storyID=55",
  untrusted: true,
  status: "active",
  category: "feature",
  riskCodes: [],
  product: { id: 7, name: "private_product", untrusted: true },
  progress: { level: "recorded", value: "验证中" },
};
function report(group = "action") {
  return {
    ok: true,
    scope: {
      asOf: "2026-12-12T09:00:00+08:00",
      filters: {
        groups: [group],
        month: identity.dataMonth,
        account,
        markSeen: false,
      },
    },
    completeness: "complete",
    gaps: [],
    inferences: [],
    data: {
      action: {
        overdue: [],
        dueToday: group === "action" ? [task] : [],
        dueSoon: [],
        unscheduled: [],
        toReview: group === "action" ? [story] : [],
        toReceive: [],
      },
      new: [],
      waiting_ready: [],
      maintained: [],
      raised: group === "raised" ? [story] : [],
      can_start: { tests: [], upcomingTests: [], acceptDeliver: [] },
      parentRisks: [],
    },
  };
}
function fixture(values: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let checks = 0;
  const fetcher = vi.fn(async (address: string, options: RequestInit) => {
    const path = new URL(address).pathname;
    const headers = new Headers(options.headers);
    const name = path.slice(5);
    expect(address).toBe(origin + path);
    expect(options.redirect).toBe("error");
    expect(options.method).toBe(
      ["session", "startup"].includes(name) ? "GET" : "POST",
    );
    if (options.method === "POST") expect(headers.get("Origin")).toBe(origin);
    if (!["login", "startup"].includes(name)) {
      expect(headers.get("Cookie")).toBe(cookie);
      if (options.method === "POST")
        expect(headers.get("X-Bzt-Csrf")).toBe(csrfToken);
    }
    calls.push(name);
    if (name === "session") checks++;
    const fallback = {
      startup,
      login: identity,
      session: identity,
      call: report(),
      logout: { ok: true },
    }[name];
    const answer = values[name + checks] ?? values[name] ?? fallback;
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    const headersOut: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (name === "login")
      headersOut["Set-Cookie"] =
        cookie + "; Path=/; HttpOnly; Secure; SameSite=Strict";
    return new Response(JSON.stringify(await answer), { headers: headersOut });
  });
  vi.stubGlobal("fetch", fetcher);
  return { calls, fetcher, client: createColleagueClient(target) };
}
afterEach(() => vi.unstubAllGlobals());
describe("AC-019-2 · HTTPS 工作台读者", () => {
  it("限定本月本人的同一个职责，先后复核且只返回必要字段", async () => {
    const { client, fetcher, calls } = fixture();
    expect(await client.login({ account, password })).toEqual({
      initial: "action",
      month: "2026-12",
    });
    const result = await client.read("action");
    expect(result.items.map((i) => [i.kind, i.id, i.group])).toEqual([
      ["task", 41, "dueToday"],
      ["story", 55, "toReview"],
    ]);
    expect(result.items[0]?.title).toBe("<pending>");
    expect(result.items[0]?.url).toBe(task.url);
    expect(result.items[1]?.url).toBe(story.url);
    expect(JSON.stringify(result)).not.toMatch(
      /private_|example-only|717|csrfToken|sample/,
    );
    expect(result.partial).toBe(false);
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1].body))).toEqual({
      role: "RD",
      tool: "get_my_work",
      input: { groups: ["action"], markSeen: false },
      readMode: "sync",
      month: "2026-12",
    });
    expect(await client.logout()).toBe(true);
    await expect(client.read("action")).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(calls).toEqual([
      "startup",
      "login",
      "session",
      "call",
      "session",
      "logout",
    ]);
  });
  it("手动核对上月，只发一次当事人的所选月份查询", async () => {
    const call = report();
    call.scope.filters.month = "2026-11";
    const { client, fetcher, calls } = fixture({ call });
    await client.login({ account, password });
    await expect(client.read("action", "2026-13")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect((await client.read("action", "2026-11")).month).toBe("2026-11");
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1].body)).month).toBe(
      "2026-11",
    );
    expect(calls.filter((x) => x === "call")).toHaveLength(1);
  });
  it("仅反馈账号不能获取行动区", async () => {
    const restricted = { ...identity, roles: roles.slice(0, 1) };
    const { client, fetcher } = fixture({
      login: restricted,
      session: restricted,
      call: report("raised"),
    });
    expect((await client.login({ account, password })).initial).toBe("raised");
    await expect(client.read("action")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect((await client.read("raised")).items[0]?.group).toBe("raised");
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1].body)).role).toBe("FB");
  });
  it.each([
    "http://portal.example.test",
    origin + "/extra",
    origin + "?q",
    "https://me@portal.example.test",
  ])("拒绝非正式入口 %s", (url) => {
    expect(() => createColleagueClient({ ...target, origin: url })).toThrow();
  });
  it.each([
    { ...startup, readOnly: false },
    { ...startup, instances: [] },
    { ...startup, mode: "local" },
    new Error("private_connection"),
  ])("登录前不符合条件不发送口令", async (value) => {
    const { client, calls } = fixture({ startup: value });
    await expect(client.login({ account, password })).rejects.toMatchObject({
      code: expect.any(String),
    });
    expect(calls).toEqual(["startup"]);
  });
  it.each([
    { account: "someone" },
    { instanceId: "other" },
    { roles: [] },
    { readOnly: false },
    { roles: [{ id: "RD", actions: [] }] },
  ])("错误身份或无权限时仍清除门户会话", async (value) => {
    const { client, calls } = fixture({ login: { ...identity, ...value } });
    await expect(client.login({ account, password })).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(calls.at(-1)).toBe("logout");
  });
  it.each([
    { roles: [] },
    { account: "changed" },
    { csrfToken: "0".repeat(64) },
    { dataMonth: "2027-01" },
  ])("在途撤权或上下文变化拒绝交付", async (value) => {
    const { client, calls } = fixture({ session2: { ...identity, ...value } });
    await client.login({ account, password });
    await expect(client.read("action")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(calls.at(-1)).toBe("logout");
  });
  it.each([
    { account: "changed" },
    { month: "2025-12" },
    { markSeen: true },
    { groups: ["raised"] },
  ])("结果范围变化时拒绝交付", async (change) => {
    const call = report();
    Object.assign(call.scope.filters, change);
    const { client } = fixture({ call });
    await client.login({ account, password });
    await expect(client.read("action")).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });
  it("归属错误和重复行不进入统计，普通缺口匿名返回", async () => {
    const call = report();
    call.data.action.dueToday.push(task, {
      ...task,
      id: 999,
      assignedTo: { ...task.assignedTo, account: "other" },
    });
    const { client } = fixture({
      call: {
        ...call,
        completeness: "partial",
        gaps: [{ source: "private_id", reason: "private_reason" }],
      },
    });
    await client.login({ account, password });
    const result = await client.read("action");
    expect(result.partial).toBe(true);
    expect(result.items).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/private_|other|999/);
  });
  it.each([
    { snapshot: { fromCache: true } },
    {
      completeness: "partial",
      gaps: [{ source: "private_id", reason: "PERMISSION_DENIED" }],
    },
    { data: {} },
  ])("不复用旧数据、不交付未知结构或权限缺口", async (value) => {
    const { client } = fixture({ call: { ...report(), ...value } });
    await client.login({ account, password });
    await expect(client.read("action")).rejects.toMatchObject({
      code: expect.any(String),
    });
  });
  it("退出发生在查询期间，迟到成功作废", async () => {
    let deliver: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      deliver = resolve;
    });
    const { client, calls } = fixture({ call: pending });
    await client.login({ account, password });
    const reading = client.read("action");
    await vi.waitFor(() => expect(calls).toContain("call"));
    await client.logout();
    deliver(report());
    await expect(reading).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(calls.at(-1)).toBe("logout");
  });
  it.each([
    "task-edit-41.html",
    "task-view-400.html",
    "story-view-41.html",
    "task-view-41.html?extra=1",
    "index.php?m=task&f=view&taskID=41&account=x",
    "index.php?m=task&f=view&taskID=41&taskID=48",
  ])("不采用非对应原生详情链接 %s", (suffix) => {
    expect(
      trustedView(target.baseHash, base + suffix, "task", 41),
    ).toBeUndefined();
    expect(
      trustedView(
        target.baseHash,
        "https://other.example.test/task-view-41.html",
        "task",
        41,
      ),
    ).toBeUndefined();
  });
});
