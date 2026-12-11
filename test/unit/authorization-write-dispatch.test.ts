import { expect, it, vi } from "vitest";
import { z } from "zod";
import { withZentaoWriteAuthorization } from "../../src/api/client.ts";
import { createZentaoHttp } from "../../src/api/internal/http.ts";
import { BztError } from "../../src/core/errors.ts";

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
