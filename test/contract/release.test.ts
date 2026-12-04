import { expect, it } from "vitest";
import { z } from "zod";
import {
  getReleaseDetail,
  listProductReleases,
  listReleases,
} from "../../src/api/release.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import { mockReadClient, mockReadFixture } from "./read-fixture.ts";

it("发布列表实采为空，分页完成", async () => {
  const { client, fetch } = mockReadFixture("releases.empty", {
    path: "/api.php/v1/products/42/releases",
  });
  await expect(listReleases(client, 42)).resolves.toEqual({
    items: [],
    truncated: false,
  });
  const request = fetch.mock.calls.find(([, init]) => init?.method === "GET");
  expect(new URL(String(request?.[0])).search).toBe("");
});

it("发布列表声明总数大于返回行数时报告截断", async () => {
  const { client, fetch } = mockReadFixture("releases.empty", {
    transform: (body) => ({ ...z.looseObject({}).parse(body), total: 1 }),
  });
  await expect(listReleases(client, 42)).resolves.toEqual({
    items: [],
    truncated: true,
  });
  expect(
    fetch.mock.calls.filter(([, init]) => init?.method === "GET"),
  ).toHaveLength(1);
});

it("发布 DTO 投影空页夹具内注入的合成发布行", async () => {
  const { client } = mockReadFixture("releases.empty", {
    transform(body) {
      return {
        ...z.looseObject({}).parse(body),
        total: 1,
        releases: [
          {
            id: "1",
            name: "示例版本",
            date: "2026-11-30",
            product: 42,
            status: "normal",
            apiToken: "opaque-release-value",
          },
        ],
      };
    },
  });
  const result = await listReleases(client, 42);
  expect(result.truncated).toBe(false);
  expect(result.items).toEqual([
    {
      id: 1,
      name: "示例版本",
      date: "2026-11-30",
      product: 42,
      status: "normal",
    },
  ]);
  assertNoSensitiveData(result, ["opaque-release-value"]);
});

it("展开行按发布 ID 去重并合并全部构建", async () => {
  const { client } = mockReadFixture("releases-expanded", {
    path: "/api.php/v1/products/42/releases",
  });
  const result = await listProductReleases(client, 42);
  expect(result.truncated).toBe(false);
  expect(result.items).toEqual([
    {
      id: 501,
      name: "示例版本甲",
      product: 42,
      date: "2026-11-30",
      releasedDate: "2026-11-30",
      status: "normal",
      deleted: false,
      buildIds: [3001, 3002],
    },
    {
      id: 502,
      name: "示例版本乙",
      product: 42,
      date: "2026-12-15",
      releasedDate: "2026-12-15",
      status: "wait",
      deleted: false,
      buildIds: [3003],
    },
  ]);
});

it("不同发布数少于声明总数时报告截断", async () => {
  const { client } = mockReadFixture("releases-expanded", {
    path: "/api.php/v1/products/42/releases",
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      total: 3,
    }),
  });
  await expect(listProductReleases(client, 42)).resolves.toMatchObject({
    truncated: true,
  });
});

it("跨页累计不同发布并在达到总数时结束", async () => {
  const rows = (page: number, total: number) =>
    Response.json(
      {
        page,
        limit: 2,
        total,
        releases:
          page === 1
            ? [releaseRow(501, 3001), releaseRow(501, 3002)]
            : [releaseRow(502, 3003), releaseRow(503, 3004)],
      },
      { status: 200 },
    );
  const { client, fetch } = mockReadClient((url) =>
    rows(Number(url.searchParams.get("page")), 3),
  );
  const result = await listProductReleases(client, 42, {
    pageSize: 2,
    maxPages: 2,
  });
  expect(result.truncated).toBe(false);
  expect(result.items.map(({ id, buildIds }) => ({ id, buildIds }))).toEqual([
    { id: 501, buildIds: [3001, 3002] },
    { id: 502, buildIds: [3003] },
    { id: 503, buildIds: [3004] },
  ]);
  expect(
    fetch.mock.calls.filter(([, init]) => init?.method === "GET"),
  ).toHaveLength(2);
});

it("分页达到上限仍不完整时报告截断", async () => {
  const { client } = mockReadClient((url) =>
    Response.json(
      {
        page: Number(url.searchParams.get("page")),
        limit: 2,
        total: 10,
        releases: [releaseRow(501, 3001), releaseRow(502, 3002)],
      },
      { status: 200 },
    ),
  );
  await expect(
    listProductReleases(client, 42, { pageSize: 2, maxPages: 2 }),
  ).resolves.toMatchObject({ truncated: true });
});

it("发布行产品归属不匹配时拒绝整页", async () => {
  const { client } = mockReadFixture("releases-expanded", {
    path: "/api.php/v1/products/42/releases",
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      releases: [
        {
          ...(z
            .array(z.record(z.string(), z.unknown()))
            .parse(z.looseObject({}).parse(body).releases)[0] ?? {}),
          product: 43,
        },
      ],
      total: 1,
    }),
  });
  await expect(listProductReleases(client, 42)).rejects.toMatchObject({
    code: "ZENTAO_SCHEMA_MISMATCH",
  });
});

it("发布详情投影单个发布对象", async () => {
  const { client } = mockReadFixture("releases-expanded", {
    path: "/api.php/v1/releases/501",
    transform: (body) => {
      const rows = z
        .array(z.record(z.string(), z.unknown()))
        .parse(z.looseObject({}).parse(body).releases);
      return rows[0];
    },
  });
  await expect(getReleaseDetail(client, 501)).resolves.toMatchObject({
    id: 501,
    name: "示例版本甲",
    product: 42,
    status: "normal",
    deleted: false,
    buildIds: [3001, 3002],
  });
});

function releaseRow(id: number, buildId: number) {
  return {
    id,
    name: `示例版本${id}`,
    product: 42,
    date: "2026-11-30",
    releasedDate: "2026-11-30",
    status: "normal",
    deleted: false,
    build: { id: buildId, name: "示例文本" },
    builds: [{ id: buildId, name: "示例文本" }],
  };
}
