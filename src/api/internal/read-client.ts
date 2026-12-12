import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  CollectorReadScope,
  ZentaoReadClient,
  ZentaoReadConfig,
} from "../client.ts";
import { BztError } from "../../core/errors.ts";
import { isIanaTimezone } from "../../core/calendar.ts";
import { normalizeZentaoBaseUrl } from "./base-url.ts";
import {
  createZentaoHttp,
  type ReadCapture,
  type ReadRequest,
  type ReadResponse,
} from "./http.ts";

interface ReadClientState {
  readonly baseUrl: string;
  readonly account: string;
  readonly timezone: string;
  readonly collector?: true;
  readonly collectorProjectAllowed?: (project: number) => boolean;
  readonly collectorProductAllowed?: (product: number) => boolean;
  readonly http: Pick<ReturnType<typeof createZentaoHttp>, "read">;
  readonly getProbeSender: ReturnType<
    typeof createZentaoHttp
  >["getProbeSender"];
}

interface WriteClientState {
  readonly http: Pick<ReturnType<typeof createZentaoHttp>, "write">;
}

// 同一客户端的时区固定。只复用白名单校验器，每个响应仍独立读取、投影和核对归属。
export function clientSchema<T extends z.ZodType>(
  build: (timezone: string) => T,
) {
  const schemas = new WeakMap<ReadClientState, T>();
  return (state: ReadClientState) => {
    const prior = schemas.get(state);
    if (prior) return prior;
    const schema = build(state.timezone);
    schemas.set(state, schema);
    return schema;
  };
}

const readClients = new WeakMap<
  ZentaoReadClient,
  { read: ReadClientState; write: WriteClientState; revoke: () => void }
>();

export function registerReadClient(
  client: ZentaoReadClient,
  config: ZentaoReadConfig,
): void {
  const baseUrl = normalizeZentaoBaseUrl(config.baseUrl);
  const timezone = config.timezone ?? "Asia/Shanghai";
  if (!baseUrl || !isIanaTimezone(timezone)) {
    throw new BztError("INVALID_INPUT", "禅道读取地址或时区不合法。");
  }
  const primaryToken = "token" in config ? config.token : undefined;
  // ADR-27（提议）：同一账号的多个登录 Token 组成读取池。每个 Token 仍各自串行发送，
  // 相同请求固定路由到同一 Token，以保留单 Token 内的合并与 401 复核语义。
  const extra = [...new Set(config.tokens ?? [])].filter(
    (token) => token && token !== primaryToken,
  );
  const shared = {
    ...config,
    baseUrl: baseUrl.href,
    pooledReads: extra.length > 0,
  };
  const primary = createZentaoHttp(shared);
  const members = [
    primary,
    ...extra.map((token) => createZentaoHttp({ ...shared, token })),
  ];
  function read<T>(request: ReadRequest, schema: z.ZodType<T>): Promise<T>;
  function read<T>(
    request: ReadRequest,
    schema: z.ZodType<T>,
    capture: ReadCapture,
  ): Promise<ReadResponse<T>>;
  function read<T>(
    request: ReadRequest,
    schema: z.ZodType<T>,
    capture?: ReadCapture,
  ): Promise<T | ReadResponse<T>> {
    if (members.length === 1)
      return capture === undefined
        ? primary.read(request, schema)
        : primary.read(request, schema, capture);
    const key = JSON.stringify([
      request.pathTemplate,
      request.params ?? null,
      request.query ?? null,
    ]);
    const member =
      members[
        createHash("sha256").update(key).digest().readUInt32BE(0) %
          members.length
      ];
    if (!member) throw new BztError("ZENTAO_UNAVAILABLE", "读取通道未初始化。");
    return capture === undefined
      ? member.read(request, schema)
      : member.read(request, schema, capture);
  }
  readClients.set(client, {
    read: {
      baseUrl: baseUrl.href,
      account: config.account,
      timezone,
      http: { read: members.length === 1 ? primary.read : read },
      getProbeSender: primary.getProbeSender,
    },
    write: { http: { write: primary.write } },
    revoke() {
      for (const member of members) member.revoke();
    },
  });
}

export function revokeReadClient(client: ZentaoReadClient): void {
  readClients.get(client)?.revoke();
}

