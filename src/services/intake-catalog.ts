import { z } from "zod";
import type { TeamConfig } from "../core/config.ts";
import type { ProductPlan } from "../core/dto/plan.ts";
import { BztError } from "../core/errors.ts";
import { formatVersionTag } from "../domain/templates.ts";
import { intakeMonthQuery, type DirectoryService } from "./directory.ts";
import {
  createStoryPolicy,
  portalRolePage,
  type PortalRole,
} from "./portal-policy.ts";
import type { TrackingService } from "./tracking.ts";

/**
 * CR-009 §12 / 能力审计：提需向导的“当前会话受信目录”只读候选接口。
 * - 不新增 MCP 工具；只服务 GUI 在已认证会话内的枚举与搜索。
 * - 产品/模块/计划/人员来自上游目录或团队规范配置；本地 intakeCatalog 不参与授权。
 * - 返回值只含选择与展示所需的最少稳定标识字段；同名人员全部列出，绝不默认挑一人。
 * - 读取失败如实返回 partial/gaps，由前端显示重试；AI 提议复用同一 checkField 校验。
 */

const kind = z.enum([
  "product",
  "module",
  "plan",
  "resolve",
  "person",
  "requirement",
  "story",
  "version",
]);

const text = z.string().trim().min(1);
const positiveId = z.int().positive();

export const intakeCatalogInputSchema = z
  .strictObject({
    kind,
    query: z.string().trim().max(100).optional(),
    product: z.string().trim().max(80).optional(),
    module: z.string().trim().max(200).optional(),
    plan: z.string().trim().min(1).max(200).optional(),
    pairProduct: z
      .string()
      .regex(/^[1-9]\d*$/u)
      .optional(),
    pairModule: z
      .string()
      .regex(/^[1-9]\d*$/u)
      .optional(),
    purpose: z.enum(["maintainer", "assignTo", "feedbackBy"]).optional(),
    mode: z.enum(["standard", "pair", "crossModule", "backfilled"]).optional(),
    limit: z.int().min(1).max(50).optional(),
  })
  .strict();

export type IntakeCatalogInput = z.input<typeof intakeCatalogInputSchema>;
export type IntakeCatalogKind = z.infer<typeof kind>;

const gap = z.strictObject({ source: text, reason: text });

const productItem = z.strictObject({
  kind: z.literal("product"),
  id: positiveId,
  name: z.string(),
  state: z.enum(["design", "runtime", "delivery", "other"]),
});
const moduleItem = z.strictObject({
  kind: z.literal("module"),
  id: positiveId,
  productId: positiveId,
  path: z.string(),
});
const planItem = z.strictObject({
  kind: z.literal("plan"),
  id: positiveId,
  title: z.string(),
  begin: z.string().nullable(),
  end: z.string().nullable(),
  level: z.literal("L3"),
  status: z.string(),
  current: z.boolean(),
});
const personItem = z.strictObject({
  kind: z.literal("person"),
  account: text,
  realname: z.string(),
  ambiguous: z.boolean(),
});
const storyItem = z.strictObject({
  kind: z.enum(["requirement", "story"]),
  id: positiveId,
  title: z.string(),
  productId: positiveId,
  status: z.string(),
});
const versionItem = z.strictObject({
  kind: z.literal("version"),
  value: text,
  source: z.enum(["story", "releaseCalendar"]),
});
const item = z.discriminatedUnion("kind", [
  productItem,
  moduleItem,
  planItem,
  personItem,
  storyItem,
  versionItem,
]);

const resolveData = z.strictObject({
  product: z
    .strictObject({
      id: positiveId,
      name: z.string(),
      state: z.enum(["design", "runtime", "delivery", "other"]),
    })
    .optional(),
  module: moduleItem.omit({ kind: true }).optional(),
  plan: z
    .strictObject({
      id: positiveId,
      title: z.string(),
      begin: z.string(),
      end: z.string(),
    })
    .optional(),
  planState: z.enum(["resolved", "missing"]),
  maintainer: z.string().optional(),
  maintainerSource: z.enum(["self", "designLead", "missing"]),
  receiver: z.string().optional(),
  assignTo: z.string().optional(),
});

const base = { ok: z.literal(true) };
export const intakeCatalogOutputSchema = z.strictObject({
  ...base,
  kind,
  items: z.array(item).default([]),
  resolve: resolveData.optional(),
  versionMode: z.literal("label").optional(),
  completeness: z.enum(["complete", "partial"]),
  gaps: z.array(gap),
  truncated: z.boolean().optional(),
});

