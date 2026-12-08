import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  getBugDetail,
  listProductBugsForLifecycle,
  listProjectBugs,
} from "../../src/api/bug.ts";
import { listProjects } from "../../src/api/execution.ts";
import {
  createTask,
  getTaskProjectProducts,
} from "../../src/api/task-write.ts";
import {
  createBackgroundCollectorAuth,
  isAllowedCollectorCredentialFile,
  loadCollectorCredentials,
} from "../../src/services/collector-auth.ts";

afterEach(() => vi.unstubAllGlobals());

it("两次确定性拒绝后暂停，重启不重试，轮换后才恢复", async () => {
  vi.useFakeTimers();
  const request = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 401 }),
  );
  vi.stubGlobal("fetch", request);
  let count = 0;
  const options = {
    baseUrl: "https://collector.invalid",
    instanceId: "primary",
    clock: () => Date.now(),
    credentials: {
      kind: "env_secret" as const,
      env: {
        BZT_COLLECTOR_ACCOUNT: "collector",
        BZT_COLLECTOR_PASSWORD: "fixture-value",
      },
    },
    scope: { products: [42], projects: [] },
    logSink: () => {},
    protection: {
      read: () => count,
      save: (value: number) => {
        count = value;
      },
    },
  };
  let auth = createBackgroundCollectorAuth(options);
  try {
    await auth.start();
    await auth.start();
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(auth.status()).toMatchObject({
      state: "suspended",
      errorCode: "AUTH_FAILED",
    });
    expect(request).toHaveBeenCalledTimes(2);
    auth.revoke();
    auth = createBackgroundCollectorAuth(options);
    await vi.advanceTimersByTimeAsync(60_000);
    await auth.start();
    expect(request).toHaveBeenCalledTimes(2);
    await auth.rotate();
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    auth.revoke();
    vi.useRealTimers();
  }
});

