import { describe, expect, it, vi } from "vitest";
import { BztError } from "../../src/core/errors.ts";
import {
  createSqlBatchReader,
  createSqlReadScope,
  SqlVerifyError,
  type SqlAuthorizationBinding,
  type SqlNativeProof,
  type SqlReadOutcome,
  type SqlRow,
  type SqlSession,
  type SqlTransport,
} from "../../src/api/internal/sql/index.ts";

const now = 1_700_000_000_000;
const clock = () => now;
const instanceId = "instance-a";
const account = "acct_a";
const authorizationVersion = "rev1:digest";

const requiredColumns: readonly [string, string][] = [
  ["zt_product", "id"],
  ["zt_product", "deleted"],
  ["zt_productplan", "id"],
  ["zt_productplan", "product"],
  ["zt_productplan", "deleted"],
  ["zt_planstory", "plan"],
  ["zt_planstory", "story"],
  ["zt_planstory", "order"],
  ["zt_story", "id"],
  ["zt_story", "product"],
  ["zt_story", "status"],
  ["zt_story", "type"],
  ["zt_story", "parent"],
  ["zt_story", "isParent"],
  ["zt_story", "branch"],
  ["zt_story", "deleted"],
  ["zt_story", "assignedTo"],
  ["zt_story", "vision"],
  ["zt_task", "id"],
  ["zt_task", "execution"],
  ["zt_task", "story"],
  ["zt_task", "status"],
  ["zt_task", "type"],
  ["zt_task", "parent"],
  ["zt_task", "isParent"],
  ["zt_task", "mode"],
  ["zt_task", "deadline"],
  ["zt_task", "deleted"],
  ["zt_task", "vision"],
  ["zt_task", "assignedTo"],
  ["zt_project", "id"],
  ["zt_project", "project"],
  ["zt_project", "deleted"],
  ["zt_project", "vision"],
  ["zt_project", "status"],
];

const defaultColumns = requiredColumns.map(([tableName, columnName]) => ({
  tableName,
  columnName,
}));

const defaultIndexes = [
  {
    tableName: "zt_planstory",
    indexName: "plan_story",
    columnName: "plan",
    seqInIndex: 1,
  },
  {
    tableName: "zt_planstory",
    indexName: "plan_story",
    columnName: "story",
    seqInIndex: 2,
  },
  {
    tableName: "zt_story",
    indexName: "product",
    columnName: "product",
    seqInIndex: 1,
  },
  {
    tableName: "zt_task",
    indexName: "execution",
    columnName: "execution",
    seqInIndex: 1,
  },
];

interface Script {
  readonly version?: { version: string; versionComment: string };
  readonly columns?: readonly Record<string, unknown>[];
  readonly indexes?: readonly Record<string, unknown>[];
  readonly rowsRead?: readonly number[];
  readonly rows?: readonly Record<string, unknown>[];
  readonly warnings?: readonly Record<string, unknown>[];
  readonly errors?: readonly {
    readonly match: (statement: string) => boolean;
    readonly error: unknown;
  }[];
  readonly connectError?: unknown;
  readonly gate?: Promise<void>;
}

class FakeSession implements SqlSession {
  readonly published: {
    statement: string;
    params: readonly (string | number)[];
    timeoutMs: number;
  }[] = [];
  closed = false;
  private rowsReadCall = 0;

  constructor(private readonly script: Script) {}

