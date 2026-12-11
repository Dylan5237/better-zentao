import { z } from "zod";
import type { PoolConnection } from "mariadb";
import mariadb from "mariadb";
import { createZentaoReadClient } from "../../src/api/client.ts";
import { readConnectorPlan } from "../../src/api/cr017-connector.ts";
import { getCurrentUser } from "../../src/api/org.ts";
import { readNativePlanProof } from "../../src/api/plan.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { zCount } from "../../src/core/dto/common.ts";
import { storyDtoFor } from "../../src/core/dto/story.ts";
import { BztError } from "../../src/core/errors.ts";
import { resolveEffectiveAuthorization } from "../../src/services/effective-authorization.ts";
import { ManagementService } from "../../src/services/management.ts";
import {
  connectorPlanBatches,
  type VerifiedPlanObjects,
} from "./plan-batch.ts";

const productId = 17001;
const planId = 17101;
const month = "2026-11";
const clock = () => Date.UTC(2026, 11, 11, 8);
const routes = ["native", "A", "B", "C"] as const;
type Route = (typeof routes)[number];

const dbSchema = z.strictObject({
  host: z.literal("127.0.0.1"),
  port: z.int().min(1).max(65535),
  user: z.string().min(1),
  password: z.string().min(1),
  database: z.literal("zentao"),
});
const rowSchema = z.array(z.looseObject({ branch: zCount })).max(100);
const rowsReadSchema = z.tuple([z.object({ Value: zCount })]);

async function rowsRead(connection: PoolConnection) {
  const rows = await connection.query<unknown>(
    "SHOW SESSION STATUS LIKE 'Rows_read'",
  );
  return rowsReadSchema.parse(rows)[0].Value;
}

function percentile(values: number[], probability: number) {
  const value = values.sort((a, b) => a - b)[
    Math.ceil(values.length * probability) - 1
  ];
  return Number(value?.toFixed(2));
}