it("OS 凭据文件从运维路径读取，权限和格式错误脱敏", async () => {
  const root = await mkdtemp(join(tmpdir(), "bzt-collector-file-"));
  try {
    const path = join(root, "collector-auth.json");
    await writeFile(
      path,
      JSON.stringify({
        instances: {
          primary: { account: "collector", password: "fixture-value" },
        },
      }),
      { mode: 0o600 },
    );
    const source = {
      kind: "os_credential_file" as const,
      env: { CREDENTIALS_DIRECTORY: root },
    };
    expect(await loadCollectorCredentials(source, "primary")).toEqual({
      account: "collector",
      password: "fixture-value",
    });
    expect(await loadCollectorCredentials(source, "other")).toBeUndefined();
    if (process.platform !== "win32") {
      await chmod(path, 0o644);
      await expect(loadCollectorCredentials(source)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
      await chmod(path, 0o600);
    }
    await writeFile(path, "{invalid-fixture-value");
    await expect(loadCollectorCredentials(source)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("限流与 5xx 按指数退避，恢复时清零，且不增加错密次数", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ token: "mock-token" }, { status: 201 }),
    )
    .mockResolvedValueOnce(
      Response.json({
        profile: {
          id: 1,
          account: "collector",
          realname: "采集服务",
          dept: 0,
          role: "",
        },
      }),
    );
  vi.stubGlobal("fetch", request);
  const save = vi.fn<(count: number) => void>();
  const auth = createBackgroundCollectorAuth({
    baseUrl: "https://collector.invalid",
    instanceId: "primary",
    clock: () => Date.now(),
    credentials: {
      kind: "env_secret",
      env: {
        BZT_COLLECTOR_ACCOUNT: "collector",
        BZT_COLLECTOR_PASSWORD: "fixture-value",
      },
    },
    scope: { products: [42], projects: [] },
    protection: { read: () => 0, save },
    logSink: () => {},
  });
  try {
    await auth.start();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(request).toHaveBeenCalledTimes(4);
    expect(auth.status()).toMatchObject({ state: "ready", errorCode: null });
    expect(save.mock.calls).toEqual([[0]]);
  } finally {
    auth.revoke();
    vi.useRealTimers();
  }
});

it("认证复核区分对象 401 与会话失效，重登恢复，并隔离产品、项目与未知详情", async () => {
  let exchanges = 0;
  let invalid = false;
  let objectDenied = false;
  let moved = false;
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === "/api.php/v1/tokens") {
        expect(init?.method).toBe("POST");
        return Response.json({ token: "fixture-token-" + ++exchanges });
      }
      expect(init?.method).toBe("GET");
      const token = new Headers(init?.headers).get("Token");
      if (invalid && token === "fixture-token-1")
        return new Response(null, { status: 401 });
      if (url.pathname === "/api.php/v1/user")
        return Response.json({
          profile: {
            id: 1,
            account: "collector",
            realname: "采集服务",
            dept: 0,
            role: "",
          },
        });
      if (url.pathname === "/api.php/v2/project/view")
        return Response.json({
          project: {
            id: 9,
            status: "doing",
            multiple: true,
            deleted: false,
            products: [42],
          },
        });
      if (objectDenied) return new Response(null, { status: 401 });
      const row = { id: 51, product: moved ? 43 : 42, status: "active" };
      return Response.json(
        url.pathname.endsWith("/51") ? row : { bugs: [row], total: 1 },
      );
    }),
  );
  const audit = vi.fn();
  const options = {
    baseUrl: "https://collector.invalid",
    instanceId: "primary",
    clock: () => 100,
    credentials: {
      kind: "env_secret" as const,
      env: {
        BZT_COLLECTOR_ACCOUNT: "collector",
        BZT_COLLECTOR_PASSWORD: "fixture-value",
      },
    },
    scope: { products: [42], projects: [9] },
    audit,
    logSink: () => {},
  };
  const auth = createBackgroundCollectorAuth(options);
  try {
    await auth.start();
    expect(auth.status(), paths.join(", ")).toMatchObject({
      state: "ready",
      lastAuthenticatedAt: 100,
      errorCode: null,
    });
    const client = auth.client();
    const requests = paths.length;
    await expect(listProjects(client)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    await expect(listProductBugsForLifecycle(client, 43)).rejects.toMatchObject(
      { code: "PERMISSION_DENIED" },
    );
    await expect(getBugDetail(client, 51)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    await expect(getTaskProjectProducts(client, 10)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    await expect(
      createTask(client, 9, {
        execution: 9,
        module: 1,
        story: 1,
        name: "离线任务",
        type: "devel",
        assignedTo: "alice",
        pri: 3,
        estStarted: "2026-12-03",
        deadline: "2026-12-04",
        desc: "离线任务正文",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(paths).toHaveLength(requests);
    await expect(
      getTaskProjectProducts(client, 9, { includeClosed: true }),
    ).resolves.toEqual([42]);
    await listProductBugsForLifecycle(client, 42);
    await expect(getBugDetail(client, 51)).resolves.toMatchObject({
      product: 42,
    });
    moved = true;
    await expect(getBugDetail(client, 51)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    moved = false;
    objectDenied = true;
    await expect(listProductBugsForLifecycle(client, 42)).rejects.toMatchObject(
      { code: "PERMISSION_DENIED" },
    );
    expect(exchanges).toBe(1);
    objectDenied = false;
    invalid = true;
    await expect(listProductBugsForLifecycle(client, 42)).rejects.toMatchObject(
      { code: "AUTH_FAILED" },
    );
    await auth.start();
    expect(auth.status().state).toBe("ready");
    expect(exchanges).toBe(2);
    await expect(listProductBugsForLifecycle(client, 42)).rejects.toMatchObject(
      { code: "AUTH_FAILED" },
    );
    auth.revoke();
    expect(auth.status().state).toBe("revoked");
    expect(() => auth.client()).toThrow();
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(
      /fixture-value|fixture-token|collector.invalid/u,
    );
    const restarted = createBackgroundCollectorAuth(options);
    try {
      await restarted.start();
      expect(restarted.status().state).toBe("ready");
      expect(exchanges).toBe(3);
    } finally {
      restarted.revoke();
    }
  } finally {
    auth.revoke();
  }
});

it("allows product-scoped bugs referencing unmanaged projects while blocking mismatched product or project queries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bzt-collector-bug-scope-"));
  let wrongProduct = false;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api.php/v1/tokens") {
        return Response.json(
          { token: "synthetic-collector-token-bug" },
          { status: 201 },
        );
      }
      if (url.pathname === "/index.php") {
        return Response.json({ version: "22.6", URAndSR: true });
      }
      if (url.pathname === "/api.php/v1/user") {
        return Response.json({
          profile: {
            id: 9,
            account: "collector",
            realname: "Collector",
            role: "qa",
            dept: 1,
            deleted: false,
          },
        });
      }
      if (url.pathname === "/api.php/v1/products/43/bugs") {
        return Response.json({
          bugs: wrongProduct
            ? [
                {
                  id: 904,
                  product: 99,
                  project: 179,
                  title: "未纳管产品Bug",
                  status: "active",
                  severity: 2,
                  deleted: false,
                },
              ]
            : [
                {
                  id: 901,
                  product: 43,
                  project: 100,
                  title: "跨项目归属产品43",
                  status: "active",
                  severity: 2,
                  deleted: false,
                },
                {
                  id: 902,
                  product: 43,
                  project: 179,
                  title: "纳管项目Bug",
                  status: "active",
                  severity: 2,
                  deleted: false,
                },
              ],
          total: wrongProduct ? 1 : 2,
        });
      }
      if (url.pathname === "/api.php/v1/bugs/901") {
        return Response.json({
          id: 901,
          product: 43,
          project: 100,
          title: "跨项目归属产品43",
          status: "active",
          resolution: "",
          resolvedBuild: "",
          feedbackBy: "",
          resolvedBy: "",
          closedBy: "",
          lastEditedDate: "2026-12-01 09:00:00",
          deleted: false,
        });
      }
      if (url.pathname === "/api.php/v1/projects/179/bugs") {
        return Response.json({
          bugs: [
            {
              id: 903,
              product: 43,
              project: 100,
              title: "项目维度越权Bug",
              status: "active",
              severity: 2,
              deleted: false,
            },
          ],
          total: 1,
        });
      }
      return Response.json({ message: "unexpected" }, { status: 404 });
    }),
  );

  await writeFile(
    join(dir, "collector-auth.json"),
    JSON.stringify({
      instances: {
        primary: {
          account: "collector",
          password: "synthetic-collector-secret-01",
        },
      },
    }),
    { mode: 0o600 },
  );
  const auth = createBackgroundCollectorAuth({
    baseUrl: "https://zentao.invalid",
    instanceId: "primary",
    clock: () => Date.UTC(2026, 10, 26, 2),
    credentials: {
      kind: "os_credential_file",
      env: { CREDENTIALS_DIRECTORY: dir },
    },
    scope: { products: [43], projects: [179] },
  });
  try {
    await auth.start();
    const lifecycle = await listProductBugsForLifecycle(auth.client(), 43);
    expect(lifecycle.productMismatch).toBe(false);
    expect(lifecycle.items.map((item) => item.id)).toEqual([901, 902]);

    const detail = await getBugDetail(auth.client(), 901);
    expect(detail).toMatchObject({ id: 901, product: 43, project: 100 });

    await expect(listProjectBugs(auth.client(), 179)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reasonCode: "bug_product_mismatch" },
    });

    wrongProduct = true;
    await expect(
      listProductBugsForLifecycle(auth.client(), 43),
    ).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      details: { reasonCode: "bug_product_mismatch" },
    });
  } finally {
    auth.revoke();
    await rm(dir, { recursive: true, force: true });
  }
});

