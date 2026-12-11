import type {
  BusinessBatchReads,
  NativePlanReadScope,
} from "../../src/api/business-batch-read.ts";
import type { ZentaoReadClient } from "../../src/api/client.ts";
import { readConnectorPlan } from "../../src/api/cr017-connector.ts";
import { BztError } from "../../src/core/errors.ts";
import type { EffectiveAuthorization } from "../../src/services/effective-authorization.ts";

type ConnectorRows = Awaited<ReturnType<typeof readConnectorPlan>>;

export interface VerifiedPlanObjects {
  readonly instanceId: string;
  readonly account: string;
  readonly role: EffectiveAuthorization["role"];
  readonly authorizationVersion: string;
  readonly productId: number;
  readonly planId: number;
  readonly expiresAt: number;
  readonly objects: readonly {
    readonly id: number;
    readonly branch: number;
  }[];
  assertCurrent(): void;
}

function relations(rows: ConnectorRows) {
  return JSON.stringify(
    rows
      .map(({ story, branch }) => [story.id, story.product, branch] as const)
      .sort(([a], [b]) => a - b),
  );
}

/** Isolated route A composition. The existing M2 entry must grant this operation first. */
export function connectorPlanBatches(
  client: ZentaoReadClient,
  authorization: EffectiveAuthorization,
  options: {
    readonly productId: number;
    readonly roundDeadline: number;
    readonly signal?: AbortSignal;
    readonly readProof?: (
      client: ZentaoReadClient,
      selection: { productId: number; planId: number },
      scope: NativePlanReadScope,
    ) => Promise<ConnectorRows | undefined>;
    readonly readSql?: (
      proof: VerifiedPlanObjects,
    ) => Promise<ConnectorRows | undefined>;
  },
): BusinessBatchReads {
  if (
    authorization.operation !== "get_plan_progress" ||
    (authorization.role !== "PM" && authorization.role !== "PJ") ||
    authorization.scope.kind !== "native"
  )
    throw new BztError("PERMISSION_DENIED", "当前职责未获准读取计划进度。");
  const read = async (selection: { productId: number; planId: number }) =>
    (options.readProof ?? readConnectorPlan)(client, selection, {
      account: authorization.account,
      signal: options.signal,
      roundDeadline: options.roundDeadline,
      assertCurrent: authorization.assertCurrent,
    });
  return {
    async planStories(selection) {
      authorization.assertCurrent();
      if (selection.productId !== options.productId) return undefined;
      let rows: ConnectorRows | undefined;
      try {
        rows = await read(selection);
      } catch (error) {
        if (!(error instanceof BztError)) throw error;
        if (
          error.code === "NOT_FOUND" ||
          error.code === "ZENTAO_SCHEMA_MISMATCH" ||
          error.code === "ZENTAO_TIMEOUT" ||
          error.code === "ZENTAO_UNAVAILABLE"
        )
          return undefined;
        throw error;
      }
      if (!rows) return undefined;
      const membership = relations(rows);
      if (options.readSql) {
        const sql = await options.readSql({
          instanceId: authorization.instanceId,
          account: authorization.account,
          role: authorization.role,
          authorizationVersion: authorization.version,
          productId: selection.productId,
          planId: selection.planId,
          expiresAt: options.roundDeadline,
          objects: rows.map(({ story, branch }) => ({ id: story.id, branch })),
          assertCurrent: authorization.assertCurrent,
        });
        authorization.assertCurrent();
        if (!sql || relations(sql) !== membership) return undefined;
        rows = sql;
      }
      return {
        items: rows.map(({ story }) => story),
        async verify() {
          const current = await read(selection);
          if (!current || membership !== relations(current))
            throw new BztError(
              "PERMISSION_DENIED",
              "计划关联已变更，请重新读取。",
            );
          authorization.assertCurrent();
        },
      };
    },
  };
}
