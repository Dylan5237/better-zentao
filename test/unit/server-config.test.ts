import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../../src/core/server-config.ts";

const blockedFetch = vi.fn<typeof fetch>(async () => {
  throw new Error("离线测试禁止出站。");
});
let root: string;

beforeEach(async () => {
  blockedFetch.mockClear();
  vi.stubGlobal("fetch", blockedFetch);
  root = await mkdtemp(join(tmpdir(), "bzt-server-config-"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
  expect(blockedFetch).not.toHaveBeenCalled();
});

function source() {
  return {
    version: 1,
    externalOrigin: "https://workbench.invalid:8443",
    dataDir: join(root, "data"),
    session: {
      idleTimeoutMinutes: 480,
      absoluteTimeoutMinutes: 1440,
      maxSessions: 20,
      maxSessionsPerUser: 5,
    },
    http: { perInstanceConcurrency: 8, perUserConcurrency: 4, authReserve: 2 },
    instances: {
      instanceA: {
        name: "Fixture A",
        baseUrl: "https://zentao-a.invalid",
        teamConfigPath: join(root, "team.json"),
      },
    },
  };
}

async function writeConfig(json: string) {
  const path = join(root, "server.json");
  await writeFile(path, json, "utf8");
  return path;
}

it("CR-020 文件只接受 http.tokensPerSession 的合规整数，仍拒绝相似凭据字段和错层配置", async () => {
  const { loadServerConfig } = await import("../../src/core/server-config.ts");
  const load = async (patch: Record<string, unknown>) =>
    loadServerConfig(
      await writeConfig(JSON.stringify({ ...source(), ...patch })),
    );
  for (const n of [1, 2, 4]) {
    expect(
      (await load({ http: { tokensPerSession: n } })).http.tokensPerSession,
    ).toBe(n);
  }
  for (const n of [5, 0, 1.5, "1", null, { key: "sensitive" }]) {
    await expect(load({ http: { tokensPerSession: n } })).rejects.toMatchObject(
      { code: "INVALID_INPUT" },
    );
  }
  for (const patch of [
    { http: { tokensPerSession: 2, token: "no" } },
    { http: { tokensPerSession: 2, accessToken: 1 } },
    { http: { tokensPerSession: 2 }, tokensPerSession: 2 },
    { http: { tokensPerSession: 2 }, session: { tokensPerSession: 2 } },
    { http: { tokensPerSession: 2 }, "http.tokensPerSession": 2 },
  ]) {
    await expect(load(patch)).rejects.toThrow(/疑似凭据/u);
  }
});

it("配置 schema 和文件加载器都应用安全默认值", async () => {
  const { serverConfigSchema, loadServerConfig } =
    await import("../../src/core/server-config.ts");
  const input = source();
  const parsed: ServerConfig = serverConfigSchema.parse(input);
  expect(parsed).toMatchObject({
    version: 1,
    host: "127.0.0.1",
    port: 17330,
    externalOrigin: input.externalOrigin,
    readOnly: true,
    allowInsecureHttp: false,
    trustedProxies: [],
    notify: { enabled: false, bugLifecycleNotify: { mode: "off" } },
    cache: { reportTtlSeconds: 60 },
  });
  const file = await writeConfig(JSON.stringify(input));
  expect(await loadServerConfig(file, {})).toEqual(parsed);
});

it("显式 HTTP 调试配置接受动态端口", async () => {
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  expect(
    serverConfigSchema.parse({
      ...source(),
      externalOrigin: "http://127.0.0.1:8443",
      allowInsecureHttp: true,
      port: 0,
    }),
  ).toMatchObject({ port: 0, allowInsecureHttp: true });
});

it("提醒默认关闭，可在已有 HTTP 工作台独立配置调期权限", async () => {
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  const config = serverConfigSchema.parse({
    ...source(),
    externalOrigin: "http://workbench.invalid",
    allowInsecureHttp: true,
    notify: {
      enabled: true,
      taskDeadlineNotify: { mode: "send" },
      bugLifecycleNotify: { mode: "send", products: [29] },
    },
    taskDeadlineAdjust: {
      enabled: true,
      allowedInstances: ["instanceA"],
      allowedAccounts: ["alice"],
    },
  });
  expect(config).toMatchObject({
    readOnly: true,
    taskDeadlineAdjust: { enabled: true, authorizedManagers: [] },
    notify: {
      enabled: true,
      timezone: "Asia/Shanghai",
      taskDeadlineNotify: {
        mode: "send",
        runAt: "09:00",
        workdaysOnly: true,
        overdueMaxPerWorkday: 1,
      },
    },
  });
});

it.each([
  { enabled: true, taskDeadlineNotify: { mode: "dry-run" } },
  { enabled: true, taskDeadlineNotify: { mode: "off" } },
  { enabled: false, taskDeadlineNotify: { mode: "send" } },
  { enabled: true },
])("改期可独立开启并保留通知配置 %j", async (notify) => {
  const { serverConfigSchema, loadServerConfig } =
    await import("../../src/core/server-config.ts");
  const config = { ...source(), notify, taskDeadlineAdjust: { enabled: true } };
  expect(serverConfigSchema.parse(config)).toMatchObject({
    taskDeadlineAdjust: { enabled: true },
    notify,
    adminAccounts: [],
    managerScopes: [],
    taskNotifyPolicy: { enabled: false, scopedOverrides: [] },
  });
  const file = await writeConfig(JSON.stringify(config));
  await expect(loadServerConfig(file, {})).resolves.toMatchObject({
    taskDeadlineAdjust: { enabled: true },
    notify,
  });
});

it("主管授权要求非空正整数产品范围且按实例和主管账号去重", async () => {
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  const grant = {
    instanceId: "instanceA",
    managerAccount: "bob",
    products: [29],
  };
  const parse = (authorizedManagers: readonly object[]) =>
    serverConfigSchema.safeParse({
      ...source(),
      taskDeadlineAdjust: { authorizedManagers },
    });
  expect(parse([grant, { ...grant, instanceId: "instanceB" }]).success).toBe(
    true,
  );
  expect(parse([grant, { ...grant, products: [30] }]).success).toBe(false);
  expect(parse([{ ...grant, products: [] }]).success).toBe(false);
  expect(parse([{ ...grant, products: [0] }]).success).toBe(false);
  expect(parse([{ ...grant, operatorAccount: "alice" }]).success).toBe(false);
});

it("应用映射须一对一且工作台卡片配置排除 OA", async () => {
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  const identity = {
    instanceId: "instanceA",
    zentaoAccount: "alice",
    wecomUserId: "wx-alice",
    status: "approved",
  };
  for (const notify of [
    { identities: [identity, { ...identity, zentaoAccount: "bob" }] },
    { identities: [identity, { ...identity, wecomUserId: "wx-other" }] },
    { identities: [{ ...identity, wecomUserId: "@all" }] },
    { timezone: "+08:00" },
    { quietHours: ["22:00", "24:00"] },
    { wecomApp: { verifiedWorkbenchUrl: "https://erp.zoesoft.com.cn." } },
    {
      wecomApp: {
        verifiedWorkbenchUrl: "http://public.example",
        allowInsecureWorkbenchHttp: true,
      },
    },
    { wecomApp: { secret: "offline-example" } },
  ])
    expect(serverConfigSchema.safeParse({ ...source(), notify }).success).toBe(
      false,
    );
  expect(
    serverConfigSchema.safeParse({
      ...source(),
      notify: {
        wecomApp: {
          verifiedWorkbenchUrl: "http://workbench.internal",
          allowInsecureWorkbenchHttp: true,
        },
      },
    }).success,
  ).toBe(true);
});

it.each(["BZT_WECOM_APP_SECRET", "WECOM_APP_SECRET"])(
  "文件配置不能夹带应用密钥 %s",
  async (key) => {
    const { loadServerConfig } =
      await import("../../src/core/server-config.ts");
    const secret = "offline-fixture-app-secret";
    const path = await writeConfig(
      JSON.stringify({ ...source(), notify: { wecomApp: { corpId: secret } } }),
    );
    await expect(
      loadServerConfig(path, { [key]: secret }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  },
);

it.each([
  "http://workbench.invalid",
  "https://workbench.invalid/portal",
  "https://user:secret@workbench.invalid",
  "https://workbench.invalid?test=1",
  "https://workbench.invalid#fragment",
])("拒绝非法外部源 %s", async (externalOrigin) => {
  const { serverConfigSchema, loadServerConfig } =
    await import("../../src/core/server-config.ts");
  const input = { ...source(), externalOrigin };
  expect(serverConfigSchema.safeParse(input).success).toBe(false);
  const file = await writeConfig(JSON.stringify(input));
  await expect(async () => loadServerConfig(file, {})).rejects.toThrow();
});

it("拒绝空实例登记表", async () => {
  const { serverConfigSchema, loadServerConfig } =
    await import("../../src/core/server-config.ts");
  const input = { ...source(), instances: {} };
  expect(serverConfigSchema.safeParse(input).success).toBe(false);
  const file = await writeConfig(JSON.stringify(input));
  await expect(async () => loadServerConfig(file, {})).rejects.toThrow();
});

it("Gate C P1-3/4 拒绝超过 300 秒的报表缓存 TTL 与重复登记同一禅道地址", async () => {
  const { serverConfigSchema } =
    await import("../../src/core/server-config.ts");
  expect(
    serverConfigSchema.safeParse({
      ...source(),
      cache: { reportTtlSeconds: 301 },
    }).success,
  ).toBe(false);
  const base = source();
  expect(
    serverConfigSchema.safeParse({
      ...base,
      instances: {
        ...base.instances,
        instanceAlias: {
          name: "Duplicate URL",
          baseUrl: "https://zentao-a.invalid/",
          teamConfigPath: join(root, "team-b.json"),
        },
      },
    }).success,
  ).toBe(false);
});

it.each(["password", "accessToken", "clientSecret"])(
  "CFG-10 拒绝嵌套凭据字段 %s 且不回显其值",
  async (key) => {
    const { serverConfigSchema, loadServerConfig } =
      await import("../../src/core/server-config.ts");
    const original = source();
    const secret = "synthetic-server-config-credential";
    const input = {
      ...original,
      instances: {
        instanceA: { ...original.instances.instanceA, [key]: secret },
      },
    };
    expect(serverConfigSchema.safeParse(input).success).toBe(false);
    const file = await writeConfig(JSON.stringify(input));
    const failure = await Promise.resolve()
      .then(() => loadServerConfig(file, {}))
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).not.toContain(secret);
  },
);

it.each([
  [
    "顶层",
    (json: string) => '{"readOnly":false,"readOnly":true,' + json.slice(1),
  ],
  [
    "嵌套转义等价键",
    (json: string) =>
      json.replace('"name":', '"\\u006eame":"alternate","name":'),
  ],
])("文件加载器拒绝%s的重复 JSON 键", async (_kind, duplicate) => {
  const { serverConfigSchema, loadServerConfig } =
    await import("../../src/core/server-config.ts");
  const raw = duplicate(JSON.stringify(source()));
  // 普通 JSON.parse 会保留后一个值，因此 schema 单独无法察觉重复。
  expect(serverConfigSchema.safeParse(JSON.parse(raw)).success).toBe(true);
  const file = await writeConfig(raw);
  await expect(async () => loadServerConfig(file, {})).rejects.toThrow();
});

it.each(["data/prod-v1", "./data", "../escape"])(
  "P1-5 拒绝相对 dataDir 路径 %s 防止脚本与 systemd 工作目录错位",
  async (relativeDir) => {
    const { serverConfigSchema, loadServerConfig } =
      await import("../../src/core/server-config.ts");
    const input = { ...source(), dataDir: relativeDir };
    expect(serverConfigSchema.safeParse(input).success).toBe(false);
    const file = await writeConfig(JSON.stringify(input));
    await expect(loadServerConfig(file, {})).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  },
);