it("serializes collector reads through a default per-user read pool", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bzt-collector-pool-"));
  let inFlight = 0;
  let maxInFlight = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/api.php/v1/tokens") {
        return Response.json(
          { token: "synthetic-collector-token-pool" },
          { status: 201 },
        );
      }
      if (url.pathname === "/index.php") {
        return Response.json({ version: "22.6", URAndSR: true });
      }
      if (url.pathname === "/api.php/v1/user") {
        return Response.json({
          profile: {
            id: 9,
            account: "collector",
            realname: "Collector",
            role: "qa",
            dept: 1,
            deleted: false,
          },
        });
      }
      if (url.pathname === "/api.php/v1/products/43/bugs") {
        return Response.json({
          bugs: [911, 912, 913, 914].map((id) => ({
            id,
            product: 43,
            project: 179,
            title: `Bug-${id}`,
            status: "active",
            severity: 2,
            deleted: false,
          })),
          total: 4,
        });
      }
      if (url.pathname.startsWith("/api.php/v1/bugs/")) {
        const id = Number(url.pathname.split("/").pop());
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;
        return Response.json({
          id,
          product: 43,
          project: 179,
          title: `Bug-${id}`,
          status: "active",
          resolution: "",
          resolvedBuild: "",
          feedbackBy: "",
          resolvedBy: "",
          closedBy: "",
          lastEditedDate: "2026-12-01 09:00:00",
          deleted: false,
        });
      }
      return Response.json({ message: "unexpected" }, { status: 404 });
    }),
  );

  await writeFile(
    join(dir, "collector-auth.json"),
    JSON.stringify({
      instances: {
        primary: {
          account: "collector",
          password: "synthetic-collector-secret-01",
        },
      },
    }),
    { mode: 0o600 },
  );
  const auth = createBackgroundCollectorAuth({
    baseUrl: "https://zentao.invalid",
    instanceId: "primary",
    clock: () => Date.UTC(2026, 10, 26, 2),
    credentials: {
      kind: "os_credential_file",
      env: { CREDENTIALS_DIRECTORY: dir },
    },
    scope: { products: [43], projects: [179] },
  });
  try {
    await auth.start();
    await listProductBugsForLifecycle(auth.client(), 43);
    inFlight = 0;
    maxInFlight = 0;
    const details = await Promise.all(
      [911, 912, 913, 914].map((id) => getBugDetail(auth.client(), id)),
    );
    expect(details.map((item) => item.id)).toEqual([911, 912, 913, 914]);
    expect(maxInFlight).toBe(1);
  } finally {
    auth.revoke();
    await rm(dir, { recursive: true, force: true });
  }
});

