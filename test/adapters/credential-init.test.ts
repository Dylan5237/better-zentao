import { randomInt } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import {
  request,
  type IncomingHttpHeaders,
  type RequestOptions,
} from "node:http";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCredentialInit } from "../../src/adapters/setup/credential-init.ts";
import { readEnvFile } from "../../src/services/credentials.ts";

const baseUrl = "https://zentao.test/team/";
vi.mock("node:crypto", { spy: true });
const credentials = { account: "tester", password: "fake-private-value #  " };
let homeDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "bzt-init-"));
});
afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

async function start(
  options: Partial<Parameters<typeof runCredentialInit>[0]> = {},
) {
  const opened = Promise.withResolvers<string>();
  const validate = vi.fn(async () => {});
  const done = runCredentialInit({
    baseUrl,
    homeDir,
    validate,
    timeoutMs: 40_000,
    open: (url) => opened.resolve(url),
    ...options,
  });
  const launch = new URL(
    await Promise.race([
      opened.promise,
      done.then(() => {
        throw new Error("未打开测试页面");
      }),
    ]),
  );
  const token = new URLSearchParams(launch.hash.slice(1)).get("init")!;
  const url = launch.origin;
  function send(path: string, options: RequestOptions = {}, data?: string) {
    return new Promise<{
      status: number;
      text: string;
      headers: IncomingHttpHeaders;
    }>((resolve, reject) => {
      const req = request(url + path, options, (res) => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode!, text, headers: res.headers }),
        );
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(data);
    });
  }
  function post(
    body: unknown = credentials,
    overrides: Record<string, string | string[]> = {},
  ) {
    const data = JSON.stringify(body);
    return send(
      "/api/credential",
      {
        method: "POST",
        headers: {
          Origin: url,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          "X-Bzt-Init": token,
          ...overrides,
        },
      },
      data,
    );
  }
  return { url, page: () => send("/"), post, token, done, validate };
}

it("CR-018 本机登录页在提交前说明集中服务和实例", async () => {
  const session = await start({
    central: { origin: "https://central.test", instance: "demo", baseUrl },
  });
  const { text } = await session.page();
  await session.post();
  await session.done;
  expect(text).toContain("https://central.test");
  expect(text).toContain("demo");
  expect(text).not.toContain("仅本地使用");
});

it("SETUP-04 首选端口被占用时在浏览器可用的高端口打开一次", async () => {
  const occupied = createServer();
  await new Promise<void>((resolve) =>
    occupied.listen(0, "127.0.0.1", resolve),
  );
  try {
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("缺少端口");
    vi.mocked(randomInt).mockImplementationOnce(() => address.port);
    const session = await start();
    expect(randomInt).toHaveBeenCalledWith(49152, 65536);
    expect(Number(new URL(session.url).port)).toBeGreaterThanOrEqual(49152);
    const response = await fetch(session.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("禅道登录名");
    for (let i = 0; i < 5; i++) await session.post({});
    expect(await session.done).toEqual({ status: "attempt-limit" });
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
});

it("SETUP-04 浏览器启动失败返回脱敏 BztError", async () => {
  await expect(
    runCredentialInit({
      baseUrl,
      homeDir,
      validate: vi.fn(),
      open: async () => {
        throw new Error(credentials.password);
      },
    }),
  ).rejects.toMatchObject({
    name: "BztError",
    code: "INVALID_INPUT",
    message: "无法打开本机凭据初始化页面。",
  });
  expect(await readdir(homeDir)).toEqual([]);
});

it("CR-009 / FX2-G8 本机登录文案、请求校验和一次保存", async () => {
  const session = await start({ accountHint: '"><img src=x>' });
  const { headers, text: html } = await session.page();
  expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect(session.token).toMatch(/^[a-f0-9]{64}$/u);
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["content-security-policy"]).toContain("connect-src 'self'");
  expect(html).toContain('type="password"');
  expect(html).toContain('autocomplete="off"');
  expect(html).toContain("prefers-color-scheme: dark");
  expect(html).toContain("password : account).focus()");
  expect(html).toContain("<title>登录 better-zentao</title>");
  expect(html).toContain("<h1>登录 better-zentao</h1>");
  expect(html).toContain(
    "better-zentao 只在本机使用禅道。账号和密码只保存在这台电脑的当前用户目录，不会出现在 Agent 对话里",
  );
  expect(html).toContain("禅道登录名（不是姓名）");
  expect(html).toContain("已保存，可以关闭此页，回到 WorkBuddy 继续");
  expect(html).toContain(baseUrl);
  expect(html).not.toContain("<img src=x>");
  expect(html).not.toContain(session.token);
  expect((await session.post(credentials, { Host: "other.test" })).status).toBe(
    403,
  );
  expect(
    (await session.post(credentials, { Origin: "http://other.test" })).status,
  ).toBe(403);
  expect(
    (await session.post(credentials, { "X-Bzt-Init": "f".repeat(64) })).status,
  ).toBe(403);
  expect(
    (
      await session.post(credentials, {
        "X-Bzt-Init": [session.token, session.token],
      })
    ).status,
  ).toBe(403);
  expect(
    (await session.post(credentials, { "Content-Type": "text/plain" })).status,
  ).toBe(415);
  expect(
    (await session.post({ ...credentials, baseUrl: "https://other.test" }))
      .status,
  ).toBe(400);
  expect(session.validate).not.toHaveBeenCalled();
  const success = await session.post();
  expect(success.status).toBe(200);
  expect(JSON.parse(success.text)).toEqual({ ok: true });
  expect(session.validate).toHaveBeenCalledWith(
    { baseUrl, ...credentials },
    expect.any(AbortSignal),
  );
  expect(await session.done).toMatchObject({ status: "saved" });
  const file = join(homeDir, "credentials.env");
  expect(await readEnvFile(file)).toEqual({
    ZENTAO_BASE_URL: baseUrl,
    ZENTAO_ACCOUNT: credentials.account,
    ZENTAO_PASSWORD: credentials.password,
  });
  await expect(session.page()).rejects.toThrow();
});

it("CR-009 五次验证失败即关闭，响应和错误结果都不含密码", async () => {
  const validate = vi.fn(async () => {
    throw new Error(credentials.password);
  });
  const session = await start({ validate });
  for (let n = 0; n < 5; n++) {
    const result = await session.post();
    expect(result.status).toBe(400);
    expect(result.text).not.toContain(credentials.password);
  }
  expect(await session.done).toEqual({ status: "attempt-limit" });
  expect(validate).toHaveBeenCalledTimes(5);
  expect(await readdir(homeDir)).toEqual([]);
  await expect(session.page()).rejects.toThrow();
});

it("CR-009 并发提交只验证一次", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const validate = vi.fn(async () => {
    entered.resolve();
    await finish.promise;
  });
  const session = await start({ validate });
  const first = session.post();
  try {
    await entered.promise;
    expect(
      (await session.post({ ...credentials, account: "another" })).status,
    ).toBe(409);
  } finally {
    finish.resolve();
  }
  expect((await first).status).toBe(200);
  expect(await session.done).toMatchObject({ status: "saved" });
  expect(validate).toHaveBeenCalledTimes(1);
});

