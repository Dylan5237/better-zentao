import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getBugDetail,
  listProductBugs,
  listProjectBugs,
} from "../../src/api/bug.ts";
import type { ZentaoReadClient } from "../../src/api/client.ts";
import { createFixtureSanitizer } from "../../src/api/internal/fixture-sanitizer.ts";
import {
  listExecutions,
  listExecutionsIncludingClosed,
  listProjects,
} from "../../src/api/execution.ts";
import { listMyContributions, listMyWork } from "../../src/api/my.ts";
import {
  getCurrentUser,
  getDepartments,
  getInstanceConfig,
  getRequiredFields,
  listUsers,
  listUsersByDepartment,
} from "../../src/api/org.ts";
import { getPlanDetail, listProductPlans } from "../../src/api/plan.ts";
import { getProductModules, listProducts } from "../../src/api/product.ts";
import { listProductReleases, listReleases } from "../../src/api/release.ts";
import {
  getRequirementDetail,
  listProductRequirements,
} from "../../src/api/requirement.ts";
import {
  getStoryCreateMetadata,
  getStoryDetail,
  getStoryDetailV2,
  listProductStories,
} from "../../src/api/story.ts";
import {
  getTaskDetail,
  getTaskActionAccounts,
  listExecutionTasks,
} from "../../src/api/task.ts";
import { actionDtoFor } from "../../src/core/dto/action.ts";
import {
  bugDetailDtoFor,
  bugLifecycleDtoFor,
  bugPreviewDtoFor,
} from "../../src/core/dto/bug.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";
import { mockReadFixture, readFixture } from "./read-fixture.ts";

interface Endpoint {
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly objectId?: number;
  readonly schemaField: string;
  readonly call: (client: ZentaoReadClient) => Promise<object>;
}

function taskDetailEndpoint(taskId: number): Endpoint {
  return {
    path: "/api.php/v1/tasks/" + taskId,
    objectId: taskId,
    schemaField: "id",
    call: (client) => getTaskDetail(client, taskId),
  };
}