const scopeId = z.int().positive();
const bugOwner = z.object({
  id: scopeId,
  product: scopeId,
  project: scopeId.nullish(),
});
const bugPageOwners = z.object({ items: z.array(bugOwner) });
const projectOwner = z.object({
  project: z.object({ id: scopeId, products: z.array(scopeId).optional() }),
  products: z.array(scopeId).optional(),
});
const executionPage = z.object({
  items: z.array(z.object({ id: scopeId, project: scopeId })),
});
const taskOwner = z.object({
  id: scopeId,
  execution: scopeId,
  project: scopeId.nullish(),
  product: scopeId.nullish(),
});
const taskPage = z.object({ items: z.array(taskOwner) });

/** 采集身份只允许已知 DTO 端点。详情编号须先由纳管列表取得归属。 */
export function registerScopedCollectorReadClient(
  client: ZentaoReadClient,
  base: ZentaoReadClient,
  scope: CollectorReadScope,
): void {
  const source = getReadClient(base);
  const ids = z.array(scopeId);
  const checked = z.object({ products: ids, projects: ids }).safeParse(scope);
  if (!checked.success)
    throw new BztError("INVALID_INPUT", "采集范围的产品或项目编号不合法。");
  const products = new Set(checked.data.products);
  const projects = new Set(checked.data.projects);
  const allowDirectory = scope.allowDirectory === true;
  const bugOwners = new Map<
    number,
    { readonly product: number; readonly project?: number }
  >();
  const executions = new Map<number, number>();
  const tasks = new Map<number, z.output<typeof taskOwner>>();
  let revoked = false;

  function denied(): never {
    throw new BztError("PERMISSION_DENIED", "采集身份无权读取该端点或范围。");
  }
  async function denyWrite(): Promise<never> {
    throw new BztError("PERMISSION_DENIED", "采集身份禁止业务写入。");
  }

  type Request = Parameters<typeof source.http.read>[0];
  type Capture = Parameters<typeof source.http.read>[2];
  function read<T>(request: Request, schema: z.ZodType<T>): Promise<T>;
  function read<T>(
    request: Request,
    schema: z.ZodType<T>,
    capture: Capture,
  ): Promise<{ status: number; body: T }>;
  async function read<T>(
    request: Request,
    schema: z.ZodType<T>,
    capture?: Capture,
  ): Promise<T | { status: number; body: T }> {
    if (revoked) throw new BztError("AUTH_FAILED", "采集会话已结束。");
    if (capture) denied();
    const { pathTemplate, params, query } = request;
    const id =
      pathTemplate === "/api.php/v2/task/view" &&
      typeof query?.taskID === "number"
        ? query.taskID
        : params?.id;
    const verify = (value: T): void => {
      switch (pathTemplate) {
        case "/api.php/v2/executions": {
          const page = executionPage.safeParse(value).data;
          if (!page) denied();
          for (const execution of page.items)
            if (projects.has(execution.project))
              executions.set(execution.id, execution.project);
          break;
        }
        case "/api.php/v1/executions/{id}/tasks": {
          const page = taskPage.safeParse(value).data;
          if (
            !page?.items.every(
              (row) =>
                row.execution === id &&
                (row.project == null ||
                  row.project === executions.get(row.execution)),
            )
          )
            throw new BztError(
              "ZENTAO_SCHEMA_MISMATCH",
              "执行任务列表归属不一致。",
              { reasonCode: "execution_mismatch" },
            );
          for (const row of page.items)
            if (row.product == null || products.has(row.product))
              tasks.set(row.id, row);
          break;
        }
        case "/api.php/v2/task/view":
        case "/api.php/v1/tasks/{id}": {
          const row = taskOwner.safeParse(value).data;
          const previous = id === undefined ? undefined : tasks.get(id);
          if (
            !row ||
            row.id !== id ||
            !previous ||
            row.execution !== previous.execution ||
            (row.project != null &&
              row.project !== executions.get(row.execution))
          )
            throw new BztError(
              "ZENTAO_SCHEMA_MISMATCH",
              "任务详情的执行归属不一致。",
              { reasonCode: "execution_mismatch" },
            );
          if (
            row.product != null &&
            (!products.has(row.product) ||
              (previous.product != null && row.product !== previous.product))
          )
            denied();
          break;
        }
        case "/api.php/v1/products/{id}/bugs": {
          const page = bugPageOwners.safeParse(value).data;
          if (
            !page ||
            !page.items.every(
              (row) => products.has(row.product) && row.product === id,
            )
          )
            throw new BztError(
              "PERMISSION_DENIED",
              "Bug 产品不在已核对范围。",
              { reasonCode: "bug_product_mismatch" },
            );
          for (const row of page.items)
            bugOwners.set(row.id, { product: row.product });
          break;
        }
        case "/api.php/v1/projects/{id}/bugs": {
          const page = bugPageOwners.safeParse(value).data;
          if (
            id === undefined ||
            !page ||
            !page.items.every(
              (row) =>
                products.has(row.product) &&
                row.project === id &&
                projects.has(id),
            )
          )
            throw new BztError(
              "PERMISSION_DENIED",
              "Bug 产品不在已核对范围。",
              { reasonCode: "bug_product_mismatch" },
            );
          for (const row of page.items)
            bugOwners.set(row.id, { product: row.product, project: id });
          break;
        }
        case "/api.php/v1/bugs/{id}": {
          const bug = bugOwner.safeParse(value).data;
          const expected = bug ? bugOwners.get(bug.id) : undefined;
          if (
            !bug ||
            bug.id !== id ||
            !expected ||
            bug.product !== expected.product ||
            (expected.project !== undefined && bug.project !== expected.project)
          )
            throw new BztError(
              "PERMISSION_DENIED",
              "Bug 详情产品归属不一致。",
              { reasonCode: "bug_product_mismatch" },
            );
          break;
        }
        case "/api.php/v2/project/view": {
          const project = projectOwner.safeParse(value).data;
          const linkedProducts = project?.products ?? project?.project.products;
          if (
            project?.project.id !== query?.projectID ||
            !linkedProducts?.every((product) => products.has(product))
          )
            denied();
          break;
        }
      }
    };
    switch (pathTemplate) {
      case "/api.php/v1/user":
        break;
      case "/api.php/v2/users":
      case "/api.php/v1/departments":
        if (!allowDirectory) denied();
        break;
      case "/api.php/v2/executions":
        if (projects.size === 0) denied();
        break;
      case "/api.php/v1/executions/{id}/tasks":
        if (id === undefined || !executions.has(id)) denied();
        break;
      case "/api.php/v2/task/view":
        if (
          typeof query?.taskID !== "number" ||
          request.objectId !== query.taskID
        )
          denied();
        if (id === undefined || !tasks.has(id)) denied();
        break;
      case "/api.php/v1/tasks/{id}":
        if (id === undefined || !tasks.has(id)) denied();
        break;
      case "/api.php/v1/products/{id}/bugs":
        if (id === undefined || !products.has(id)) denied();
        break;
      case "/api.php/v1/projects/{id}/bugs":
        if (id === undefined || !projects.has(id)) denied();
        break;
      case "/api.php/v2/project/view":
        if (
          typeof query?.projectID !== "number" ||
          !projects.has(query.projectID)
        )
          denied();
        break;
      case "/api.php/v1/bugs/{id}":
        if (id === undefined || !bugOwners.has(id)) denied();
        break;
      default:
        denied();
    }
    const value = await source.http.read(
      {
        ...request,
        isAuthorized: () => !revoked && (request.isAuthorized?.() ?? true),
      },
      schema,
    );
    verify(value);
    return value;
  }

  readClients.set(client, {
    read: {
      ...source,
      collector: true,
      collectorProjectAllowed: (project) => projects.has(project),
      collectorProductAllowed: (product) => products.has(product),
      http: { read },
      getProbeSender: denyWrite,
    },
    write: { http: { write: denyWrite } },
    revoke() {
      revoked = true;
      bugOwners.clear();
      executions.clear();
      tasks.clear();
    },
  });
}

export function getReadClient(client: ZentaoReadClient): ReadClientState;
export function getReadClient(
  client: ZentaoReadClient,
  mode: "write",
): WriteClientState;
export function getReadClient(
  client: ZentaoReadClient,
  mode: "read" | "write" = "read",
) {
  const state = readClients.get(client);
  if (!state) throw new BztError("INVALID_INPUT", "禅道只读客户端未初始化。");
  return state[mode];
}