export type IntakeCatalogOutput = z.output<typeof intakeCatalogOutputSchema>;
export type IntakeCandidateItem = z.output<typeof item>;

export interface IntakeCatalogOptions {
  readonly directory: Pick<
    DirectoryService,
    | "catalogProducts"
    | "catalogModules"
    | "catalogPlans"
    | "catalogPeople"
    | "catalogVersions"
    | "resolveCatalogContext"
  >;
  readonly tracking: Pick<TrackingService, "queryStories">;
  readonly config: Pick<
    TeamConfig,
    "products" | "modules" | "moduleDefaults" | "teams"
  >;
  readonly role: PortalRole;
  readonly account: string;
  readonly month: string;
}

const numericId = /^[1-9]\d*$/u;

type Page = { gaps: { source: string; reason: string }[]; truncated?: boolean };
function reply(
  kind: IntakeCatalogKind,
  items: IntakeCandidateItem[],
  page: Page,
  limit = items.length,
) {
  return intakeCatalogOutputSchema.parse({
    ok: true,
    kind,
    items: items.slice(0, limit),
    gaps: page.gaps,
    completeness: page.gaps.length ? "partial" : "complete",
    ...(page.truncated || items.length > limit ? { truncated: true } : {}),
    ...(kind === "version" ? { versionMode: "label" } : {}),
  });
}

function requireComplete(page: Page) {
  if (page.gaps.length || page.truncated)
    throw new BztError("ZENTAO_UNAVAILABLE", "目录读取不完整，请重试。", {
      completeness: "partial",
      gaps: page.gaps,
    });
}

export class IntakeCatalogService {
  constructor(private readonly options: IntakeCatalogOptions) {}

  private policy() {
    if (!portalRolePage(this.options.role).actions.includes("create_story"))
      throw new BztError("PERMISSION_DENIED", "当前职责无权读取提需目录。");
    return createStoryPolicy(this.options.role);
  }

  private async product(input?: string) {
    if (!input)
      throw new BztError("INVALID_INPUT", "请先选择归属产品。", {
        field: "product",
      });
    const page = await this.options.directory.catalogProducts();
    requireComplete(page);
    const items = page.items.filter((p) =>
      numericId.test(input) ? String(p.id) === input : p.name === input,
    );
    if (items.length > 1)
      throw new BztError("AMBIGUOUS_ENTITY", "同名产品请按编号选择。", {
        field: "product",
        candidates: items.map(({ id, name }) => ({ id, name })),
      });
    const product = items[0];
    if (!product)
      throw new BztError("NOT_FOUND", "未找到有权访问的产品。", {
        field: "product",
      });
    return product;
  }

  private async module(productId: number, input?: string) {
    if (!input)
      throw new BztError("INVALID_INPUT", "请先选择模块。", {
        field: "module",
      });
    const page = await this.options.directory.catalogModules(productId);
    requireComplete(page);
    const result = page.items.find(
      (row) => row.productId === productId && String(row.id) === input,
    );
    if (!result)
      throw new BztError("NOT_FOUND", "所选模块不属于当前产品。", {
        field: "module",
      });
    return result;
  }

  async candidates(raw: unknown): Promise<IntakeCatalogOutput> {
    const parsed = intakeCatalogInputSchema.safeParse(raw);
    if (!parsed.success)
      throw new BztError("INVALID_INPUT", "提需目录查询参数不合法。");
    const input = parsed.data;
    const policy = this.policy();
    if (input.mode && !policy.modes.includes(input.mode))
      throw new BztError("PERMISSION_DENIED", "当前职责无权使用该提需方式。");
    if (
      (input.kind === "story" && !policy.modes.includes("crossModule")) ||
      (input.kind === "person" &&
        input.purpose &&
        input.purpose !== "feedbackBy" &&
        !policy.canManageAssignment)
    )
      throw new BztError("PERMISSION_DENIED", "当前职责无权选择该对象。");
    try {
      return await this.read(input);
    } catch (error) {
      if (
        error instanceof BztError &&
        [
          "INVALID_INPUT",
          "AMBIGUOUS_ENTITY",
          "PERMISSION_DENIED",
          "AUTH_FAILED",
          "NOT_FOUND",
        ].includes(error.code) &&
        error.details?.completeness !== "partial"
      )
        throw error;
      const issues = gap
        .array()
        .safeParse(error instanceof BztError ? error.details?.gaps : undefined);
      return reply(input.kind, [], {
        gaps:
          issues.success && issues.data.length
            ? issues.data
            : [
                {
                  source: input.kind === "product" ? "products" : input.kind,
                  reason:
                    error instanceof BztError
                      ? error.message
                      : "目录读取失败，请重试。",
                },
              ],
      });
    }
  }