const endpoints: Readonly<Record<string, Endpoint>> = {
  "instance-config": {
    path: "/index.php",
    query: { mode: "getconfig" },
    schemaField: "URAndSR",
    call: getInstanceConfig,
  },
  "current-user": {
    path: "/api.php/v1/user",
    schemaField: "profile",
    call: getCurrentUser,
  },
  "required-fields": {
    path: "/api.php/v1/requiredFields",
    schemaField: "story",
    call: getRequiredFields,
  },
  departments: {
    path: "/api.php/v1/departments",
    schemaField: "id",
    call: getDepartments,
  },
  users: {
    path: "/api.php/v2/users",
    query: { pageID: 1 },
    schemaField: "users",
    call: listUsers,
  },
  "users-by-department": {
    path: "/api.php/v2/company/browse",
    query: { param: 11111311, type: "bydept" },
    objectId: 11111311,
    schemaField: "users",
    call: (client) => listUsersByDepartment(client, 11111311),
  },
  "my-work": {
    path: "/api.php/v2/my/work",
    query: { mode: "task", browseType: "assignedTo" },
    schemaField: "tasks",
    call: (client) =>
      listMyWork(client, { mode: "task", browseType: "assignedTo" }),
  },
  "my-contribute": {
    path: "/api.php/v2/my/contribute",
    query: { mode: "story", browseType: "openedBy" },
    schemaField: "stories",
    call: (client) =>
      listMyContributions(client, { mode: "story", browseType: "openedBy" }),
  },
  products: {
    path: "/api.php/v1/products",
    query: { page: 1 },
    schemaField: "products",
    call: listProducts,
  },
  "product-modules": {
    path: "/api.php/v1/products/42",
    query: { fields: "moduleOptionMenu" },
    objectId: 42,
    schemaField: "id",
    call: (client) => getProductModules(client, 42),
  },
  "product-plans": {
    path: "/api.php/v1/products/42/plans",
    objectId: 42,
    schemaField: "plans",
    call: (client) => listProductPlans(client, 42),
  },
  "plan-detail": {
    path: "/api.php/v2/productplan/view",
    query: { planID: 707 },
    objectId: 707,
    schemaField: "plan",
    call: (client) => getPlanDetail(client, 707),
  },
  "product-stories": {
    path: "/api.php/v1/products/42/stories",
    query: { status: "all" },
    objectId: 42,
    schemaField: "stories",
    call: (client) => listProductStories(client, 42),
  },
  "product-requirements": {
    path: "/api.php/v2/product/browse",
    query: { productID: 42, storyType: "requirement" },
    objectId: 42,
    schemaField: "stories",
    call: (client) => listProductRequirements(client, 42),
  },
  "story-detail": {
    path: "/api.php/v1/stories/4837",
    objectId: 4837,
    schemaField: "id",
    call: (client) => getStoryDetail(client, 4837),
  },
  "story-detail-v2": {
    path: "/api.php/v2/story/view",
    query: { storyID: 4837 },
    objectId: 4837,
    schemaField: "story",
    call: (client) => getStoryDetailV2(client, 4837),
  },
  "requirement-detail": {
    path: "/api.php/v2/requirement/view",
    query: { storyID: 4845 },
    objectId: 4845,
    schemaField: "story",
    call: (client) => getRequirementDetail(client, 4845),
  },
  projects: {
    path: "/api.php/v1/projects",
    schemaField: "projects",
    call: listProjects,
  },
  "executions-v2": {
    path: "/api.php/v2/executions",
    schemaField: "executions",
    call: listExecutions,
  },
  "executions-v1": {
    path: "/api.php/v1/executions",
    schemaField: "executions",
    call: listExecutionsIncludingClosed,
  },
  "execution-tasks": {
    path: "/api.php/v1/executions/189/tasks",
    query: { status: "all" },
    objectId: 189,
    schemaField: "tasks",
    call: (client) => listExecutionTasks(client, 189),
  },
  "task-detail": taskDetailEndpoint(4324),
  "task-action-accounts": {
    path: "/api.php/v2/task/view",
    query: { taskID: 9 },
    objectId: 9,
    schemaField: "task",
    call: (client) => getTaskActionAccounts(client, 9),
  },
  "product-bugs": {
    path: "/api.php/v1/products/42/bugs",
    query: { status: "unclosed" },
    objectId: 42,
    schemaField: "bugs",
    call: (client) => listProductBugs(client, 42),
  },
  "project-bugs": {
    path: "/api.php/v1/projects/20/bugs",
    objectId: 20,
    schemaField: "bugs",
    call: (client) => listProjectBugs(client, 20),
  },
  "bug-detail": {
    path: "/api.php/v1/bugs/7001",
    objectId: 7001,
    schemaField: "id",
    call: (client) => getBugDetail(client, 7001),
  },
  "releases-expanded": {
    path: "/api.php/v1/products/42/releases",
    objectId: 42,
    schemaField: "releases",
    call: (client) => listProductReleases(client, 42),
  },
  releases: {
    path: "/api.php/v1/products/42/releases",
    objectId: 42,
    schemaField: "releases",
    call: (client) => listReleases(client, 42),
  },
  "story-create-metadata": {
    path: "/api.php/v2/story/create",
    query: { productID: 42 },
    objectId: 42,
    schemaField: "fields",
    call: (client) => getStoryCreateMetadata(client, 42),
  },
};

const record = z.record(z.string(), z.unknown());
const secrets = {
  password: "0123456789abcdef0123456789abcdef",
  email: "private@example.test",
  mobile: "13900000000",
  token: "synthetic-private-response-token",
};

function injectSecrets(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map((row: unknown) => injectSecrets(row));
  const body = record.parse(value);
  // 指定用户端点的 users 是合法实体集合，其他端点的 users 是应丢弃的全员字典。
  return { users: { privateAccount: "privateDirectory" }, ...body, ...secrets };
}