async function main() {
  const base = new URL(z.string().min(1).parse(process.env.CR017_LAB_URL));
  if (base.hostname !== "127.0.0.1" || base.username || base.password)
    throw new Error("需要隔离回环禅道。");
  const token = z.string().min(1).parse(process.env.CR017_LAB_TOKEN);
  const account = z.string().min(1).parse(process.env.CR017_LAB_ACTOR);
  const samples = z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .parse(process.env.CR017_SAMPLES ?? 30);
  const db = dbSchema.parse(JSON.parse(process.env.CR017_LAB_DB ?? ""));
  const pool = mariadb.createPool({
    ...db,
    connectionLimit: 1,
    connectTimeout: 750,
    acquireTimeout: 1_500,
  });
  const authorization = {
    ...resolveEffectiveAuthorization(
      teamConfigSchema.parse({ roles: { PM: [account] } }),
      { instanceId: base.href, account },
      {
        role: "PM",
        operation: "get_plan_progress",
        selection: { kind: "workspace" },
      },
    ),
    version: "cr017-lab-pm",
    assertCurrent() {},
  };
  const config = teamConfigSchema.parse({
    products: {
      [productId]: { name: "隔离公开产品", state: "runtime", projects: [] },
    },
  });
  const storyDto = storyDtoFor(config.timezone);

  async function run(route: Route) {
    const metrics = {
      http: 0,
      connectorMs: 0,
      proofReads: 0,
      proofMs: 0,
      sqlReads: 0,
      sqlMs: 0,
      rowsRead: 0,
    };
    const client = createZentaoReadClient({
      baseUrl: base.href,
      account,
      token,
      clock: Date.now,
      logSink(line) {
        metrics.http++;
        const call = z
          .object({ pathTemplate: z.string(), durationMs: z.number() })
          .safeParse(JSON.parse(line));
        if (call.success && call.data.pathTemplate.endsWith("/bztcr017"))
          metrics.connectorMs += call.data.durationMs;
      },
    });
    const readSql = async (proof: VerifiedPlanObjects) => {
      if (
        proof.instanceId !== authorization.instanceId ||
        proof.account !== account ||
        proof.role !== authorization.role ||
        proof.authorizationVersion !== authorization.version ||
        proof.productId !== productId ||
        proof.planId !== planId
      )
        throw new BztError("PERMISSION_DENIED", "原生证明与 SQL 目标不一致。");
      proof.assertCurrent();
      if (!proof.objects.length) return [];
      if (proof.objects.length > 100) return undefined;
      const connection = await pool.getConnection();
      try {
        await connection.query("SET SESSION TRANSACTION READ ONLY");
        const before = await rowsRead(connection);
        const left = proof.expiresAt - Date.now();
        if (left <= 0) return undefined;
        proof.assertCurrent();
        const filters = proof.objects
          .map(() => "(s.id = ? AND s.branch = ?)")
          .join(" OR ");
        const start = performance.now();
        const data = await connection.query<unknown>(
          {
            sql: `SELECT SQL_NO_CACHE s.id, s.product, s.branch, s.type, s.status, s.parent, s.isParent, s.title, s.category, s.module, s.openedBy, s.assignedTo, s.closedReason, s.deleted
                FROM zt_planstory r JOIN zt_productplan p ON p.id = r.plan AND p.deleted = '0'
                JOIN zt_story s ON s.id = r.story AND s.product = p.product AND s.deleted = '0'
                WHERE r.plan = ? AND p.product = ? AND (${filters}) LIMIT 101 ROWS EXAMINED 2000`,
            timeout: Math.min(1_250, left),
          },
          [
            planId,
            productId,
            ...proof.objects.flatMap(({ id, branch }) => [id, branch]),
          ],
        );
        metrics.sqlReads++;
        metrics.sqlMs += performance.now() - start;
        const warnings = z
          .array(z.unknown())
          .parse(await connection.query<unknown>("SHOW WARNINGS"));
        metrics.rowsRead += (await rowsRead(connection)) - before;
        if (warnings.length || metrics.rowsRead < 0 || metrics.rowsRead > 2_000)
          return undefined;
        const rows = rowSchema.parse(data);
        if (rows.length !== proof.objects.length) return undefined;
        return rows.map((raw) => ({
          branch: raw.branch,
          story: storyDto.parse(raw),
        }));
      } finally {
        await connection.release();
      }
    };
    const readFromNative =
      route === "B" ? readNativePlanProof : readConnectorPlan;
    const batchReads =
      route === "native"
        ? undefined
        : connectorPlanBatches(client, authorization, {
            productId,
            roundDeadline: Date.now() + 5_000,
            readSql: route === "B" || route === "C" ? readSql : undefined,
            async readProof(...args) {
              metrics.proofReads++;
              const at = performance.now();
              try {
                return await readFromNative(...args);
              } finally {
                metrics.proofMs += performance.now() - at;
              }
            },
          });
    const started = performance.now();
    const output = await new ManagementService({
      client,
      baseUrl: base.href,
      config,
      clock,
      batchReads,
    }).getPlanProgress({
      view: "plan",
      product: String(productId),
      plan: String(planId),
      month,
    });
    return { output, metrics, ms: performance.now() - started };
  }

  try {
    const client = createZentaoReadClient({
      baseUrl: base.href,
      account,
      token,
      clock: Date.now,
      logSink: () => {},
    });
    if ((await getCurrentUser(client)).account !== account)
      throw new BztError("PERMISSION_DENIED", "隔离账号与 Token 身份不一致。");
    const cold = {
      native: await run("native"),
      A: await run("A"),
      B: await run("B"),
      C: await run("C"),
    };
    const warm: Record<Route, Awaited<ReturnType<typeof run>>[]> = {
      native: [],
      A: [],
      B: [],
      C: [],
    };
    let equal = 0;
    for (let index = 0; index < samples; index++) {
      const offset = index % routes.length;
      for (const route of [...routes.slice(offset), ...routes.slice(0, offset)])
        warm[route].push(await run(route));
      const native = warm.native[index]?.output;
      if (
        native?.completeness === "complete" &&
        routes.every(
          (route) =>
            JSON.stringify(warm[route][index]?.output) ===
            JSON.stringify(native),
        )
      )
        equal++;
    }
    const usedSql = {
      B: warm.B.filter(({ metrics }) => metrics.sqlReads === 1).length,
      C: warm.C.filter(({ metrics }) => metrics.sqlReads === 1).length,
    };
    const usedProof = warm.A.filter(
      ({ metrics }) => metrics.proofReads === 2,
    ).length;
    console.log(
      JSON.stringify({
        samples,
        equal,
        usedSql,
        usedProof,
        stats:
          cold.native.output.data.view === "plan"
            ? {
                stories: cold.native.output.data.total,
                storyDenominator:
                  cold.native.output.data.storyDeliveryRate.denominator,
                taskDenominator:
                  cold.native.output.data.taskCompletionRate.denominator,
              }
            : undefined,
        routes: Object.fromEntries(
          routes.map((route) => [
            route,
            {
              coldMs: Number(cold[route].ms.toFixed(2)),
              p50Ms: percentile(
                warm[route].map(({ ms }) => ms),
                0.5,
              ),
              p95Ms: percentile(
                warm[route].map(({ ms }) => ms),
                0.95,
              ),
              http: [
                ...new Set(warm[route].map(({ metrics }) => metrics.http)),
              ],
              connectorP50Ms: percentile(
                warm[route].map(({ metrics }) => metrics.connectorMs),
                0.5,
              ),
              proofP50Ms: percentile(
                warm[route].map(({ metrics }) => metrics.proofMs),
                0.5,
              ),
              sqlP50Ms: percentile(
                warm[route].map(({ metrics }) => metrics.sqlMs),
                0.5,
              ),
              sqlP95Ms: percentile(
                warm[route].map(({ metrics }) => metrics.sqlMs),
                0.95,
              ),
              rowsRead: [
                ...new Set(warm[route].map(({ metrics }) => metrics.rowsRead)),
              ],
            },
          ]),
        ),
      }),
    );
    if (
      equal !== samples ||
      usedProof !== samples ||
      usedSql.B !== samples ||
      usedSql.C !== samples
    )
      process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof BztError ? error.code : "隔离计划对照失败。");
  process.exitCode = 1;
}
