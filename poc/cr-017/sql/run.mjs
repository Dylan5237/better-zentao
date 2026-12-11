// CR-017 路线 B 隔离 POC：对合成 MariaDB 10.6.20 运行 SQL provider。
// 先执行 `pnpm build`；凭据来自环境变量，输出只含编号、计数与错误号。
import {
  createMariaDbSqlTransport,
  createSqlBatchReader,
  createSqlReadScope,
  sqlReadBudget,
} from "../../../dist/api/internal/sql/index.js";
import { required, sqlLabConfig } from "./lab-config.mjs";

const config = {
  ...sqlLabConfig(),
  password: required("BZT_CR017_SQL_PASSWORD"),
};

const transport = createMariaDbSqlTransport(config);
const reader = createSqlBatchReader({ transport });

const now = Date.now();
const account = "acct_bzt_a";
const instanceId = "cr017b-isolated";
const authorizationVersion = "synthetic-v1";
const observedAt = now - 1000;
const baseProof = {
  instanceId,
  account,
  authorizationVersion,
  observedAt,
};

function scope(products, proofs, operation = "get_my_work") {
  const planProgress = operation === "get_plan_progress";
  return createSqlReadScope({
    binding: {
      instanceId,
      account,
      role: planProgress ? "PM" : "RD",
      operation,
      scope: planProgress ? { kind: "native" } : { kind: "self", account },
      version: authorizationVersion,
      assertCurrent: () => {},
    },
    products,
    proofs,
    deadline: Date.now() + 3000,
    clock: Date.now,
    // 隔离 POC 的复核空实现；正式接入必须在这里执行原生会话/对象回读。
    revalidate: async () => {},
  });
}

const productsProof = {
  ...baseProof,
  kind: "range",
  rangeType: "visible_products",
  ids: [17001, 17002, 17003, 17004, 17005],
  complete: true,
};
const executionsProof = {
  ...baseProof,
  kind: "range",
  rangeType: "visible_executions",
  executions: [
    { id: 17011, projectId: 17010 },
    { id: 17012, projectId: 17010 },
    { id: 17013, projectId: 17010 },
  ],
  complete: true,
};
const planProof = {
  ...baseProof,
  kind: "object",
  objectType: "productplan",
  objectId: 17101,
  productId: 17001,
  source: "native_detail",
  complete: true,
};
const confirmedStoriesProof = {
  ...baseProof,
  kind: "range",
  rangeType: "confirmed_story_ids",
  stories: [
    { id: 101, productId: 17001 },
    { id: 103, productId: 17001 },
  ],
  complete: true,
};

let failures = 0;
async function report(name, outcome) {
  if (!outcome.ok) {
    console.log(JSON.stringify({ case: name, ok: false, gap: outcome.gap }));
    return;
  }
  try {
    await outcome.verify();
  } catch (error) {
    failures += 1;
    console.log(
      JSON.stringify({
        case: name,
        ok: false,
        verifyError: error?.name ?? "Error",
        code: error?.code ?? null,
      }),
    );
    return;
  }
  console.log(
    JSON.stringify({
      case: name,
      ok: true,
      ids: outcome.items.map(({ id }) => id),
      count: outcome.items.length,
      coverage: outcome.coverage,
    }),
  );
}

const allProofs = [
  productsProof,
  executionsProof,
  planProof,
  confirmedStoriesProof,
];

try {
  await report(
    "plan_stories_all",
    await reader.planStories(scope([17001], allProofs, "get_plan_progress"), {
      productId: 17001,
      planId: 17101,
    }),
  );

  await report(
    "plan_stories_confirmed_ids",
    await reader.planStories(scope([17001], allProofs, "get_plan_progress"), {
      productId: 17001,
      planId: 17101,
      storyIds: [101, 103],
    }),
  );

  await report(
    "assigned_stories_product_17001",
    await reader.assignedStories(scope([17001], allProofs), { account }),
  );

  await report(
    "assigned_tasks",
    await reader.assignedTasks(scope([17001], allProofs), { account }),
  );

  await report(
    "assigned_stories_empty_product",
    await reader.assignedStories(scope([17005], [productsProof]), {
      account,
    }),
  );

  await report(
    "assigned_stories_101_page_limit",
    await reader.assignedStories(scope([17003], [productsProof]), {
      account,
    }),
  );

  await report(
    "assigned_stories_rows_examined",
    await reader.assignedStories(scope([17004], [productsProof]), {
      account,
    }),
  );

  // 驱动级超时：同一连接上由 MariaDB 中止 SLEEP，随后连接仍可读。
  {
    const session = await transport.connect(1000);
    try {
      const started = Date.now();
      let timeoutError = null;
      try {
        await session.query("SELECT SLEEP(2) AS slept", [], 300);
      } catch (error) {
        timeoutError = {
          errno: error?.errno ?? null,
          code: error?.code ?? null,
          elapsedMs: Date.now() - started,
        };
      }
      const alive = await session.query("SELECT 1 AS alive", [], 500);
      console.log(
        JSON.stringify({
          case: "statement_timeout_stops_db_work",
          ok:
            timeoutError?.errno === 1969 &&
            Array.isArray(alive) &&
            alive.length === 1,
          timeoutError,
          sessionStillReadable: alive.length === 1,
          budget: {
            maxStatementTimeMs: sqlReadBudget.maxStatementTimeMs,
            maxRowsExamined: sqlReadBudget.maxRowsExamined,
            maxReturnedRows: sqlReadBudget.maxReturnedRows,
          },
        }),
      );
    } finally {
      await session.close();
    }
  }

  // 会话只读：使用 root 连接，避免把“账号无写权限”误当成会话只读。
  if (process.env.BZT_CR017_SQL_ROOT_PASSWORD) {
    const rootTransport = createMariaDbSqlTransport({
      ...config,
      user: process.env.BZT_CR017_SQL_ROOT_USER ?? "root",
      password: process.env.BZT_CR017_SQL_ROOT_PASSWORD,
    });
    const session = await rootTransport.connect(1000);
    try {
      await session.query("SET SESSION TRANSACTION READ ONLY", [], 500);
      let writeError = null;
      try {
        await session.query(
          "INSERT INTO zt_product (id, deleted) VALUES (99001, '0')",
          [],
          500,
        );
      } catch (error) {
        writeError = { errno: error?.errno ?? null, code: error?.code ?? null };
      }
      console.log(
        JSON.stringify({
          case: "session_read_only_blocks_write",
          ok: writeError !== null,
          writeError,
        }),
      );
    } finally {
      await session.close();
      await rootTransport.close();
    }
  }

  if (failures > 0) process.exitCode = 1;
} finally {
  await transport.close();
}
