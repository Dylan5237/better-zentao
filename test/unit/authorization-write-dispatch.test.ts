import { expect, it, vi } from "vitest";
import { z } from "zod";
import { withZentaoWriteAuthorization } from "../../src/api/client.ts";
import { createZentaoHttp } from "../../src/api/internal/http.ts";
import { BztError } from "../../src/core/errors.ts";

const storyPath = "/api.php/v1/stories/{id}";
const assignmentPath = "/api.php/v1/stories/{id}/assign";

it("通过预检的写入在实际发送槽位重新核对职责授权", async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const readyToQueue = Promise.withResolvers<void>();
  const fetcher = vi.fn<typeof fetch>((_, init) => {
    if (init?.method === "POST")
      return Promise.resolve(Response.json({ id: 101 }));
    reading.resolve();
    return release.promise;
  });
  const http = createZentaoHttp({
    baseUrl: "https://wp-a.invalid/zentao",
    account: "alice",
    token: "synthetic-test-only-token",
    clock: () => 1700000000000,
    fetch: fetcher,
  });
  let granted = true;
  const schema = z.object({ id: z.int() });
  const read = http.read(
    { pathTemplate: "/api.php/v1/stories/{id}", params: { id: 101 } },
    schema,
  );
  await Promise.race([
    reading.promise,
    read.then(() => {
      throw new Error("读取没有占用发送槽位");
    }),
  ]);
  const pending = withZentaoWriteAuthorization(
    () => {
      if (!granted) throw new BztError("PERMISSION_DENIED", "职责已经撤销。");
    },
    () =>
      http.write(
        {
          pathTemplate: "/api.php/v2/stories",
          method: "POST",
          body: { title: "隔离夹具" },
          beforeSend: async () => readyToQueue.resolve(),
        },
        schema,
      ),
  ).catch((error: unknown) => error);
  await Promise.race([
    readyToQueue.promise,
    pending.then(() => {
      throw new Error("写入没有通过初始检查");
    }),
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fetcher).toHaveBeenCalledTimes(1);
  granted = false;
  release.resolve(Response.json({ id: 101 }));
  await expect(read).resolves.toEqual({ id: 101 });
  await expect(pending).resolves.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(["产品改属", "当前范围不可核验", "范围一致"] as const)(
  "有产品限制的指派通过初校后排队，发送槽位核对%s",
  async (change) => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const initialCheck = Promise.withResolvers<void>();
    const calls: string[] = [];
    let currentProduct = 29;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const { pathname } = new URL(String(input));
      calls.push(`${init?.method} ${pathname}`);
      if (pathname.endsWith("/102")) {
        waiting.resolve();
        await release.promise;
        return Response.json({ id: 102 });
      }
      if (init?.method === "POST") return Response.json({ id: 101 });
      if (change === "当前范围不可核验")
        return Response.json({}, { status: 403 });
      return Response.json({
        id: 101,
        type: "story",
        product: currentProduct,
        deleted: false,
      });
    });
    const http = createZentaoHttp({
      baseUrl: "https://wp-a-scoped.invalid/zentao",
      account: "alice",
      token: "synthetic-test-only-token",
      clock: () => 1700000000000,
      fetch: fetcher,
    });
    const schema = z.object({ id: z.int() });
    const read = http.read(
      { pathTemplate: storyPath, params: { id: 102 } },
      schema,
    );
    await Promise.race([
      waiting.promise,
      read.then(() => {
        throw new Error("读取没有占用发送槽位");
      }),
    ]);
    const write = withZentaoWriteAuthorization(
      () => {},
      () =>
        http.write(
          {
            method: "POST",
            pathTemplate: assignmentPath,
            params: { id: 101 },
            body: { assignedTo: "bob" },
            beforeSend: async () => initialCheck.resolve(),
          },
          schema,
        ),
      new Map([[101, 29]]),
    ).catch((error: unknown) => error);
    try {
      await Promise.race([
        initialCheck.promise,
        write.then(() => {
          throw new Error("写入没有通过初校");
        }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["GET /zentao/api.php/v1/stories/102"]);
      if (change === "产品改属") currentProduct = 30;
    } finally {
      release.resolve();
    }
    await read;
    if (change === "范围一致") {
      await expect(write).resolves.toMatchObject({ status: "accepted" });
      expect(calls).toEqual([
        "GET /zentao/api.php/v1/stories/102",
        "GET /zentao/api.php/v1/stories/101",
        "POST /zentao/api.php/v1/stories/101/assign",
      ]);
    } else {
      await expect(write).resolves.toMatchObject({
        code: "PERMISSION_DENIED",
        details: { phase: "pre_send" },
      });
      expect(calls).toEqual([
        "GET /zentao/api.php/v1/stories/102",
        "GET /zentao/api.php/v1/stories/101",
      ]);
    }
  },
);