it("Linux 下兼容 systemd LoadCredential 的 0440 root:root 挂载目录并继续拦截不安全权限", () => {
  const credFile = (mode: number, uid = 0, gid = 0, file = true) => ({
    isFile: () => file,
    mode,
    uid,
    gid,
  });
  const credDir = (mode: number, uid = 0, gid = 0, symlink = false) => ({
    isFile: () => false,
    isDirectory: () => !symlink,
    isSymbolicLink: () => symlink,
    mode,
    uid,
    gid,
  });

  // systemd LoadCredential: /run/credentials/<unit>/collector-auth.json 为 0440 root:root，目录为 0550 root:root
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100440),
      credDir(0o040550),
      true,
      "linux",
    ),
  ).toBe(true);
  // 属主独占 0400/0600 仍允许
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100400, 1000, 1000),
      credDir(0o040700, 1000, 1000),
      true,
      "linux",
    ),
  ).toBe(true);
  // 非 CREDENTIALS_DIRECTORY 路径、非 root 属主、可写位或组外可读仍一律拒绝
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100440),
      credDir(0o040550),
      false,
      "linux",
    ),
  ).toBe(false);
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100440, 1000, 0),
      credDir(0o040550),
      true,
      "linux",
    ),
  ).toBe(false);
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100640),
      credDir(0o040550),
      true,
      "linux",
    ),
  ).toBe(false);
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100444),
      credDir(0o040550),
      true,
      "linux",
    ),
  ).toBe(false);
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100440),
      credDir(0o040755),
      true,
      "linux",
    ),
  ).toBe(false);
  expect(
    isAllowedCollectorCredentialFile(
      credFile(0o100440),
      credDir(0o040550, 0, 0, true),
      true,
      "linux",
    ),
  ).toBe(false);
});
