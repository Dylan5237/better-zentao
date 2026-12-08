import { expect, it } from "vitest";
import { z } from "zod";
import { getBugDetail } from "../../src/api/bug.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import { mockReadFixture } from "./read-fixture.ts";

const bugPath = "/api.php/v1/bugs/7001";

it("Bug 详情投影构建 ID、构建名称、resolution 与反馈人", async () => {
  const { client } = mockReadFixture("bug-detail", { path: bugPath });
  const detail = await getBugDetail(client, 7001);
  expect(detail).toMatchObject({
    id: 7001,
    product: 42,
    status: "resolved",
    resolution: "fixed",
    resolvedBuildId: 3001,
    resolvedBuildTitle: "示例文本",
    feedbackBy: "人员010",
    resolvedBy: "acct_017",
    closedBy: null,
    deleted: false,
  });
  expect(typeof detail.lastEditedDate).toBe("number");
  assertNoSensitiveData(detail);
});

it.each([
  ["空字符串构建", "", { resolvedBuildId: null, resolvedBuildTitle: null }],
  ["null 构建", null, { resolvedBuildId: null, resolvedBuildTitle: null }],
  [
    "trunk 构建",
    { id: "trunk", title: "主干" },
    { resolvedBuildId: "trunk", resolvedBuildTitle: "主干" },
  ],
  [
    "空 ID 构建",
    { id: "" },
    { resolvedBuildId: null, resolvedBuildTitle: null },
  ],
  [
    "非数字且非 trunk 的构建",
    { id: "build-alpha", title: " " },
    { resolvedBuildId: null, resolvedBuildTitle: null },
  ],
] as const)("%s按白名单投影", (_label, resolvedBuild, expected) => {
  const { client } = mockReadFixture("bug-detail", {
    path: bugPath,
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      resolvedBuild,
      resolution: "",
      deleted: undefined,
    }),
  });
  return expect(getBugDetail(client, 7001)).resolves.toMatchObject(expected);
});

it("已删除 Bug 仍返回 200，详情保留 deleted=true", async () => {
  const { client } = mockReadFixture("bug-detail", {
    path: bugPath,
    transform: (body) => ({
      ...z.looseObject({}).parse(body),
      deleted: true,
      resolvedBuild: "",
    }),
  });
  await expect(getBugDetail(client, 7001)).resolves.toMatchObject({
    deleted: true,
    resolvedBuildId: null,
    resolution: "fixed",
  });
});

it("详情缺省字段使用稳定空值", async () => {
  const { client } = mockReadFixture("bug-detail", {
    path: bugPath,
    transform: (body) => {
      const row = z.looseObject({}).parse(body);
      return {
        id: row.id,
        product: row.product,
        status: row.status,
      };
    },
  });
  await expect(getBugDetail(client, 7001)).resolves.toMatchObject({
    resolution: "",
    resolvedBuildId: null,
    resolvedBuildTitle: null,
    feedbackBy: null,
    resolvedBy: null,
    closedBy: null,
    lastEditedDate: null,
    deleted: false,
  });
});