function objects(items: readonly unknown[]): object[] {
  return items.map((item) => {
    if (item === null || typeof item !== "object")
      throw new Error("Expected a projected object");
    return item;
  });
}

function dtoValues(result: object): readonly object[] {
  if (Array.isArray(result)) return objects(result);
  if (Object.getOwnPropertySymbols(result).length > 0) return [result];
  const items = record.parse(result).items;
  return Array.isArray(items) ? objects(items) : [result];
}

const fixtureNames = readdirSync(
  new URL("../fixtures/zentao-22.6/", import.meta.url),
  { withFileTypes: true },
)
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name);

it("CR-015A projects only validated deadline history from ZenTao actions", () => {
  const privateText = "private-history-content-123";
  const result = actionDtoFor("Asia/Shanghai").parse({
    id: 700,
    actor: "acct_001",
    action: "edited",
    date: "2026-12-09 09:00:00",
    history: [
      {
        field: "deadline",
        old: "0000-00-00",
        new: "2026-12-09",
        diff: privateText,
      },
      { field: "deadline", old: "2026-12-09", new: null },
      { field: "deadline", new: "2026-12-10" },
      { field: "deadline", old: "2026-02-30", new: "2026-12-09" },
      { field: "deadline", old: privateText, new: "2026-12-09" },
      { field: "field_001", old: "2026-12-09", new: "2026-12-10" },
      ...["name", "desc", "spec"].map((field) => ({
        field,
        old: privateText,
        new: privateText,
        diff: privateText,
      })),
    ],
  });
  expect(result.deadlineHistory).toEqual([
    { old: "", new: "2026-12-09" },
    { old: "2026-12-09", new: "" },
    { old: "", new: "2026-12-10" },
  ]);
  expect(result).not.toHaveProperty("history");
  expect(JSON.stringify(result)).not.toContain(privateText);
});