it("CR-009 超时关闭，超时后完成的验证不会落盘", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const session = await start({
    timeoutMs: 400,
    validate: async () => {
      entered.resolve();
      await finish.promise;
    },
  });
  const pending = session.post().catch(() => undefined);
  try {
    await entered.promise;
    expect(await session.done).toEqual({ status: "timeout" });
  } finally {
    finish.resolve();
  }
  await pending;
  expect(await readdir(homeDir)).toEqual([]);
  await expect(session.page()).rejects.toThrow();
});

it.skipIf(process.platform !== "win32")(
  "CR-010 PowerShell 无法启动时提示重新运行，关闭页面并保留原凭据",
  async () => {
    const file = join(homeDir, "credentials.env");
    await writeFile(file, "# Previous file\n");
    const session = await start({
      windowsSystemRoot: join(homeDir, "no-windows"),
      timeoutMs: 10_000,
    });
    const { text: html } = await session.page();
    const outcome = session.done.catch((error: unknown) => error);
    const result = await session.post();
    const body: unknown = JSON.parse(result.text);
    expect(result.status).toBe(503);
    expect(body).toEqual({
      ok: false,
      code: "SECURITY_CHECK_UNAVAILABLE",
      message: expect.stringContaining("重新运行"),
    });
    expect(html).toContain("response.status === 503");
    expect(result.text).not.toContain(credentials.password);
    expect(await outcome).toMatchObject({ code: "SECURITY_CHECK_UNAVAILABLE" });
    expect(session.validate).toHaveBeenCalledTimes(1);
    expect(await readdir(homeDir)).toEqual(["credentials.env"]);
    expect(await readFile(file, "utf8")).toBe("# Previous file\n");
    await expect(session.page()).rejects.toThrow();
  },
);

it("CR-009 可以更新上一轮初始化保存的凭据", async () => {
  const previous = await start();
  expect((await previous.post()).status).toBe(200);
  await previous.done;
  const updated = await start();
  const password = "updated-fixture-password";
  expect((await updated.post({ ...credentials, password })).status).toBe(200);
  expect(await updated.done).toMatchObject({ status: "saved" });
  expect(await readdir(homeDir)).toEqual(["credentials.env"]);
  expect(
    (await readEnvFile(join(homeDir, "credentials.env"))).ZENTAO_PASSWORD,
  ).toBe(password);
});