  async query(
    statement: string,
    params: readonly (string | number)[],
    timeoutMs: number,
  ): Promise<readonly SqlRow[]> {
    this.published.push({ statement, params, timeoutMs });
    const failure = this.script.errors?.find(({ match }) => match(statement));
    if (failure) throw failure.error;
    if (
      this.script.gate !== undefined &&
      statement.includes("SELECT SQL_NO_CACHE")
    )
      await this.script.gate;
    if (statement.startsWith("SET SESSION")) return [];
    if (statement.startsWith("SELECT VERSION"))
      return [
        this.script.version ?? {
          version: "10.6.20-MariaDB-ubu2004",
          versionComment: "mariadb.org binary distribution",
        },
      ];
    if (statement.includes("information_schema.COLUMNS"))
      return this.script.columns ?? defaultColumns;
    if (statement.includes("information_schema.STATISTICS"))
      return this.script.indexes ?? defaultIndexes;
    if (statement.includes("Rows_read")) {
      const values = this.script.rowsRead ?? [10, 15];
      const value = values[this.rowsReadCall] ?? values[values.length - 1] ?? 0;
      this.rowsReadCall += 1;
      return [{ Variable_name: "Rows_read", Value: String(value) }];
    }
    if (statement === "SHOW WARNINGS") return this.script.warnings ?? [];
    if (statement.includes("SELECT SQL_NO_CACHE"))
      return this.script.rows ?? [];
    throw new Error("离线 SQL 测试命中未知语句");
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function fakeTransport(script: Script) {
  const sessions: FakeSession[] = [];
  const connect = vi.fn(async () => {
    if (script.connectError !== undefined) throw script.connectError;
    const session = new FakeSession(script);
    sessions.push(session);
    return session;
  });
  const transport: SqlTransport = { connect };
  return { transport, sessions, connect };
}

function makeBinding(options?: {
  readonly scope?: SqlAuthorizationBinding["scope"];
  readonly account?: string;
  readonly assertCurrent?: () => void;
}): SqlAuthorizationBinding {
  return {
    instanceId,
    account: options?.account ?? account,
    role: "RD",
    operation: "get_my_work",
    scope: options?.scope ?? {
      kind: "self",
      account: options?.account ?? account,
    },
    version: authorizationVersion,
    assertCurrent: options?.assertCurrent ?? vi.fn(),
  };
}

function proofBase() {
  return { instanceId, account, authorizationVersion, observedAt: now - 1000 };
}

function planProof(productId = 10, planId = 17101): SqlNativeProof {
  return {
    ...proofBase(),
    kind: "object",
    objectType: "productplan",
    objectId: planId,
    productId,
    source: "native_detail",
    complete: true,
  };
}

function productProof(productId = 10): SqlNativeProof {
  return {
    ...proofBase(),
    kind: "range",
    rangeType: "visible_products",
    ids: [productId],
    complete: true,
  };
}

function executionProof(
  entries: readonly { id: number; projectId: number }[] = [
    { id: 7, projectId: 70 },
  ],
): SqlNativeProof {
  return {
    ...proofBase(),
    kind: "range",
    rangeType: "visible_executions",
    executions: entries,
    complete: true,
  };
}

function confirmedStoriesProof(
  stories: readonly { id: number; productId: number }[] = [
    { id: 101, productId: 10 },
  ],
): SqlNativeProof {
  return {
    ...proofBase(),
    kind: "range",
    rangeType: "confirmed_story_ids",
    stories,
    complete: true,
  };
}

function makeScope(options?: {
  readonly products?: readonly number[];
  readonly branches?: readonly number[];
  readonly proofs?: readonly SqlNativeProof[];
  readonly binding?: SqlAuthorizationBinding;
  readonly deadline?: number;
  readonly observedAt?: number;
  readonly signal?: AbortSignal;
  readonly revalidate?: () => Promise<void>;
}) {
  const proofs = (
    options?.proofs ?? [productProof(), planProof(), executionProof()]
  ).map((proof) =>
    options?.observedAt === undefined
      ? proof
      : { ...proof, observedAt: options.observedAt },
  );
  return createSqlReadScope({
    binding: options?.binding ?? makeBinding(),
    products: options?.products ?? [10],
    ...(options?.branches === undefined ? {} : { branches: options.branches }),
    proofs,
    deadline: options?.deadline ?? now + 3000,
    clock,
    signal: options?.signal,
    revalidate: options?.revalidate ?? (async () => {}),
  });
}

function readerFor(script: Script) {
  const fake = fakeTransport(script);
  return {
    ...fake,
    reader: createSqlBatchReader({ transport: fake.transport }),
  };
}

function makePlanScope(options?: Parameters<typeof makeScope>[0]) {
  return makeScope({
    ...options,
    binding: {
      ...(options?.binding ?? makeBinding()),
      role: "PM",
      operation: "get_plan_progress",
      scope: { kind: "native" },
    },
  });
}

function expectOk<T>(outcome: SqlReadOutcome<T>) {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error(`expected ok, got ${outcome.gap.code}`);
  return outcome;
}

function expectGap<T>(
  outcome: SqlReadOutcome<T>,
  code: string,
  reason: string,
) {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error("expected gap, got candidates");
  expect(outcome.gap).toMatchObject({ code, reason });
  return outcome.gap;
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

function planRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: "active",
    type: "story",
    parent: "0",
    isParent: "0",
    product: 10,
    branch: 0,
    ...overrides,
  };
}

function storyRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    ...planRow(id),
    assignedTo: account,
    ...overrides,
  };
}