it("CR-015A future fixture capture preserves only the structured deadline history", () => {
  const result = createFixtureSanitizer().sanitize({
    actions: [
      {
        id: 300,
        action: "edited",
        actor: "fixture-private-account",
        date: "2026-12-09 09:00:00",
        history: [
          {
            field: "deadline",
            old: "",
            new: "2026-12-09",
            diff: "fixture private change",
          },
          {
            field: "name",
            old: "fixture private name",
            new: "fixture private new name",
          },
        ],
      },
    ],
  });
  const projected = z
    .object({ actions: z.array(actionDtoFor()) })
    .parse(result);
  expect(projected.actions[0]?.deadlineHistory).toEqual([
    { old: "", new: "2026-12-09" },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/fixture.private/u);
});
const idEndpoints = Object.entries(endpoints).filter(
  ([, endpoint]) => endpoint.objectId !== undefined,
);

function fixtureFor(endpoint: string): string {
  return fixtureNames.includes(`${endpoint}.json`)
    ? endpoint
    : `${endpoint}.empty`;
}

function malformedField(body: unknown, field: string): unknown {
  const invalid = { [secrets.token]: secrets.password };
  if (Array.isArray(body)) {
    const rows = z.array(record).min(1).parse(body);
    return [{ ...rows[0], [field]: invalid }, ...rows.slice(1)];
  }
  return { ...record.parse(body), [field]: invalid };
}

describe("Q1/S01 WP-04 真实夹具门面白名单", () => {
  it("Bug 通知 DTO 只增加标题和模块，丢弃正文、评论、附件和抄送", () => {
    const input = {
      id: 7001,
      product: 42,
      status: "active",
      title: "离线标题",
      module: 7,
      steps: "SYNTHETIC_STEPS",
      desc: "SYNTHETIC_BODY",
      comments: ["SYNTHETIC_COMMENT"],
      files: ["SYNTHETIC_FILE"],
      mailto: ["SYNTHETIC_CC"],
    };
    for (const dto of [bugDetailDtoFor, bugLifecycleDtoFor, bugPreviewDtoFor]) {
      const projected = dto("Asia/Shanghai").parse(input);
      expect(projected).toMatchObject({ title: "离线标题", module: 7 });
      expect(JSON.stringify(projected)).not.toContain("SYNTHETIC_");
    }
  });

  it("登记 29 个端点，覆盖原有 42 份及任务作者的正常与空集合夹具", () => {
    expect(Object.keys(endpoints)).toHaveLength(29);
    expect(idEndpoints).toHaveLength(18);
    expect(fixtureNames).toHaveLength(44);
    expect(
      new Set(fixtureNames.map((name) => readFixture(name).endpoint)),
    ).toEqual(new Set(Object.keys(endpoints)));
  });

  it.each(fixtureNames)(
    "%s 原样状态码、请求边界、具品牌 DTO 与脱敏",
    async (name) => {
      const fixture = readFixture(name);
      const endpoint =
        name === "task-detail.5274.json"
          ? taskDetailEndpoint(5274)
          : endpoints[fixture.endpoint];
      if (!endpoint) throw new Error("Fixture endpoint has no read facade");
      const options = {
        path: endpoint.path,
        query: endpoint.query,
        transform: injectSecrets,
      };
      const { client, fetch } = mockReadFixture(name, options);
      const result = await endpoint.call(client);
      assertNoSensitiveData(result, Object.values(secrets));
      for (const dto of dtoValues(result)) {
        const symbols = Object.getOwnPropertySymbols(dto);
        expect(symbols.length).toBeGreaterThan(0);
        for (const brand of symbols) {
          expect(Object.getOwnPropertyDescriptor(dto, brand)).toMatchObject({
            value: true,
            enumerable: false,
            writable: false,
          });
        }
        expect(Object.getOwnPropertySymbols({ ...dto })).toHaveLength(0);
      }
      expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
        "POST",
        "GET",
      ]);
    },
  );

  it.each(idEndpoints)(
    "P1-1 %s 记录只读请求的对象 ID",
    async (name, endpoint) => {
      const filename = fixtureFor(name);
      const logs: string[] = [];
      const { client } = mockReadFixture(filename, {
        path: endpoint.path,
        query: endpoint.query,
        logSink: (line) => logs.push(line),
      });
      await endpoint.call(client);
      const entries = logs.map((line) => record.parse(JSON.parse(line)));
      expect(entries.map(({ method }) => method)).toEqual(["POST", "GET"]);
      expect(entries[0]).not.toHaveProperty("objectId");
      expect(entries[1]).toMatchObject({
        objectId: endpoint.objectId,
        status: readFixture(filename).status,
      });
      assertNoSensitiveData(logs, Object.values(secrets));
    },
  );

  it.each(Object.entries(endpoints))(
    "P1-1 %s 结构漂移只报告白名单字段",
    async (name, endpoint) => {
      const { client } = mockReadFixture(fixtureFor(name), {
        path: endpoint.path,
        query: endpoint.query,
        transform: (body) => malformedField(body, endpoint.schemaField),
      });
      const outcome = await endpoint
        .call(client)
        .catch((error: unknown) => error);
      expect(outcome).toMatchObject({
        code: "ZENTAO_SCHEMA_MISMATCH",
        details: { fields: [endpoint.schemaField] },
      });
      assertNoSensitiveData(outcome, Object.values(secrets));
    },
  );

  it("Q12 保留任务原始类型供后续阶段识别", async () => {
    const { client } = mockReadFixture("execution-tasks");
    const page = await listExecutionTasks(client, 189);
    const raw = z.object({ tasks: z.array(z.object({ type: z.string() })) });
    const types = raw
      .parse(readFixture("execution-tasks").body)
      .tasks.map(({ type }) => type);
    expect(types).toContain("devel");
    expect(page.items.map(({ type }) => type)).toEqual(types);
    for (const item of page.items) expect(item).not.toHaveProperty("phase");
  });
});