  private async assignmentAccounts(
    productInput?: string,
    moduleInput?: string,
  ) {
    const { account, config } = this.options;
    const product = await this.product(productInput);
    const module = await this.module(product.id, moduleInput);
    const configured = config.modules[`${product.id}:${module.id}`];
    const team = configured?.team ? config.teams[configured.team] : undefined;
    const testLead =
      configured?.testLead ?? config.moduleDefaults[product.id]?.testLead;
    return new Set(
      [
        account,
        module.designLead,
        module.devLead,
        testLead,
        team?.lead,
        ...(team?.members ?? []),
      ].filter((person): person is string => !!person),
    );
  }

  private async read(input: IntakeCatalogInput): Promise<IntakeCatalogOutput> {
    const { directory, config, month, tracking, role, account } = this.options;
    const { kind, query = "", limit = 30 } = input;
    const matches = (id: number, label: string) =>
      !query ||
      String(id) === query ||
      label.toLowerCase().includes(query.toLowerCase());
    if (kind === "product") {
      const page = await directory.catalogProducts();
      return reply(
        kind,
        page.items
          .filter((p) => matches(p.id, p.name))
          .map(({ id, name }) => ({
            kind,
            id,
            name,
            state: config.products[id]?.state ?? "other",
          })),
        page,
        limit,
      );
    }
    if (kind === "person") {
      let allowed: Set<string> | undefined;
      if (input.purpose === "maintainer" || input.purpose === "assignTo") {
        allowed = await this.assignmentAccounts(input.product, input.module);
        if (input.pairProduct || input.pairModule) {
          if (!this.policy().modes.includes("pair"))
            throw new BztError(
              "PERMISSION_DENIED",
              "当前职责无权选择配对模块的人员。",
            );
          const paired = await this.assignmentAccounts(
            input.pairProduct,
            input.pairModule,
          );
          allowed = new Set(
            [...allowed].filter((person) => paired.has(person)),
          );
        }
      } else if (input.product) await this.product(input.product);
      if (!query) return reply(kind, [], { gaps: [] });
      const page = await directory.catalogPeople(query, limit, allowed);
      return reply(
        kind,
        page.items.map(({ account, realname, ambiguous }) => ({
          kind,
          account,
          realname,
          ambiguous,
        })),
        page,
        limit,
      );
    }

    const product = await this.product(input.product);
    if (kind === "module") {
      const page = await directory.catalogModules(product.id);
      return reply(
        kind,
        page.items
          .filter((m) => m.productId === product.id && matches(m.id, m.path))
          .map(({ id, productId, path }) => ({ kind, id, productId, path })),
        page,
        limit,
      );
    }
    if (kind === "version") {
      const page = await directory.catalogVersions(product.id);
      return reply(
        kind,
        page.items
          .filter(
            (row) =>
              !query || row.value.toLowerCase().includes(query.toLowerCase()),
          )
          .map(({ value, source }) => ({ kind, value, source })),
        page,
        limit,
      );
    }
    if (kind === "story" || kind === "requirement") {
      if (!query) return reply(kind, [], { gaps: [] });
      const exactId = numericId.test(query) ? Number(query) : undefined;
      const found = await tracking.queryStories(
        {
          type: kind,
          product: String(product.id),
          limit,
          ...(exactId === undefined ? { keyword: query } : {}),
          ...(role === "FB" ? { role: "raised", who: account } : {}),
        },
        undefined,
        { exactId, ...(role === "FB" ? { subject: account } : {}) },
      );
      const rows = found.data.items.filter(
        (row) =>
          row.product.id === product.id &&
          (exactId === undefined || row.id === exactId),
      );
      return reply(
        kind,
        rows.map((row) => ({
          kind,
          id: row.id,
          title: row.title,
          productId: row.product.id,
          status: row.status,
        })),
        found,
      );
    }
    const module = await this.module(product.id, input.module);
    if (kind === "plan") {
      const page = await directory.catalogPlans(product.id, module.path, month);
      return reply(
        kind,
        page.items
          .filter((p) => matches(p.id, p.title))
          .map((plan) => this.planItem(plan)),
        page,
        limit,
      );
    }
    const resolved = await directory.resolveCatalogContext(
      String(product.id),
      String(module.id),
      input.mode,
      month,
      input.plan,
    );
    const selected = resolved.plan;
    return intakeCatalogOutputSchema.parse({
      ok: true,
      kind,
      items: [],
      completeness: resolved.completeness,
      gaps: resolved.gaps,
      ...(resolved.truncated ? { truncated: true } : {}),
      resolve: {
        product: resolved.product,
        module: { id: module.id, productId: product.id, path: module.path },
        planState: resolved.planState,
        ...(selected
          ? {
              plan: {
                id: selected.id,
                title: selected.title,
                begin: selected.begin,
                end: selected.end,
              },
            }
          : {}),
        maintainer: resolved.maintainer,
        maintainerSource: resolved.maintainerSource,
        receiver: resolved.receiver,
        assignTo: resolved.assignTo,
      },
    });
  }

