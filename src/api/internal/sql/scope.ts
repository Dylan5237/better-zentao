import { z } from "zod";
import type { Clock } from "../../../core/clock.ts";
import { BztError } from "../../../core/errors.ts";
import {
  sqlReadBudget,
  type SqlAuthorizationBinding,
  type SqlAuthorizationScope,
  type SqlNativeProof,
  type SqlReadScope,
} from "./types.ts";

const positiveId = z.int().positive();
const safeTimestamp = z.int().nonnegative();
const proofBase = {
  instanceId: z.string().min(1),
  account: z.string().min(1),
  authorizationVersion: z.string().min(1),
  observedAt: safeTimestamp,
};

const authorizationScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("native") }),
  z.strictObject({
    kind: z.literal("self"),
    account: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("products"),
    productIds: z.array(positiveId).max(sqlReadBudget.maxProducts),
    selfOnly: z.boolean(),
  }),
]);

const bindingSchema = z.object({
  instanceId: z.string().min(1),
  account: z.string().min(1),
  role: z.string().min(1),
  operation: z.string().min(1),
  scope: authorizationScopeSchema,
  version: z.string().min(1),
});

const proofBaseSchema = z.strictObject(proofBase);

const objectProofSchema = proofBaseSchema.extend({
  kind: z.literal("object"),
  objectType: z.enum(["product", "productplan"]),
  objectId: positiveId,
  productId: positiveId,
  source: z.enum(["native_detail", "native_list_complete"]),
  complete: z.literal(true),
});

const visibleProductsProofSchema = proofBaseSchema.extend({
  kind: z.literal("range"),
  rangeType: z.literal("visible_products"),
  ids: z.array(positiveId).min(1).max(sqlReadBudget.maxProducts),
  complete: z.literal(true),
});

const visibleExecutionsProofSchema = proofBaseSchema.extend({
  kind: z.literal("range"),
  rangeType: z.literal("visible_executions"),
  executions: z
    .array(
      z.strictObject({
        id: positiveId,
        projectId: positiveId,
      }),
    )
    .min(1)
    .max(sqlReadBudget.maxExecutions),
  complete: z.literal(true),
});

const confirmedStoriesProofSchema = proofBaseSchema.extend({
  kind: z.literal("range"),
  rangeType: z.literal("confirmed_story_ids"),
  stories: z
    .array(
      z.strictObject({
        id: positiveId,
        productId: positiveId,
      }),
    )
    .min(1)
    .max(sqlReadBudget.maxReturnedRows),
  complete: z.literal(true),
});

const proofSchema = z.union([
  objectProofSchema,
  visibleProductsProofSchema,
  visibleExecutionsProofSchema,
  confirmedStoriesProofSchema,
]);

const productListSchema = z
  .array(positiveId)
  .min(1)
  .max(sqlReadBudget.maxProducts);
const branchListSchema = z
  .array(z.int().nonnegative())
  .min(1)
  .max(sqlReadBudget.maxProducts);

function invalidInput(message: string): BztError {
  return new BztError("INVALID_INPUT", message);
}

function scopeDenied(): BztError {
  return new BztError(
    "PERMISSION_DENIED",
    "SQL 读取范围、身份或证明与当前授权不匹配。",
  );
}

function uniqueSorted(values: readonly number[]): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

function parseBinding(value: SqlAuthorizationBinding): {
  readonly binding: SqlAuthorizationBinding;
  readonly scope: SqlAuthorizationScope;
} {
  const parsed = bindingSchema.safeParse(value);
  if (!parsed.success || typeof value.assertCurrent !== "function") {
    throw invalidInput("SQL 读取的授权绑定不合法。");
  }
  return {
    binding: {
      instanceId: parsed.data.instanceId,
      account: parsed.data.account,
      role: parsed.data.role,
      operation: parsed.data.operation,
      scope: parsed.data.scope,
      version: parsed.data.version,
      assertCurrent: value.assertCurrent,
    },
    scope: parsed.data.scope,
  };
}

/**
 * 创建绑定当前请求会话与集中授权的 SQL 读取范围。
 *
 * 身份、实例、授权版本不一致属于终止性错误（PERMISSION_DENIED）；
 * 证明缺失或过期在具体读取时返回 `sql_unavailable`，可回退受保护 API。
 */