function taskRow(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: "wait",
    type: "devel",
    story: 101,
    parent: "0",
    isParent: "0",
    mode: "single",
    deadline: "2026-12-31",
    execution: 7,
    project: 70,
    product: 10,
    assignedTo: account,
    ...overrides,
  };
}

describe("CR-017 SQL 读取范围与证明", () => {
  it("拒绝与集中授权不一致的账号、产品和证明", () => {
    expect(
      thrownBy(() =>
        makeScope({
          binding: makeBinding({
            scope: {
              kind: "products",
              productIds: [10],
              selfOnly: false,
            },
          }),
          products: [11],
        }),
      ),
    ).toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      thrownBy(() =>
        makeScope({
          proofs: [{ ...planProof(), account: "acct_other" }],
        }),
      ),
    ).toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      thrownBy(() =>
        makeScope({
          proofs: [{ ...planProof(), authorizationVersion: "old" }],
        }),
      ),
    ).toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      thrownBy(() =>
        makeScope({
          proofs: [
            {
              ...proofBase(),
              kind: "object",
              objectType: "product",
              objectId: 11,
              productId: 10,
              source: "native_detail",
              complete: true,
            },
          ],
        }),
      ),
    ).toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("拒绝过宽的截止时间与非法产品列表", () => {
    expect(thrownBy(() => makeScope({ deadline: now + 6000 }))).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(thrownBy(() => makeScope({ products: [] }))).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(thrownBy(() => makeScope({ products: [0] }))).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(
      thrownBy(() =>
        createSqlReadScope({
          binding: makeBinding(),
          products: [10],
          proofs: [planProof()],
          deadline: now + 3000,
          clock,
        } as unknown as Parameters<typeof createSqlReadScope>[0]),
      ),
    ).toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("CR-017 SQL 计划关联候选", () => {
  it("按 planstory 读取白名单字段并绑定计划与产品", async () => {
    const { reader, sessions, connect } = readerFor({
      rows: [planRow(101), planRow(102, { status: "closed", parent: "101,0" })],
      rowsRead: [10, 13],
    });
    const outcome = expectOk(
      await reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
    );
    expect(outcome.items).toEqual([
      {
        id: 101,
        status: "active",
        type: "story",
        parentIds: [],
        isParent: false,
        product: 10,
        branch: 0,
      },
      {
        id: 102,
        status: "closed",
        type: "story",
        parentIds: [101],
        isParent: false,
        product: 10,
        branch: 0,
      },
    ]);
    expect(outcome.coverage).toMatchObject({
      segment: "plan_stories",
      productId: 10,
      planId: 17101,
      metrics: { rowsRead: 3, returned: 2 },
    });
    await outcome.verify();
    expect(connect).toHaveBeenCalledTimes(1);
    const session = sessions[0];
    expect(session?.closed).toBe(true);
    const statements = session?.published.map((entry) => entry.statement);
    expect(statements?.[0]).toBe("SET SESSION TRANSACTION READ ONLY");
    const business = session?.published.find((entry) =>
      entry.statement.includes("SELECT SQL_NO_CACHE"),
    );
    expect(business?.params).toEqual([17101, 10]);
    expect(business?.timeoutMs).toBe(1250);
    expect(business?.statement).toContain("zt_planstory");
    expect(business?.statement).toContain("s.product = p.product");
    expect(business?.statement).toContain("LIMIT 101 ROWS EXAMINED 2000");
    expect(business?.statement).not.toContain("zt_userview");
    expect(business?.statement).not.toContain("17101");
  });

  it("可把计划读取限定在已确认的原生 story IDs", async () => {
    const { reader, sessions } = readerFor({ rows: [planRow(101)] });
    const scope = makePlanScope({
      proofs: [
        productProof(),
        planProof(),
        executionProof(),
        confirmedStoriesProof([{ id: 101, productId: 10 }]),
      ],
    });
    const outcome = expectOk(
      await reader.planStories(scope, {
        productId: 10,
        planId: 17101,
        storyIds: [101, 101],
      }),
    );
    expect(outcome.coverage).toMatchObject({
      segment: "plan_stories",
      storyIds: [101],
    });
    const business = sessions[0]?.published.find((entry) =>
      entry.statement.includes("SELECT SQL_NO_CACHE"),
    );
    expect(business?.params).toEqual([17101, 10, 101]);
    expect(business?.statement).toContain("s.id IN (?)");
  });

  it("story IDs 缺少原生确认或行越界时不交付", async () => {
    const unproven = readerFor({ rows: [planRow(101)] });
    expectGap(
      await unproven.reader.planStories(
        makePlanScope({
          proofs: [productProof(), planProof(), executionProof()],
        }),
        { productId: 10, planId: 17101, storyIds: [101] },
      ),
      "sql_unavailable",
      "missing_proof",
    );
    expect(unproven.connect).not.toHaveBeenCalled();

    const mismatched = readerFor({ rows: [planRow(101)] });
    expectGap(
      await mismatched.reader.planStories(
        makePlanScope({
          proofs: [
            productProof(),
            planProof(),
            executionProof(),
            confirmedStoriesProof([{ id: 101, productId: 11 }]),
          ],
        }),
        { productId: 10, planId: 17101, storyIds: [101] },
      ),
      "sql_unavailable",
      "missing_proof",
    );
    expect(mismatched.connect).not.toHaveBeenCalled();

    const leaked = readerFor({
      rows: [planRow(101), planRow(102)],
    });
    expectGap(
      await leaked.reader.planStories(
        makePlanScope({
          proofs: [
            productProof(),
            planProof(),
            executionProof(),
            confirmedStoriesProof([{ id: 101, productId: 10 }]),
          ],
        }),
        { productId: 10, planId: 17101, storyIds: [101] },
      ),
      "sql_incomplete",
      "row_scope_mismatch",
    );
  });

  it("原生已确认的需求从 SQL 结果消失时，保留缺口", async () => {
    const { reader } = readerFor({ rows: [] });
    const result = await reader.planStories(
      makePlanScope({
        proofs: [
          planProof(),
          confirmedStoriesProof([{ id: 101, productId: 10 }]),
        ],
      }),
      { productId: 10, planId: 17101, storyIds: [101] },
    );
    expectGap(result, "sql_incomplete", "reconciliation_failed");
  });

  it("缺少或过期的计划证明时不连库", async () => {
    const missing = readerFor({ rows: [planRow(101)] });
    const missingOutcome = await missing.reader.planStories(
      makePlanScope({ proofs: [productProof()] }),
      { productId: 10, planId: 17101 },
    );
    expectGap(missingOutcome, "sql_unavailable", "missing_proof");
    expect(missing.connect).not.toHaveBeenCalled();

    const stale = readerFor({ rows: [planRow(101)] });
    const staleOutcome = await stale.reader.planStories(
      makePlanScope({ observedAt: now - 61_000 }),
      { productId: 10, planId: 17101 },
    );
    expectGap(staleOutcome, "sql_unavailable", "stale_proof");
    expect(stale.connect).not.toHaveBeenCalled();
  });

  it("计划外产品与越权账号被拒绝", async () => {
    const { reader, connect } = readerFor({ rows: [planRow(101)] });
    await expect(
      reader.planStories(makePlanScope(), { productId: 11, planId: 17101 }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      reader.assignedStories(makeScope(), { account: "acct_other" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(connect).not.toHaveBeenCalled();
  });

  it("101 行分页哨兵、1931 与超预算都不交付候选", async () => {
    const overPage = readerFor({
      rows: Array.from({ length: 101 }, (_, index) => planRow(1000 + index)),
    });
    expectGap(
      await overPage.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_page_limit",
      "page_limit",
    );

    const rowsExamined = readerFor({
      rows: [planRow(101)],
      warnings: [{ Level: "Warning", Code: 1931, Message: "row limit" }],
    });
    expectGap(
      await rowsExamined.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_rows_examined",
      "rows_examined",
    );

    const budget = readerFor({
      rows: [planRow(101)],
      rowsRead: [10, 2100],
    });
    expectGap(
      await budget.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_rows_examined",
      "rows_examined",
    );

    const unknownWarning = readerFor({
      rows: [planRow(101)],
      warnings: [{ Level: "Warning", Code: 1287, Message: "deprecated" }],
    });
    expectGap(
      await unknownWarning.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_incomplete",
      "unexpected_warning",
    );
  });

  it("行预算计数倒挂按不完整处理", async () => {
    const { reader } = readerFor({
      rows: [planRow(101)],
      rowsRead: [20, 10],
    });
    expectGap(
      await reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_incomplete",
      "reconciliation_failed",
    );
  });
});

describe("CR-017 SQL 本人指派需求候选", () => {
  it("只读范围内按产品与本人账号读取研发需求", async () => {
    const { reader, sessions } = readerFor({ rows: [storyRow(201)] });
    const scope = makeScope({ products: [10] });
    const outcome = expectOk(await reader.assignedStories(scope, { account }));
    expect(outcome.items).toEqual([
      {
        id: 201,
        status: "active",
        type: "story",
        parentIds: [],
        isParent: false,
        product: 10,
        branch: 0,
      },
    ]);
    expect(outcome.coverage).toMatchObject({
      segment: "assigned_stories",
      account,
      assignment: "assignedTo",
      storyType: "story",
      vision: "rnd",
      products: [10],
    });
    const business = sessions[0]?.published.find((entry) =>
      entry.statement.includes("SELECT SQL_NO_CACHE"),
    );
    expect(business?.params).toEqual([10, account]);
    expect(business?.statement).toContain("s.assignedTo = ?");
    expect(business?.statement).toContain("s.type = 'story'");
    expect(business?.statement).toContain("FIND_IN_SET('rnd', s.vision) > 0");
    expect(business?.statement).not.toContain("zt_userview");
    expect(business?.statement).not.toContain("zt_taskteam");
  });

  it("产品无原生证明、行账号或产品不一致时不交付", async () => {
    const unproven = readerFor({ rows: [storyRow(201)] });
    expectGap(
      await unproven.reader.assignedStories(
        makeScope({ proofs: [planProof()], products: [10] }),
        { account },
      ),
      "sql_unavailable",
      "missing_proof",
    );
    expect(unproven.connect).not.toHaveBeenCalled();

    const wrongAccount = readerFor({
      rows: [storyRow(201, { assignedTo: "acct_other" })],
    });
    expectGap(
      await wrongAccount.reader.assignedStories(makeScope(), {
        account,
      }),
      "sql_incomplete",
      "row_scope_mismatch",
    );

    const wrongProduct = readerFor({
      rows: [storyRow(201, { product: 11 })],
    });
    expectGap(
      await wrongProduct.reader.assignedStories(makeScope(), {
        account,
      }),
      "sql_incomplete",
      "row_scope_mismatch",
    );
  });

  it("分支范围是精确集合，越界行整段不交付", async () => {
    const { reader } = readerFor({
      rows: [storyRow(201, { branch: 2 })],
    });
    expectGap(
      await reader.assignedStories(makeScope({ branches: [1] }), { account }),
      "sql_incomplete",
      "row_scope_mismatch",
    );
  });
});

describe("CR-017 SQL 本人直派任务候选", () => {
  it("绑定原生可见执行范围与产品范围", async () => {
    const { reader, sessions } = readerFor({ rows: [taskRow(301)] });
    const scope = makeScope({
      proofs: [productProof(), executionProof([{ id: 7, projectId: 70 }])],
    });
    const outcome = expectOk(await reader.assignedTasks(scope, { account }));
    expect(outcome.items).toEqual([
      {
        id: 301,
        status: "wait",
        type: "devel",
        story: 101,
        parentIds: [],
        isParent: false,
        mode: "single",
        deadline: "2026-12-31",
        execution: 7,
        project: 70,
      },
    ]);
    expect(outcome.coverage).toMatchObject({
      segment: "assigned_tasks",
      assignment: "assignedTo",
      teamStepsIncluded: false,
      storylessIncluded: false,
      products: [10],
      executions: [7],
    });
    const business = sessions[0]?.published.find((entry) =>
      entry.statement.includes("SELECT SQL_NO_CACHE"),
    );
    expect(business?.params).toEqual([7, 10, account]);
    expect(business?.statement).toContain("t.execution IN (?)");
    expect(business?.statement).toContain("s.product IN (?)");
    expect(business?.statement).toContain(
      "t.status NOT IN ('closed', 'cancel')",
    );
    expect(business?.statement).not.toContain("zt_taskteam");
    expect(business?.statement).not.toContain("zt_userview");
  });

  it("缺执行证明、执行归属冲突或行越界都不交付", async () => {
    const noExecutions = readerFor({ rows: [taskRow(301)] });
    expectGap(
      await noExecutions.reader.assignedTasks(
        makeScope({ proofs: [productProof()] }),
        { account },
      ),
      "sql_unavailable",
      "missing_proof",
    );
    expect(noExecutions.connect).not.toHaveBeenCalled();

    const conflict = readerFor({ rows: [taskRow(301)] });
    expectGap(
      await conflict.reader.assignedTasks(
        makeScope({
          proofs: [
            productProof(),
            executionProof([{ id: 7, projectId: 70 }]),
            executionProof([{ id: 7, projectId: 71 }]),
          ],
        }),
        { account },
      ),
      "sql_incomplete",
      "reconciliation_failed",
    );
    expect(conflict.connect).not.toHaveBeenCalled();

    const mismatch = readerFor({
      rows: [taskRow(301, { project: 71 })],
    });
    expectGap(
      await mismatch.reader.assignedTasks(
        makeScope({
          proofs: [productProof(), executionProof()],
        }),
        { account },
      ),
      "sql_incomplete",
      "row_scope_mismatch",
    );

    const closed = readerFor({ rows: [taskRow(301, { status: "closed" })] });
    expectGap(
      await closed.reader.assignedTasks(
        makeScope({
          proofs: [productProof(), executionProof()],
        }),
        { account },
      ),
      "sql_incomplete",
      "row_scope_mismatch",
    );
  });
});

describe("CR-017 SQL 预算、守卫与复核", () => {
  it("结构列或索引缺失时关闭 SQL 路径", async () => {
    const missingColumn = readerFor({
      columns: defaultColumns.filter(
        (column) =>
          !(
            column.tableName === "zt_story" && column.columnName === "isParent"
          ),
      ),
    });
    expectGap(
      await missingColumn.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_schema_mismatch",
      "schema",
    );
    const business = missingColumn.sessions[0]?.published.find((entry) =>
      entry.statement.includes("SELECT SQL_NO_CACHE"),
    );
    expect(business).toBeUndefined();

    const missingIndex = readerFor({
      indexes: defaultIndexes.filter(
        (index) => index.tableName !== "zt_planstory",
      ),
    });
    expectGap(
      await missingIndex.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_schema_mismatch",
      "schema",
    );
  });

  it("数据库版本或结构解码不匹配时关闭 SQL 路径", async () => {
    const oldVersion = readerFor({
      version: {
        version: "10.11.2-MariaDB",
        versionComment: "mariadb.org binary distribution",
      },
    });
    expectGap(
      await oldVersion.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_unavailable",
      "server_version",
    );

    const notMariaDb = readerFor({
      version: {
        version: "10.6.20-MySQL",
        versionComment: "MySQL Community Server",
      },
    });
    expectGap(
      await notMariaDb.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_unavailable",
      "server_version",
    );

    const badSchema = readerFor({
      columns: [{ tableName: "zt_story" }],
    });
    expectGap(
      await badSchema.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_schema_mismatch",
      "schema",
    );
  });

  it("语句超时、锁等待与驱动错误按可恢复缺口映射", async () => {
    const timeout = readerFor({
      errors: [
        {
          match: (statement) => statement.includes("SELECT SQL_NO_CACHE"),
          error: { errno: 1969, code: "ER_STATEMENT_TIMEOUT" },
        },
      ],
    });
    expectGap(
      await timeout.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_timeout",
      "statement_timeout",
    );
    expect(timeout.sessions[0]?.closed).toBe(true);

    const lockWait = readerFor({
      errors: [
        {
          match: (statement) => statement.includes("SELECT SQL_NO_CACHE"),
          error: { errno: 1205 },
        },
      ],
    });
    expectGap(
      await lockWait.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_timeout",
      "lock_wait_timeout",
    );

    const unknown = readerFor({
      errors: [
        {
          match: () => true,
          error: new Error("boom"),
        },
      ],
    });
    expectGap(
      await unknown.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_transport_unavailable",
      "query_failed",
    );
  });

  it("连接失败、过期截止与并发读取都不连第二条连接", async () => {
    const connectFailure = readerFor({
      connectError: { errno: 2002 },
    });
    expectGap(
      await connectFailure.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_transport_unavailable",
      "connection",
    );

    const expired = readerFor({ rows: [planRow(101)] });
    expectGap(
      await expired.reader.planStories(makePlanScope({ deadline: now - 1 }), {
        productId: 10,
        planId: 17101,
      }),
      "sql_timeout",
      "deadline_exceeded",
    );
    expect(expired.connect).not.toHaveBeenCalled();

    const gate = Promise.withResolvers<void>();
    const busy = readerFor({
      rows: [planRow(101)],
      gate: gate.promise,
    });
    const first = busy.reader.planStories(makePlanScope(), {
      productId: 10,
      planId: 17101,
    });
    await vi.waitFor(() => {
      expect(busy.connect).toHaveBeenCalledTimes(1);
    });
    expectGap(
      await busy.reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
      "sql_busy",
      "concurrent_read",
    );
    gate.resolve();
    expectOk(await first);
    expect(busy.connect).toHaveBeenCalledTimes(1);
  });

  it("读取后复核撤权阻断交付，原生超时按可恢复错误处理", async () => {
    const assertCurrent = vi
      .fn<() => void>()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new BztError("AUTH_FAILED", "已撤权");
      });
    const { reader } = readerFor({ rows: [planRow(101)] });
    const outcome = expectOk(
      await reader.planStories(
        makePlanScope({ binding: makeBinding({ assertCurrent }) }),
        { productId: 10, planId: 17101 },
      ),
    );
    await expect(outcome.verify()).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });

    const revalidate = vi
      .fn<() => Promise<void>>(async () => {
        throw new BztError("PERMISSION_DENIED", "原生拒绝");
      })
      .mockResolvedValueOnce(undefined);
    const second = readerFor({ rows: [planRow(101)] });
    const denied = expectOk(
      await second.reader.planStories(makePlanScope({ revalidate }), {
        productId: 10,
        planId: 17101,
      }),
    );
    await expect(denied.verify()).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });

    const unavailable = vi
      .fn<() => Promise<void>>(async () => {
        throw new BztError("ZENTAO_TIMEOUT", "原生超时");
      })
      .mockResolvedValueOnce(undefined);
    const third = readerFor({ rows: [planRow(101)] });
    const recoverable = expectOk(
      await third.reader.planStories(
        makePlanScope({ revalidate: unavailable }),
        {
          productId: 10,
          planId: 17101,
        },
      ),
    );
    await expect(recoverable.verify()).rejects.toBeInstanceOf(SqlVerifyError);
  });

  it("批读不能将本人待办授权转给 PM 计划视图，也不能用计划授权查本人", async () => {
    const { reader, sessions } = readerFor({ rows: [planRow(101)] });
    await expect(
      reader.planStories(makeScope(), { productId: 10, planId: 17101 }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      reader.assignedStories(makePlanScope(), { account }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(sessions).toHaveLength(0);
  });

  it("派发前原生权限已撤销时，只检查连接与结构，不读取业务行", async () => {
    const { reader, sessions } = readerFor({ rows: [planRow(101)] });
    const scope = makePlanScope({
      revalidate: async () => {
        throw new BztError("PERMISSION_DENIED", "授权已变更。");
      },
    });
    await expect(
      reader.planStories(scope, { productId: 10, planId: 17101 }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(
      sessions[0]?.published.some(({ statement }) =>
        statement.includes("SELECT SQL_NO_CACHE"),
      ),
    ).toBe(false);
  });

  it("请求取消后丢弃正在返回的 SQL 候选并释放读取槽位", async () => {
    const gate = Promise.withResolvers<void>();
    const cancel = new AbortController();
    const { reader, sessions } = readerFor({
      rows: [planRow(101)],
      gate: gate.promise,
    });
    const running = reader.planStories(
      makePlanScope({ signal: cancel.signal }),
      {
        productId: 10,
        planId: 17101,
      },
    );
    await vi.waitFor(() =>
      expect(
        sessions[0]?.published.some(({ statement }) =>
          statement.includes("SELECT SQL_NO_CACHE"),
        ),
      ).toBe(true),
    );
    cancel.abort();
    gate.resolve();
    expectGap(await running, "sql_cancelled", "cancelled");
    expect(sessions[0]?.closed).toBe(true);
    expectOk(
      await reader.planStories(makePlanScope(), {
        productId: 10,
        planId: 17101,
      }),
    );
  });

  it("复核截止时间到期后不再交付", async () => {
    let current = now;
    const scope = createSqlReadScope({
      binding: {
        ...makeBinding(),
        role: "PM",
        operation: "get_plan_progress",
        scope: { kind: "native" },
      },
      products: [10],
      proofs: [productProof(), planProof(), executionProof()],
      deadline: now + 1000,
      clock: () => current,
      revalidate: async () => {},
    });
    const { reader } = readerFor({ rows: [planRow(101)] });
    const outcome = expectOk(
      await reader.planStories(scope, {
        productId: 10,
        planId: 17101,
      }),
    );
    current = now + 1000;
    await expect(outcome.verify()).rejects.toMatchObject({
      code: "sql_timeout",
    });
  });
});
