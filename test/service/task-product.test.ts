import { afterEach, expect, it, vi } from "vitest";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { taskDetailDtoFor } from "../../src/core/dto/task.ts";
import {
  createProjectProductMemo,
  resolveTaskDetailProduct,
} from "../../src/services/task-product.ts";
import { deadlineTask, taskNow } from "../helpers/task-deadline-fixture.ts";

const listPath = "/api.php/v1/executions/7/tasks";
const storyPath = "/api.php/v1/stories/51";
const projectPath = "/api.php/v2/project/view";

function fixture({
  listStatus = 200,
  truncated = false,
  storyDeleted = false,
  products = [29],
}: {
  listStatus?: number;
  truncated?: boolean;
  storyDeleted?: boolean;
  products?: number[];
} = {}) {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url) => {
      const { pathname } = new URL(String(url));
      requests.push(pathname);
      switch (pathname) {
        case listPath:
          return Promise.resolve(
            listStatus === 200
              ? Response.json({
                  tasks: [
                    deadlineTask(32),
                    { ...deadlineTask(), product: undefined },
                  ],
                  total: truncated ? 3 : 2,
                })
              : new Response(null, { status: listStatus }),
          );
        case storyPath:
          return Promise.resolve(
            Response.json({
              id: 51,
              product: 29,
              type: "story",
              title: "测试需求",
              status: "active",
              deleted: storyDeleted,
            }),
          );
        case projectPath:
          return Promise.resolve(
            Response.json({
              project: { id: 107, multiple: true, status: "closed" },
              products,
            }),
          );
        default:
          throw new Error("未登记的离线接口");
      }
    }),
  );
  const client = createZentaoReadClient({
    baseUrl: "https://zentao.invalid",
    account: "alice",
    token: "offline-token",
    clock: () => taskNow,
    logSink: () => {},
  });
  const detail = taskDetailDtoFor("Asia/Shanghai").parse({
    ...deadlineTask(),
    product: undefined,
    story: 51,
    project: 107,
  });
  return { client, detail, requests };
}

afterEach(() => vi.unstubAllGlobals());

it("从精确关联的需求补齐产品，并保留详情 DTO 标记", async () => {
  const { client, detail, requests } = fixture();
  const resolved = await resolveTaskDetailProduct(client, detail);
  expect(resolved.product).toBe(29);
  expect(detail.product).toBeUndefined();
  expect(Object.getOwnPropertySymbols(resolved)).toEqual(
    Object.getOwnPropertySymbols(detail),
  );
  expect(requests).toEqual([listPath, storyPath]);
});

it("同一轮内同一项目的产品核对只请求一次", async () => {
  const { client, detail, requests } = fixture({
    storyDeleted: true,
    products: [29],
  });
  const projectProducts = createProjectProductMemo(client);
  const first = await resolveTaskDetailProduct(
    client,
    detail,
    undefined,
    undefined,
    projectProducts,
  );
  const second = await resolveTaskDetailProduct(
    client,
    { ...detail, id: detail.id + 1 },
    undefined,
    undefined,
    projectProducts,
  );
  expect([first.product, second.product]).toEqual([29, 29]);
  expect(requests.filter((path) => path === projectPath)).toHaveLength(1);
});

it.each([
  { products: [29], expected: 29 },
  { products: [29, 42], expected: undefined },
])("只接受项目中唯一的产品 $products", async ({ products, expected }) => {
  const { client, detail, requests } = fixture({
    storyDeleted: true,
    products,
  });
  expect((await resolveTaskDetailProduct(client, detail)).product).toBe(
    expected,
  );
  expect(requests).toEqual([listPath, storyPath, projectPath]);
});

it.each([403, 404])(
  "执行列表 HTTP %i 后不从需求或项目推断产品",
  async (listStatus) => {
    const { client, detail, requests } = fixture({ listStatus });
    await expect(resolveTaskDetailProduct(client, detail)).resolves.toBe(
      detail,
    );
    expect(requests).toEqual([listPath]);
  },
);

it("执行列表截断时拒绝使用不完整的产品证据", async () => {
  const { client, detail, requests } = fixture({ truncated: true });
  await expect(resolveTaskDetailProduct(client, detail)).rejects.toMatchObject({
    code: "ZENTAO_UNAVAILABLE",
  });
  expect(requests).toEqual([listPath]);
});

it("保留认证、轮次超时和中止错误", async () => {
  const { client, detail, requests } = fixture();
  await expect(
    resolveTaskDetailProduct(client, detail, { isAuthorized: () => false }),
  ).rejects.toMatchObject({ code: "AUTH_FAILED" });
  await expect(
    resolveTaskDetailProduct(client, detail, { roundDeadline: taskNow }),
  ).rejects.toMatchObject({ code: "ZENTAO_TIMEOUT" });
  const signal = AbortSignal.abort();
  await expect(
    resolveTaskDetailProduct(client, detail, { signal }),
  ).rejects.toBe(signal.reason);
  expect(requests).toEqual([]);
});