export function createSqlReadScope(input: {
  readonly binding: SqlAuthorizationBinding;
  readonly products: readonly number[];
  readonly branches?: readonly number[];
  readonly proofs: readonly SqlNativeProof[];
  readonly deadline: number;
  readonly clock: Clock;
  readonly signal?: AbortSignal;
  readonly revalidate: (signal?: AbortSignal) => Promise<void>;
}): SqlReadScope {
  const { binding, scope } = parseBinding(input.binding);
  if (typeof input.clock !== "function")
    throw invalidInput("SQL 读取必须注入时钟。");
  if (
    !Number.isSafeInteger(input.deadline) ||
    input.deadline <= 0 ||
    input.deadline - input.clock() > sqlReadBudget.maxScopeTtlMs
  )
    throw invalidInput("SQL 读取截止时间不合法或范围过宽。");
  if (typeof input.revalidate !== "function")
    throw invalidInput("SQL 读取必须提供受信任的原生复核回调。");

  const products = productListSchema.safeParse(uniqueSorted(input.products));
  if (!products.success) throw invalidInput("SQL 读取的产品范围不合法。");
  if (scope.kind === "products") {
    const allowed = new Set(scope.productIds);
    if (
      scope.productIds.length === 0 ||
      !products.data.every((product) => allowed.has(product))
    )
      throw scopeDenied();
  }
  if (scope.kind === "self" && scope.account !== binding.account)
    throw scopeDenied();

  let branches: readonly number[] | undefined;
  if (input.branches !== undefined) {
    const parsed = branchListSchema.safeParse(uniqueSorted(input.branches));
    if (!parsed.success) throw invalidInput("SQL 读取的分支范围不合法。");
    branches = Object.freeze(parsed.data);
  }

  const parsedProofs = z.array(proofSchema).max(256).safeParse(input.proofs);
  if (!parsedProofs.success)
    throw invalidInput("SQL 读取的原生证明结构不合法。");

  const proofs = parsedProofs.data.map((proof): SqlNativeProof => {
    if (
      proof.instanceId !== binding.instanceId ||
      proof.account !== binding.account ||
      proof.authorizationVersion !== binding.version
    )
      throw scopeDenied();
    if (proof.kind === "object") {
      if (proof.objectType === "product" && proof.objectId !== proof.productId)
        throw scopeDenied();
      return Object.freeze({ ...proof });
    }
    if (proof.rangeType === "visible_products")
      return Object.freeze({
        ...proof,
        ids: Object.freeze(uniqueSorted(proof.ids)),
      });
    if (proof.rangeType === "confirmed_story_ids") {
      const products = new Map<number, number>();
      for (const entry of proof.stories) {
        const existing = products.get(entry.id);
        if (existing !== undefined && existing !== entry.productId)
          throw scopeDenied();
        products.set(entry.id, entry.productId);
      }
      return Object.freeze({
        ...proof,
        stories: Object.freeze(
          [...products.entries()]
            .sort(([left], [right]) => left - right)
            .map(([id, productId]) => Object.freeze({ id, productId })),
        ),
      });
    }
    const projects = new Map<number, number>();
    for (const entry of proof.executions) {
      const existing = projects.get(entry.id);
      if (existing !== undefined && existing !== entry.projectId)
        throw scopeDenied();
      projects.set(entry.id, entry.projectId);
    }
    return Object.freeze({
      ...proof,
      executions: Object.freeze(
        [...projects.entries()]
          .sort(([left], [right]) => left - right)
          .map(([id, projectId]) => Object.freeze({ id, projectId })),
      ),
    });
  });

  return Object.freeze({
    binding,
    products: Object.freeze(products.data),
    ...(branches === undefined ? {} : { branches }),
    proofs: Object.freeze(proofs),
    deadline: input.deadline,
    clock: input.clock,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    revalidate: input.revalidate,
  });
}

/**
 * 证明只在短时间内代表原生会话当时的结论。未来时间戳视同时钟异常，
 * 一律按过期处理，不用于授权。
 */
export function isProofFresh(proof: SqlNativeProof, now: number): boolean {
  return (
    proof.observedAt <= now + 1000 &&
    now - proof.observedAt <= sqlReadBudget.proofTtlMs
  );
}

export function hasPlanProof(
  scope: SqlReadScope,
  productId: number,
  planId: number,
  now: number,
): boolean {
  return scope.proofs.some(
    (proof) =>
      isProofFresh(proof, now) &&
      proof.kind === "object" &&
      proof.objectType === "productplan" &&
      proof.objectId === planId &&
      proof.productId === productId,
  );
}

export function isProductProven(
  scope: SqlReadScope,
  productId: number,
  now: number,
): boolean {
  return scope.proofs.some((proof) => {
    if (!isProofFresh(proof, now)) return false;
    if (proof.kind === "object")
      return proof.objectType === "product" && proof.objectId === productId;
    return (
      proof.rangeType === "visible_products" && proof.ids.includes(productId)
    );
  });
}

export interface SqlExecutionRange {
  readonly ids: readonly number[];
  readonly projects: ReadonlyMap<number, number>;
}

/**
 * 合并新鲜的原生可见执行证明。执行与项目归属冲突时不返回范围，
 * 由调用方记为不可用，绝不猜测归属。
 */
export function provenExecutionRange(
  scope: SqlReadScope,
  now: number,
): SqlExecutionRange | undefined {
  const projects = new Map<number, number>();
  for (const proof of scope.proofs) {
    if (proof.kind !== "range" || proof.rangeType !== "visible_executions")
      continue;
    if (!isProofFresh(proof, now)) continue;
    for (const { id, projectId } of proof.executions) {
      const existing = projects.get(id);
      if (existing !== undefined && existing !== projectId) return undefined;
      projects.set(id, projectId);
    }
  }
  if (projects.size === 0) return undefined;
  return {
    ids: Object.freeze([...projects.keys()].sort((a, b) => a - b)),
    projects,
  };
}