  private planItem(plan: ProductPlan): IntakeCandidateItem {
    return {
      kind: "plan",
      id: plan.id,
      title: plan.title,
      begin: plan.begin,
      end: plan.end,
      level: "L3",
      status: plan.status,
      current: true,
    };
  }

  /** 人工预检、确认及 AI 建议共用此入口；外部反馈人署名按自由文本处理。 */
  async checkField(
    field: string,
    value: string,
    context: Readonly<Record<string, string>> = {},
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const policy = this.policy();
    const denied = (reason: string) => ({ ok: false, reason }) as const;
    const pair = field.startsWith("pair.");
    if (pair && !policy.modes.includes("pair"))
      return denied("当前职责无权使用配对需求。");
    const entity = pair ? field.slice(5) : field;
    const productInput = pair ? context["pair.product"] : context.product;
    const moduleInput = pair ? context["pair.module"] : context.module;
    try {
      if (entity === "product") {
        if (!numericId.test(value)) return denied("请选择产品编号。");
        await this.product(value);
      } else if (entity === "module" || entity === "plan") {
        if (!productInput || !numericId.test(productInput))
          return denied("请先选择归属产品。");
        const product = await this.product(productInput);
        const module = await this.module(
          product.id,
          entity === "module" ? value : moduleInput,
        );
        if (entity === "plan") {
          if (!numericId.test(value) && !intakeMonthQuery.test(value))
            return denied("请选择 L3 计划或计划月份。");
          const read = await this.options.directory.resolveCatalogContext(
            productInput,
            String(module.id),
            undefined,
            this.options.month,
            value,
          );
          requireComplete(read);
          if (numericId.test(value) && read.plan?.id !== Number(value))
            return denied("所选模块及月份未匹配到该 L3 计划。");
        }
      } else if (
        entity === "maintainer" ||
        entity === "assignTo" ||
        entity === "feedbackBy"
      ) {
        const read = await this.candidates({
          kind: "person",
          purpose: entity,
          query: value,
          product: productInput,
          module: moduleInput,
          ...(context["pair.product"] && context["pair.module"]
            ? {
                pairProduct: context["pair.product"],
                pairModule: context["pair.module"],
              }
            : {}),
        });
        requireComplete({ gaps: read.gaps });
        if (
          !read.items.some(
            (item) => item.kind === "person" && item.account === value,
          )
        )
          return denied("请从目录选择有效账号。");
      } else if (entity === "requirementId" || entity === "derivesFrom") {
        if (!numericId.test(value)) return denied("请选择关联对象编号。");
        const read = await this.candidates({
          kind: entity === "requirementId" ? "requirement" : "story",
          product: productInput,
          query: value,
        });
        requireComplete(read);
        if (
          !read.items.some(
            (item) =>
              (item.kind === "requirement" || item.kind === "story") &&
              item.id === Number(value),
          )
        )
          return denied("关联对象不在当前可选范围。");
      } else if (entity === "version") formatVersionTag(value);
      return { ok: true };
    } catch (error) {
      return denied(
        error instanceof BztError ? error.message : "目录读取失败，请重试。",
      );
    }
  }
}
