#!/usr/bin/env node
/**
 * CR-017 acceptance + benchmark runner.
 *
 * Fake mode (default) is fully offline and proves semantics with synthetic data.
 * Live mode uses a loopback lab and performs read queries.
 *
 * Usage:
 *   node --experimental-transform-types poc/cr-017/acceptance/runner.ts
 *   node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
 *     --mode live --lab --samples 10
 *   node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
 *     --adapter ./adapter.mjs --expect-service-injection
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exchangeZentaoSessionToken } from "../../../src/api/client.ts";
import { listMyWork } from "../../../src/api/my.ts";
import { listProductStories } from "../../../src/api/story.ts";
import { getCurrentUser } from "../../../src/api/org.ts";
import { createPartitionedReadPool } from "../../../src/core/http-policy.ts";
import { loadSyntheticDataset } from "./dataset.ts";
import { createFakeZentao, type LedgerEntry } from "./fake-zentao.ts";
import { writeReport, type AcceptanceReport, type Measurement, type ProviderComparison, type ScenarioResult } from "./report.ts";
import {
  createDatasetReads,
  createHarnessClient,
  createRequestCounter,
  harnessTeamConfig,
  instrumentReads,
  liveTeamConfig,
  loadAcceptanceAdapter,
  nativeProviderViews,
  runMyWork,
  runPlan,
  canonicalPlanStory,
  canonicalStory,
  canonicalTask,
  type ClientOptions,
  type NativeViews,
} from "./services.ts";
import { defaultScenarios, scenarioById, scenarios, type CheckContext, type HarnessScenario } from "./scenarios.ts";
import { elapsedMs, summarizeTiming } from "./stats.ts";
import { diffSummaries, summarizeMyWork, summarizePlan, type MyWorkSummary, type PlanSummary } from "./summary.ts";
import type { AcceptanceAdapter, BusinessBatchReads } from "./types.ts";

const here = dirname(fileURLToPath(import.meta.url));

const ACCOUNT_EMPLOYEE = "bzt_cr017_employee";
const ACCOUNT_RESTRICTED = "bzt_cr017_restricted";
const ACCOUNT_UNGROUPED = "bzt_cr017_ungrouped";
const LAB_CONTAINER = "bzt-cr017-a-62068c4b";
const LAB_PASSWORD_FILE = "/run/bzt-cr017-fixture-password";

interface Args {
  mode: "fake" | "live";
  scenarios: string[];
  all: boolean;
  adapter?: string;
  expectServiceInjection: boolean;
  samples: number;
  coldSamples: number;
  outDir: string;
  json: boolean;
  liveScenario: string;
  lab: boolean;
  container: string;
  baseUrl?: string;
  account?: string;
  product?: string;
  plan?: string;
  month: string;
  now: string;
  tokenEnv?: string;
  passwordEnv?: string;
  projectIds: number[];
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    mode: "fake",
    scenarios: [],
    all: false,
    expectServiceInjection: false,
    samples: 10,
    coldSamples: 2,
    outDir: resolve(here, "../../../artifacts/cr017-acceptance"),
    json: false,
    liveScenario: "normal",
    lab: false,
    container: LAB_CONTAINER,
    month: "2026-11",
    now: "2026-11-24T04:00:00.000Z",
    projectIds: [17201],
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = () => {
      index += 1;
      const value = argv[index];
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      return value;
    };
    switch (flag) {
      case "--mode":
        args.mode = next() === "live" ? "live" : "fake";
        break;
      case "--scenario":
        args.scenarios.push(...next().split(","));
        break;
      case "--all":
        args.all = true;
        break;
      case "--adapter": {
        const value = next();
        args.adapter = isAbsolute(value) ? value : resolve(process.cwd(), value);
        break;
      }
      case "--expect-service-injection":
        args.expectServiceInjection = true;
        break;
      case "--samples":
        args.samples = Number(next());
        break;
      case "--cold-samples":
        args.coldSamples = Number(next());
        break;
      case "--out":
        args.outDir = resolve(process.cwd(), next());
        break;
      case "--json":
        args.json = true;
        break;
      case "--live-scenario":
        args.liveScenario = next();
        break;
      case "--lab":
        args.lab = true;
        break;
      case "--container":
        args.container = next();
        break;
      case "--base-url":
        args.baseUrl = next();
        break;
      case "--account":
        args.account = next();
        break;
      case "--product":
        args.product = next();
        break;
      case "--plan":
        args.plan = next();
        break;
      case "--month":
        args.month = next();
        break;
      case "--now":
        args.now = next();
        break;
      case "--token-env":
        args.tokenEnv = next();
        break;
      case "--password-env":
        args.passwordEnv = next();
        break;
      case "--project":
        args.projectIds = next()
          .split(",")
          .map((value) => Number(value.trim()))
          .filter((value) => Number.isSafeInteger(value) && value > 0);
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument ${flag}`);
    }
  }
  if (args.expectServiceInjection && !args.adapter)
    throw new Error("--expect-service-injection requires --adapter");
  if (!Number.isSafeInteger(args.samples) || !Number.isSafeInteger(args.coldSamples))
    throw new Error("Sample counts must be integers");
  if (![args.samples, args.coldSamples].every((count) => Number.isSafeInteger(count) && count >= 1 && count <= 50))
    throw new Error("Sample counts must be integers between 1 and 50");
  return args;
}

function printHelp() {
  process.stdout.write(
    [
      "CR-017 acceptance runner",
      "",
      "Fake mode:",
      "  node --experimental-transform-types poc/cr-017/acceptance/runner.ts [--all] [--scenario id] [--json]",
      "",
      "Live mode (loopback isolated lab):",
      "  node --experimental-transform-types poc/cr-017/acceptance/runner.ts --mode live --lab",
      "  --samples 30 --account bzt_cr017_employee --product 17001 --plan 17101 --month 2026-11",
      "  Credentials for an explicit loopback target: --password-env BZT_CR017_PASSWORD or --token-env CR017_LAB_TOKEN",
      "  Token: --token-env BZT_CR017_TOKEN (no password read)",
      "",
      "Candidate read path:",
      "  --adapter <module.mjs> --expect-service-injection",
      "",
      "Adapter module contract:",
      "  export async function create(context) {",
      "    return { name: 'route-b-sql', serviceInjection: true, reads: {",
      "      planStories({productId,planId}) { return {items, verify} | undefined }, ",
      "      assignedTasks(account) { return {items, verify} | undefined },",
      "      assignedStories(account) { return {items, verify} | undefined }",
      "    }, metrics() { return {rowsRead, rowsReturned, requests, source:'live'} } }",
      "  }",
      "  context: {mode, baseUrl, account, productId, planId, month, env}",
      "",
    ].join("\n"),
  );
}

function assertLoopback(baseUrl: string) {
  const url = new URL(baseUrl);
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1";
  if (!loopback || url.username || url.password)
    throw new Error("Live target must be a loopback URL without credentials");
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Live target must be http(s)");
  return baseUrl.replace(/\/+$/u, "");
}

function discoverLabBaseUrl(container: string) {
  const output = execFileSync("docker", ["port", container, "80/tcp"], {
    encoding: "utf8",
  }).trim();
  if (!/^127\.0\.0\.1:\d{2,5}$/u.test(output))
    throw new Error(
      `Lab container ${container} does not expose one loopback port (${output.slice(0, 80)})`,
    );
  return `http://${output}`;
}

function readPassword(args: Args): string {
  if (args.passwordEnv) {
    const value = process.env[args.passwordEnv];
    if (!value) throw new Error(`Environment variable ${args.passwordEnv} is empty`);
    return value;
  }
  if (args.lab) {
    return execFileSync(
      "docker",
      ["exec", args.container, "cat", LAB_PASSWORD_FILE],
      { encoding: "utf8" },
    ).trim();
  }
  throw new Error(
    "Live mode needs --password-env, --token-env, or --lab",
  );
}

async function loginToken(
  baseUrl: string,
  account: string,
  password: string,
): Promise<string> {
  const { token } = await exchangeZentaoSessionToken({
    baseUrl, account, password, clock: Date.now, logSink: () => {},
  });
  return token;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function canonicalFor(kind: "planStories" | "assignedTasks" | "assignedStories", items: readonly unknown[]) {
  if (kind === "planStories") return items.map((item) => canonicalPlanStory(item as never));
  if (kind === "assignedStories") return items.map((item) => canonicalStory(item as never));
  return items.map((item) => canonicalTask(item as never));
}

function compareCanonical(
  native: readonly { id: number }[],
  candidate: readonly { id: number }[],
) {
  const nativeById = new Map(native.map((row) => [row.id, JSON.stringify(row)]));
  const candidateById = new Map(
    candidate.map((row) => [row.id, JSON.stringify(row)]),
  );
  const missing = [...nativeById.keys()].filter((id) => !candidateById.has(id));
  const extra = [...candidateById.keys()].filter((id) => !nativeById.has(id));
  const fieldDiffs = [...nativeById.keys()].filter(
    (id) =>
      candidateById.has(id) && nativeById.get(id) !== candidateById.get(id),
  );
  return {
    equal:
      missing.length === 0 && extra.length === 0 && fieldDiffs.length === 0,
    missing: missing.sort((a, b) => a - b),
    extra: extra.sort((a, b) => a - b),
    fieldDiffs,
  };
}

// A simpler, typed variant used by the runner.
async function measureProvider(
  adapter: AcceptanceAdapter | undefined,
  reads: BusinessBatchReads | undefined,
  options: {
    productId: number;
    planId: number;
    account: string;
    samples: number;
  },
): Promise<{
  comparisons: ProviderComparison[];
  items: {
    planStories: readonly unknown[];
    assignedTasks: readonly unknown[];
    assignedStories: readonly unknown[];
  };
  timings: {
    planStories?: { readMs: number; verifyMs: number; rejected: boolean };
    assignedTasks?: { readMs: number; verifyMs: number; rejected: boolean };
    assignedStories?: { readMs: number; verifyMs: number; rejected: boolean };
  };
}> {
  const comparisons: ProviderComparison[] = [];
  const items = {
    planStories: [] as readonly unknown[],
    assignedTasks: [] as readonly unknown[],
    assignedStories: [] as readonly unknown[],
  };
  const timings: {
    planStories?: { readMs: number; verifyMs: number; rejected: boolean };
    assignedTasks?: { readMs: number; verifyMs: number; rejected: boolean };
    assignedStories?: { readMs: number; verifyMs: number; rejected: boolean };
  } = {};
  if (!reads) return { comparisons, items, timings };
  const kinds = [
    ["planStories", () => reads.planStories!({ productId: options.productId, planId: options.planId })],
    ["assignedTasks", () => reads.assignedTasks!(options.account)],
    ["assignedStories", () => reads.assignedStories!(options.account)],
  ] as const;
  for (const [kind, load] of kinds) {
    if (typeof (reads as Record<string, unknown>)[kind] !== "function") continue;
    let readTotal = 0;
    let verifyTotal = 0;
    let available = true;
    let rejected = false;
    let lastItems: readonly unknown[] = [];
    for (let index = 0; index < options.samples; index++) {
      const started = performance.now();
      const result = await load();
      readTotal += performance.now() - started;
      if (!result) {
        available = false;
        break;
      }
      lastItems = result.items;
      const verifyStarted = performance.now();
      try {
        await result.verify();
      } catch {
        rejected = true;
      }
      verifyTotal += performance.now() - verifyStarted;
    }
    items[kind] = lastItems;
    timings[kind] = {
      readMs: readTotal / Math.max(1, options.samples),
      verifyMs: verifyTotal / Math.max(1, options.samples),
      rejected,
    };
    comparisons.push({
      kind,
      adapterName: adapter?.name ?? "builtin-dataset",
      available,
      equal: false,
      nativeCount: 0,
      candidateCount: lastItems.length,
      missing: [],
      extra: [],
      callMs: Math.round((readTotal / Math.max(1, options.samples)) * 1000) / 1000,
      verifyMs: Math.round((verifyTotal / Math.max(1, options.samples)) * 1000) / 1000,
      verifyRejected: rejected,
    });
  }
  return { comparisons, items, timings };
}

function attachNativeCounts(
  comparisons: ProviderComparison[],
  native: NativeViews,
): ProviderComparison[] {
  return comparisons.map((comparison) => {
    const expected =
      comparison.kind === "planStories"
        ? native.planStories
        : comparison.kind === "assignedTasks"
          ? native.assignedTasks
          : native.assignedStories;
    return {
      ...comparison,
      nativeCount: expected.length,
    };
  });
}

function providerComparisons(
  adapter: AcceptanceAdapter | undefined,
  measured: Awaited<ReturnType<typeof measureProvider>>,
  native: NativeViews,
): ProviderComparison[] {
  return measured.comparisons.map((comparison) => {
    const expected =
      comparison.kind === "planStories"
        ? native.planStories
        : comparison.kind === "assignedTasks"
          ? native.assignedTasks
          : native.assignedStories;
    const candidate = canonicalFor(
      comparison.kind,
      measured.items[comparison.kind],
    );
    if (comparison.kind === "planStories" && native.planError)
      return {
        ...comparison,
        adapterName: adapter?.name ?? "builtin-dataset",
        available: false,
        nativeCount: 0,
        candidateCount: candidate.length,
        note: `Native plan relationship unavailable: ${native.planError}`,
      };
    const compared = compareCanonical(expected, candidate);
    return {
      ...comparison,
      adapterName: adapter?.name ?? "builtin-dataset",
      nativeCount: expected.length,
      candidateCount: candidate.length,
      equal: comparison.available && !comparison.verifyRejected && compared.equal,
      missing: compared.missing,
      extra: compared.extra,
    };
  });
}

function measurementForService(
  label: string,
  timings: readonly number[],
  options: {
    requests?: Readonly<Record<string, number>>;
    totalRequests?: number;
    performanceEvidence: boolean;
    note?: string;
  },
): Measurement {
  return {
    label,
    samples: summarizeTiming(timings),
    ...(options.requests ? { requests: options.requests } : {}),
    ...(options.totalRequests !== undefined
      ? { totalRequests: options.totalRequests }
      : {}),
    performanceEvidence: options.performanceEvidence,
    ...(options.note ? { note: options.note } : {}),
  };
}

interface FakeRunContext {
  readonly scenario: HarnessScenario;
  readonly args: Args;
}

async function queueRevocationProbe(
  scenario: HarnessScenario,
  clock: () => number,
) {
  const gate = deferred<void>();
  const entered = deferred<void>();
  let gateHit = false;
  let revoked = false;
  const fake = createFakeZentao({
    scenario,
    async beforeRespond({ path, phase }) {
      if (phase === "respond" && path === "/api.php/v1/user" && !gateHit) {
        gateHit = true;
        entered.resolve();
        await gate.promise;
      }
    },
  });
  const counter = createRequestCounter(fake.fetch);
  const client = createHarnessClient({
    baseUrl: scenario.dataset.baseUrl,
    account: scenario.account,
    timezone: scenario.dataset.timezone,
    clock,
    fetch: counter.fetch,
    revoked: () => revoked,
    readPool: createPartitionedReadPool({
      perInstanceLimit: 1,
      perUserLimit: 1,
      authReserve: 1,
      maxQueueSize: 4,
    }),
    instanceHash: "synthetic-queue-probe",
    logSink: () => undefined,
  });
  const first = getCurrentUser(client).then(
    () => ({ rejected: false }),
    () => ({ rejected: true }),
  );
  await entered.promise;
  const second = listProductStories(client, 29).then(
    (result) => ({ rejected: false, items: result.items.length }),
    () => ({ rejected: true, items: 0 }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  revoked = true;
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  return {
    firstRejected: firstResult.rejected,
    secondRejected: secondResult.rejected,
    secondDispatched: fake.ledger.some(
      (entry) => entry.path === "/api.php/v1/products/29/stories",
    ),
    secondItems: secondResult.items,
  };
}

async function verifyRejectionProbe(scenario: HarnessScenario) {
  const reads = createDatasetReads({
    scenario,
    verify: async () => {
      throw new Error("AUTH_FAILED: synthetic verify rejection");
    },
  });
  const measured = await measureProvider(undefined, reads, {
    productId: Number(scenario.planInput.product ?? "29"),
    planId: Number(scenario.planInput.plan ?? "21"),
    account: scenario.account,
    samples: 1,
  });
  const rejectedKinds: string[] = [];
  const acceptedKinds: string[] = [];
  for (const comparison of measured.comparisons)
    (comparison.verifyRejected ? rejectedKinds : acceptedKinds).push(
      comparison.kind,
    );
  return { rejectedKinds, acceptedKinds };
}

async function runFakeScenario(context: FakeRunContext): Promise<ScenarioResult> {
  const { scenario, args } = context;
  const gate = deferred<void>();
  const entered = deferred<void>();
  let gateEntered = false;
  let revoked = false;
  let revocationTriggered = false;

  const fake = createFakeZentao({
    scenario,
    beforeRequest({ path, phase }) {
      if (
        scenario.revocation?.when === "dispatch" &&
        phase === "dispatch" &&
        path === scenario.revocation.path &&
        !revocationTriggered
      ) {
        revocationTriggered = true;
        revoked = true;
      }
    },
    async beforeRespond({ path, phase }) {
      if (
        scenario.revocation?.when === "respond" &&
        phase === "respond" &&
        path === scenario.revocation.path &&
        !revocationTriggered
      ) {
        revocationTriggered = true;
        if (scenario.revocation.gated) {
          gateEntered = true;
          entered.resolve();
          await gate.promise;
          revoked = true;
        } else {
          revoked = true;
        }
      }
    },
  });

  const counter = createRequestCounter(fake.fetch);
  const clock = () => Date.parse(scenario.dataset.now);
  const config = harnessTeamConfig(scenario.dataset);
  const account = scenario.account;
  const clientOptions: ClientOptions = {
    baseUrl: scenario.dataset.baseUrl,
    account,
    timezone: scenario.dataset.timezone,
    clock,
    fetch: counter.fetch,
    revoked: () => revoked,
    logSink: () => undefined,
  };
  const client = createHarnessClient(clientOptions);

  // Semantic baseline: one cold run of each real service entry.
  const baselineStarted = performance.now();
  const myWorkRunPromise = runMyWork({
    client,
    config,
    scenario,
    fresh: true,
    clock,
  });
  if (scenario.revocation?.gated) {
    await entered.promise;
    gate.resolve();
  }
  const myWorkRun = await myWorkRunPromise;
  const myWorkMs = elapsedMs(baselineStarted);
  const myWorkLedger = [...fake.ledger];
  const planLedgerStart = fake.ledger.length;
  counter.reset();
  const planStarted = performance.now();
  const planRun = await runPlan({ client, config, scenario, fresh: true, clock });
  const planMs = elapsedMs(planStarted);
  const planLedger = fake.ledger.slice(planLedgerStart);
  const baselineLedger = [...fake.ledger];
  const baselineMyWork = summarizeMyWork(myWorkRun.output);
  const baselinePlan = summarizePlan(planRun.output);
  myWorkRun.store.close();
  planRun.store.close();

  const related: Record<string, unknown> = {};
  if (scenario.id === "my-work-fast") {
    const scanRun = await runMyWork({
      client,
      config,
      scenario: {
        ...scenario,
        myWorkInput: { markSeen: false, since: "2026-11-20T00:00:00.000Z" },
      },
      fresh: true,
      clock,
    });
    related.scanMyWork = summarizeMyWork(scanRun.output);
    scanRun.store.close();
  }
  if (scenario.secondaryPlanInput) {
    const secondaryRun = await runPlan({
      client,
      config,
      scenario: { ...scenario, planInput: scenario.secondaryPlanInput },
      fresh: true,
      clock,
    });
    related.secondaryPlan = summarizePlan(secondaryRun.output);
    secondaryRun.store.close();
  }
  if (scenario.special === "queue-revocation")
    related.queue = await queueRevocationProbe(scenario, clock);
  if (scenario.special === "verify-rejection")
    related.verifyRejection = await verifyRejectionProbe(scenario);

  // Provider-level candidate comparison against native reads.
  counter.reset();
  const adapter = args.adapter
    ? await loadAcceptanceAdapter(args.adapter, {
        mode: "fake",
        baseUrl: scenario.dataset.baseUrl,
        account,
        productId: Number(scenario.planInput.product ?? "29"),
        planId: Number(scenario.planInput.plan ?? "21"),
        month: String(scenario.planInput.month ?? "2026-11"),
        env: process.env,
      })
    : undefined;
  const reads = adapter?.reads ?? createDatasetReads({ scenario });
  const measured = await measureProvider(adapter, reads, {
    productId: Number(scenario.planInput.product ?? "29"),
    planId: Number(scenario.planInput.plan ?? "21"),
    account,
    samples: Math.min(args.samples, 5),
  });
  counter.reset();
  let native: NativeViews | undefined;
  let provider: ProviderComparison[] = [];
  const providerNotApplicable =
    (scenario.faults?.length ?? 0) > 0 || scenario.revocation !== undefined;
  if (providerNotApplicable) {
    provider = measured.comparisons.map((comparison) => ({
      ...comparison,
      adapterName: adapter?.name ?? "builtin-dataset",
      available: false,
      note:
        "authorization negative/revocation scenario; the synthetic dataset provider has no ACL proof, so native set comparison is not applicable",
    }));
  } else
    try {
      const visibleProducts =
        scenario.visibleProducts ??
        scenario.dataset.products.map((row) => Number(row.id));
      native = {
        ...(await nativeProviderViews({
          client,
          productId: Number(scenario.planInput.product ?? "29"),
          planId: Number(scenario.planInput.plan ?? "21"),
          visibleProducts,
        })),
        requests: counter.counts(),
        rowsReturned: counter.rows(),
      };
      provider = providerComparisons(adapter, measured, native);
    } catch (error) {
      provider = measured.comparisons.map((comparison) => ({
        ...comparison,
        adapterName: adapter?.name ?? "builtin-dataset",
        note: `native view failed: ${error instanceof Error ? error.message : String(error)}`,
      }));
    }

  // Service-level injection (only meaningful once the parent lands the seam).
  let candidate: ScenarioResult["candidate"];
  if (adapter) {
    const instrumented = instrumentReads(reads);
    const candidateMyWorkRun = await runMyWork({
      client,
      config,
      scenario,
      fresh: true,
      clock,
      batchReads: instrumented.reads,
    });
    const candidatePlanRun = await runPlan({
      client,
      config,
      scenario,
      fresh: true,
      clock,
      batchReads: instrumented.reads,
    });
    const candidateMyWork = summarizeMyWork(candidateMyWorkRun.output);
    const candidatePlan = summarizePlan(candidatePlanRun.output);
    candidateMyWorkRun.store.close();
    candidatePlanRun.store.close();
    const injectedCalls =
      (instrumented.counters.calls.planStories ?? 0) +
      (instrumented.counters.calls.assignedTasks ?? 0) +
      (instrumented.counters.calls.assignedStories ?? 0);
    const wiring =
      adapter.serviceInjection === true && injectedCalls > 0
        ? "compared"
        : "seam-missing";
    candidate = {
      adapter: adapter.name,
      serviceInjection: wiring,
      myWork: candidateMyWork,
      plan: candidatePlan,
      diffs: [
        ...diffSummaries(baselineMyWork, candidateMyWork),
        ...diffSummaries(baselinePlan, candidatePlan),
      ],
      readCalls: { ...instrumented.counters.calls },
      verifyCalls: { ...instrumented.counters.verifyCalls },
      verifyFailures: instrumented.counters.verifyFailures,
      ...(wiring === "seam-missing"
        ? {
            note:
              adapter.serviceInjection === true
                ? "service seam did not call injected reads (wiring failure)"
                : "service seam not integrated at this commit; provider-level comparison only",
          }
        : {}),
    };
    if (args.expectServiceInjection && wiring !== "compared")
      throw new Error(
        `Adapter ${adapter.name} declares service injection but the services did not call the reads`,
      );
    if (args.expectServiceInjection && candidate.diffs.length > 0)
      throw new Error(
        `Injected service output differs from native baseline: ${JSON.stringify(candidate.diffs).slice(0, 500)}`,
      );
  } else {
    candidate = {
      adapter: "none",
      serviceInjection: "not-attempted",
      diffs: [],
      readCalls: {},
      verifyCalls: {},
      verifyFailures: 0,
      note:
        "no --adapter supplied; candidate service comparison waits for the parent integration",
    };
  }

  // Cold/warm service measurements (skipped for revocation scenarios).
  const measurements: Measurement[] = [];
  measurements.push(
    measurementForService("service.getMyWork.cold", [myWorkMs], {
      requests: myWorkLedger.reduce<Record<string, number>>((counts, entry) => {
        const key = entry.path.replace(/\/(?:\d+)(?=\/|$)/gu, "/{id}");
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {}),
      totalRequests: myWorkLedger.length,
      performanceEvidence: false,
      note: "synthetic fake; request counts are semantic evidence, timings are not",
    }),
    measurementForService("service.getPlanProgress.cold", [planMs], {
      requests: planLedger.reduce<Record<string, number>>((counts, entry) => {
        const key = entry.path.replace(/\/(?:\d+)(?=\/|$)/gu, "/{id}");
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {}),
      totalRequests: planLedger.length,
      performanceEvidence: false,
      note: "synthetic fake; timings are not performance evidence",
    }),
  );
  if (!scenario.revocation) {
    const warmMyWork: number[] = [];
    const warmPlan: number[] = [];
    let lastWarmCounts: Record<string, number> = {};
    let lastWarmTotal = 0;
    let lastWarmPlanCounts: Record<string, number> = {};
    let lastWarmPlanTotal = 0;
    for (let index = 0; index < args.samples; index++) {
      counter.reset();
      const started = performance.now();
      const run = await runMyWork({ client, config, scenario, fresh: true, clock });
      warmMyWork.push(performance.now() - started);
      run.store.close();
      lastWarmCounts = counter.counts();
      lastWarmTotal = counter.total();
      counter.reset();
      const planStartedAt = performance.now();
      const plan = await runPlan({ client, config, scenario, fresh: true, clock });
      warmPlan.push(performance.now() - planStartedAt);
      plan.store.close();
      lastWarmPlanCounts = counter.counts();
      lastWarmPlanTotal = counter.total();
    }
    measurements.push(
      measurementForService("service.getMyWork.warm", warmMyWork, {
        requests: lastWarmCounts,
        totalRequests: lastWarmTotal,
        performanceEvidence: false,
        note: "synthetic fake; warm = reused client/token, fresh store",
      }),
      measurementForService("service.getPlanProgress.warm", warmPlan, {
        requests: lastWarmPlanCounts,
        totalRequests: lastWarmPlanTotal,
        performanceEvidence: false,
        note: "synthetic fake; warm = reused client/token, fresh store",
      }),
    );
    for (const [kind, timing] of Object.entries(measured.timings)) {
      if (!timing) continue;
      measurements.push({
        label: `candidate.${kind}`,
        samples: summarizeTiming([timing.readMs]),
        performanceEvidence: false,
        note: "synthetic dataset provider; not performance evidence",
      });
      measurements.push({
        label: `authorization.${kind}`,
        samples: summarizeTiming([timing.verifyMs]),
        performanceEvidence: false,
        note: "synthetic no-op verify; not performance evidence",
      });
    }
  }

  const checks = scenario.verify({
    evidence: "synthetic-fake",
    myWork: baselineMyWork,
    plan: baselinePlan,
    ledger: baselineLedger,
    related,
  });
  const gaps = [
    ...baselineMyWork.gaps.map((gap) => ({ ...gap })),
    ...baselinePlan.gaps.map((gap) => ({ ...gap })),
  ];
  if (adapter && args.expectServiceInjection && candidate?.serviceInjection === "compared") {
    const wiringCheck = {
      id: "service-injection",
      ac: "CR-017",
      description: "注入读取路径驱动真实服务且输出一致",
      assertion: "synthetic-fake" as const,
      status: candidate.diffs.length === 0 ? ("pass" as const) : ("fail" as const),
      ...(candidate.diffs.length
        ? { detail: JSON.stringify(candidate.diffs).slice(0, 400) }
        : {}),
    };
    (checks as unknown as CheckOutcomeArray).push(wiringCheck);
  }

  return {
    id: scenario.id,
    title: scenario.title,
    account,
    checks,
    baseline: { myWork: baselineMyWork, plan: baselinePlan },
    ...(candidate ? { candidate } : {}),
    provider,
    measurements,
    gaps,
  };
}

type CheckOutcomeArray = {
  id: string;
  ac: string;
  description: string;
  assertion: "synthetic-fake" | "live-native";
  status: "pass" | "fail" | "gap" | "skip";
  detail?: string;
}[];

function commitHash() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: here,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

async function runFake(args: Args): Promise<AcceptanceReport> {
  const selected = args.all
    ? [...scenarios]
    : args.scenarios.length
      ? args.scenarios.map((id) => {
          const scenario = scenarioById(id);
          if (!scenario) throw new Error(`Unknown scenario ${id}`);
          return scenario;
        })
      : defaultScenarios();
  const results: ScenarioResult[] = [];
  for (const scenario of selected)
    results.push(await runFakeScenario({ scenario, args }));
  const gaps = results.flatMap((result) =>
    result.gaps.map((gap) => ({ source: `${result.id}:${gap.source}`, reason: gap.reason })),
  );
  if (results.some((result) => result.candidate?.serviceInjection === "seam-missing"))
    gaps.push({
      source: "service-seam",
      reason:
        "TrackingService/ManagementService do not consume BusinessBatchReads at this commit; provider-level comparison only",
    });
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    commit: commitHash(),
    mode: "fake",
    target: {
      baseUrl: "synthetic",
      account: "multiple",
      productId: null,
      planId: null,
      month: "2026-11",
    },
    performanceEvidence: false,
    samples: args.samples,
    scenarios: results,
    gaps,
    notes: [
      "Fake mode uses only synthetic fixtures under poc/cr-017/acceptance/fixtures.",
      "Timings from the in-memory fake are recorded but are not performance evidence.",
      "A provider that declares service injection must be called by the service under test.",
    ],
  };
}

// ---------------------------------------------------------------------------
// Live mode
// ---------------------------------------------------------------------------

function errorInfo(error: unknown) {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      ...(typeof code === "string" ? { code } : {}),
      message: error.message,
    };
  }
  return { message: String(error) };
}

function rejectedMyWork(error: unknown): MyWorkSummary {
  return {
    groups: {
      new: [],
      "action.overdue": [],
      "action.dueToday": [],
      "action.dueSoon": [],
      "action.unscheduled": [],
      "action.toReceive": [],
      "action.toReview": [],
      waiting_ready: [],
      maintained: [],
      raised: [],
      "can_start.tests": [],
      "can_start.upcomingTests": [],
      "can_start.acceptDeliver": [],
    },
    counts: {
      new: 0,
      "action.overdue": 0,
      "action.dueToday": 0,
      "action.dueSoon": 0,
      "action.unscheduled": 0,
      "action.toReceive": 0,
      "action.toReview": 0,
      waiting_ready: 0,
      maintained: 0,
      raised: 0,
      "can_start.tests": 0,
      "can_start.upcomingTests": 0,
      "can_start.acceptDeliver": 0,
    },
    parentRisks: [],
    completeness: "partial",
    gaps: [{ source: "service", reason: errorInfo(error).message }],
    inferenceFields: [],
  };
}

function rejectedPlan(error: unknown): PlanSummary {
  return {
    total: 0,
    counts: {
      completed: 0,
      inProgress: 0,
      toReceive: 0,
      notReady: 0,
      cancelled: 0,
      unknown: 0,
    },
    storyDeliveryRate: { numerator: 0, denominator: 0, rate: null },
    taskCompletionRate: { numerator: 0, denominator: 0, rate: null },
    groups: [],
    planIds: [],
    completeness: "partial",
    gaps: [{ source: "service", reason: errorInfo(error).message }],
    inferenceFields: [],
  };
}

async function timedMyWork(
  options: Parameters<typeof runMyWork>[0],
): Promise<{ ms: number; summary: MyWorkSummary; error?: ReturnType<typeof errorInfo> }> {
  const started = performance.now();
  try {
    const run = await runMyWork(options);
    run.store.close();
    return { ms: performance.now() - started, summary: summarizeMyWork(run.output) };
  } catch (error) {
    return {
      ms: performance.now() - started,
      summary: rejectedMyWork(error),
      error: errorInfo(error),
    };
  }
}

async function timedPlan(
  options: Parameters<typeof runPlan>[0],
): Promise<{ ms: number; summary: PlanSummary; error?: ReturnType<typeof errorInfo> }> {
  const started = performance.now();
  try {
    const run = await runPlan(options);
    run.store.close();
    return { ms: performance.now() - started, summary: summarizePlan(run.output) };
  } catch (error) {
    return {
      ms: performance.now() - started,
      summary: rejectedPlan(error),
      error: errorInfo(error),
    };
  }
}

function liveDatasetShell(baseUrl: string, now: string) {
  return {
    version: 1 as const,
    label: "cr-017-live-shell",
    now,
    baseUrl,
    timezone: "Asia/Shanghai",
    defaultAccount: ACCOUNT_EMPLOYEE,
    users: [],
    products: [],
    executions: [],
    plans: [],
    planStories: {},
    stories: [],
    tasks: [],
    bugs: [],
  };
}

async function runLive(args: Args): Promise<AcceptanceReport> {
  const discovered = args.lab
    ? discoverLabBaseUrl(args.container)
    : args.baseUrl;
  if (!discovered) throw new Error("Live mode needs --base-url or --lab");
  const baseUrl = assertLoopback(discovered);
  const account =
    args.account ??
    (args.liveScenario === "private" || args.liveScenario === "restricted"
      ? ACCOUNT_RESTRICTED
      : args.liveScenario === "ungrouped"
        ? ACCOUNT_UNGROUPED
        : ACCOUNT_EMPLOYEE);
  const productRef = args.product ?? "17001";
  const planRef =
    args.plan ??
    (account === ACCOUNT_RESTRICTED ? "17102" : "17101");
  const month = args.month;

  let token: string | undefined;
  if (args.tokenEnv) {
    token = process.env[args.tokenEnv];
    if (!token) throw new Error(`Environment variable ${args.tokenEnv} is empty`);
  } else {
    token = await loginToken(baseUrl, account, readPassword(args));
  }

  const clock = () => Date.parse(args.now);
  const counter = createRequestCounter(fetch);
  const client = createHarnessClient({
    baseUrl,
    account,
    timezone: "Asia/Shanghai",
    clock,
    token,
    fetch: counter.fetch,
    logSink: () => undefined,
  });
  const config = liveTeamConfig([
    { id: 17001, name: "Synthetic open", projects: args.projectIds },
    { id: 17002, name: "Synthetic private", projects: args.projectIds },
  ]);
  const scenario = {
    id: `live-${args.liveScenario}`,
    title: `Live isolated lab: ${args.liveScenario}`,
    account,
    dataset: liveDatasetShell(baseUrl, args.now),
    myWorkInput:
      args.liveScenario === "pagination"
        ? { groups: ["action"], markSeen: false, since: "2026-11-01T00:00:00.000Z" }
        : { markSeen: false, since: "2026-11-01T00:00:00.000Z" },
    planInput: {
      view: "plan",
      product: productRef,
      plan: planRef,
      month,
    },
    checks: [],
    verify: () => [],
  } as HarnessScenario;

  const coldMyWork: number[] = [];
  const coldPlan: number[] = [];
  const warmMyWork: number[] = [];
  const warmPlan: number[] = [];
  let baselineMyWork: MyWorkSummary | undefined;
  let baselinePlan: PlanSummary | undefined;
  let myWorkCounts: Record<string, number> = {};
  let myWorkTotal = 0;
  let planCounts: Record<string, number> = {};
  let planTotal = 0;

  let serviceError: ReturnType<typeof errorInfo> | undefined;

  for (let index = 0; index < args.coldSamples; index++) {
    const coldClient = createHarnessClient({
      baseUrl,
      account,
      timezone: "Asia/Shanghai",
      clock,
      token,
      fetch: counter.fetch,
      logSink: () => undefined,
    });
    counter.reset();
    const coldWork = await timedMyWork({
      client: coldClient,
      config,
      scenario,
      fresh: true,
      clock,
    });
    coldMyWork.push(coldWork.ms);
    myWorkCounts = counter.counts();
    myWorkTotal = counter.total();
    counter.reset();
    const coldPlanRun = await timedPlan({
      client: coldClient,
      config,
      scenario,
      fresh: true,
      clock,
    });
    coldPlan.push(coldPlanRun.ms);
    planCounts = counter.counts();
    planTotal = counter.total();
    baselineMyWork ??= coldWork.summary;
    baselinePlan ??= coldPlanRun.summary;
    serviceError ??= coldPlanRun.error ?? coldWork.error;
  }
  for (let index = 0; index < args.samples; index++) {
    counter.reset();
    const warmWork = await timedMyWork({
      client,
      config,
      scenario,
      fresh: true,
      clock,
    });
    warmMyWork.push(warmWork.ms);
    myWorkCounts = counter.counts();
    myWorkTotal = counter.total();
    counter.reset();
    const warmPlanRun = await timedPlan({
      client,
      config,
      scenario,
      fresh: true,
      clock,
    });
    warmPlan.push(warmPlanRun.ms);
    planCounts = counter.counts();
    planTotal = counter.total();
    baselineMyWork ??= warmWork.summary;
    baselinePlan ??= warmPlanRun.summary;
    serviceError ??= warmPlanRun.error ?? warmWork.error;
  }
  if (!baselineMyWork || !baselinePlan)
    throw new Error("Live baseline produced no output");

  // Focused pagination evidence: product story pages at 100/101.
  const liveChecks: CheckOutcomeArray = [];
  if (args.liveScenario === "pagination") {
    counter.reset();
    const stories = await listProductStories(client, Number(productRef));
    const page2 = counter
      .counts()
      ["/api.php/v1/products/{id}/stories"] ?? 0;
    liveChecks.push({
      id: "live-pagination",
      ac: "AC-60",
      description: "产品需求列表 100/101 分页完整",
      assertion: "live-native",
      status: stories.truncated ? "fail" : "pass",
      detail: `items=${stories.items.length} requests=${page2}`,
    });
  }
  const negativeScenario = ["private", "ungrouped", "restricted"].includes(
    args.liveScenario,
  );
  const expectedRejection = ["NOT_FOUND", "PERMISSION_DENIED", "AUTH_FAILED"];
  if (serviceError) {
    liveChecks.push({
      id: "live-service-rejection",
      ac: "AC-26",
      description: negativeScenario
        ? "无权/私有目标被原生拒绝或标记缺口"
        : "正常目标服务读取无错误",
      assertion: "live-native",
      status:
        negativeScenario &&
        serviceError.code !== undefined &&
        expectedRejection.includes(serviceError.code)
          ? "pass"
          : "fail",
      detail: JSON.stringify(serviceError),
    });
  } else if (negativeScenario) {
    liveChecks.push({
      id: "live-service-rejection",
      ac: "AC-26",
      description: "无权/私有目标被原生拒绝或标记缺口",
      assertion: "live-native",
      status:
        baselinePlan.completeness === "partial" &&
        baselinePlan.gaps.length > 0
          ? "pass"
          : "fail",
      detail: `plan completeness=${baselinePlan.completeness} gaps=${baselinePlan.gaps.length}`,
    });
  }
  liveChecks.push({
    id: "live-plan-completeness",
    ac: "AC-60",
    description: "原生计划视图与待办基线的完整性",
    assertion: "live-native",
    status:
      baselinePlan.completeness === "complete" || negativeScenario
        ? "pass"
        : "gap",
    detail:
      baselinePlan.completeness === "complete"
        ? `total=${baselinePlan.total}`
        : `${baselinePlan.completeness}: ${JSON.stringify(baselinePlan.gaps).slice(0, 240)}; at 3d43639f getPlanDetail rejects the lab module menu ['/'] — integrate main 36d3c7ce listPlanStories before live plan-leg A/B`,
  });

  // Provider comparison and optional service injection.
  let provider: ProviderComparison[] = [];
  const measurements: Measurement[] = [
    measurementForService("service.getMyWork.cold", coldMyWork, {
      requests: myWorkCounts,
      totalRequests: myWorkTotal,
      performanceEvidence: true,
      note: `cold = new client/token reuse; samples=${coldMyWork.length}`,
    }),
    measurementForService("service.getPlanProgress.cold", coldPlan, {
      requests: planCounts,
      totalRequests: planTotal,
      performanceEvidence: true,
      note: `cold samples=${coldPlan.length}`,
    }),
    measurementForService("service.getMyWork.warm", warmMyWork, {
      requests: myWorkCounts,
      totalRequests: myWorkTotal,
      performanceEvidence: true,
      note:
        warmMyWork.length >= 30
          ? "warm = reused client, fresh store"
          : "warm = reused client, fresh store; n<30 so P95 is indicative only",
    }),
    measurementForService("service.getPlanProgress.warm", warmPlan, {
      requests: planCounts,
      totalRequests: planTotal,
      performanceEvidence: true,
      note:
        warmPlan.length >= 30
          ? "warm = reused client, fresh store"
          : "warm = reused client, fresh store; n<30 so P95 is indicative only",
    }),
  ];

  let candidate: ScenarioResult["candidate"];
  let adapter: AcceptanceAdapter | undefined;
  if (args.adapter) {
    adapter = await loadAcceptanceAdapter(args.adapter, {
      mode: "live",
      baseUrl,
      account,
      productId: Number(productRef),
      planId: Number(planRef),
      month,
      env: { ...process.env, CR017_LAB_TOKEN: token },
    });
    const reads = adapter.reads;
    if (reads) {
      const measured = await measureProvider(adapter, reads, {
        productId: Number(productRef),
        planId: Number(planRef),
        account,
        samples: args.samples,
      });
      const metricsBefore = adapter.metrics?.();
      let native: NativeViews | undefined;
      try {
        native = {
          ...(await nativeProviderViews({
            client,
            productId: Number(productRef),
            planId: Number(planRef),
            visibleProducts: [Number(productRef)],
            includePersonal: Boolean(reads.assignedTasks || reads.assignedStories),
          })),
          requests: {},
          rowsReturned: 0,
        };
        provider = providerComparisons(adapter, measured, native);
      } catch (error) {
        provider = measured.comparisons.map((comparison) => ({
          ...comparison,
          adapterName: adapter?.name ?? "adapter",
          note: `native view failed: ${error instanceof Error ? error.message : String(error)}`,
        }));
      }
      const metricsAfter = adapter.metrics?.();
      for (const [kind, timing] of Object.entries(measured.timings)) {
        if (!timing) continue;
        measurements.push({
          label: `candidate.${kind}`,
          samples: summarizeTiming([timing.readMs]),
          rowsRead:
            metricsAfter?.rowsRead != null && metricsBefore?.rowsRead != null
              ? metricsAfter.rowsRead - metricsBefore.rowsRead
              : (metricsAfter?.rowsRead ?? null),
          rowsReturned: metricsAfter?.rowsReturned,
          providerRequests: metricsAfter?.requests,
          performanceEvidence: metricsAfter?.source === "live",
          note: metricsAfter?.note,
        });
        measurements.push({
          label: `authorization.${kind}`,
          samples: summarizeTiming([timing.verifyMs]),
          performanceEvidence: metricsAfter?.source === "live",
          note: "verify() timing; includes native revalidation",
        });
      }
      const instrumented = instrumentReads(reads);
      const candidateMyWorkRun = await runMyWork({
        client,
        config,
        scenario,
        fresh: true,
        clock,
        batchReads: instrumented.reads,
      });
      const candidatePlanRun = await runPlan({
        client,
        config,
        scenario,
        fresh: true,
        clock,
        batchReads: instrumented.reads,
      });
      const injectedCalls =
        (instrumented.counters.calls.planStories ?? 0) +
        (instrumented.counters.calls.assignedTasks ?? 0) +
        (instrumented.counters.calls.assignedStories ?? 0);
      candidate = {
        adapter: adapter.name,
        serviceInjection:
          adapter.serviceInjection === true && injectedCalls > 0
            ? "compared"
            : "seam-missing",
        myWork: summarizeMyWork(candidateMyWorkRun.output),
        plan: summarizePlan(candidatePlanRun.output),
        diffs: [],
        readCalls: { ...instrumented.counters.calls },
        verifyCalls: { ...instrumented.counters.verifyCalls },
        verifyFailures: instrumented.counters.verifyFailures,
        note:
          adapter.serviceInjection === true
            ? undefined
            : "adapter does not declare serviceInjection; provider-level comparison only",
      };
      candidate.diffs = [
        ...diffSummaries(baselineMyWork, candidate.myWork),
        ...diffSummaries(baselinePlan, candidate.plan),
      ];
      candidateMyWorkRun.store.close();
      candidatePlanRun.store.close();
      if (args.expectServiceInjection && candidate.serviceInjection !== "compared")
        throw new Error("Service seam did not consume injected reads");
    }
  } else {
    candidate = {
      adapter: "none",
      serviceInjection: "not-attempted",
      diffs: [],
      readCalls: {},
      verifyCalls: {},
      verifyFailures: 0,
      note: "no --adapter; supply Route A/B adapter for A/B comparison",
    };
  }

  const result: ScenarioResult = {
    id: scenario.id,
    title: scenario.title,
    account,
    checks: liveChecks,
    baseline: { myWork: baselineMyWork, plan: baselinePlan },
    ...(candidate ? { candidate } : {}),
    provider,
    measurements,
    gaps: [
      ...baselineMyWork.gaps.map((gap) => ({ ...gap })),
      ...baselinePlan.gaps.map((gap) => ({ ...gap })),
      ...(serviceError
        ? [
            {
              source: "service",
              reason: `${serviceError.code ?? "ERROR"}: ${serviceError.message}`,
            },
          ]
        : []),
    ],
  };
  const notes = [
    "Live mode performs read-only business calls plus a token exchange.",
    "Live measurements use the isolated loopback ZenTao fixture.",
    "The lab fixture account and password are synthetic and never written to the report.",
  ];
  if (args.samples < 30)
    notes.push("Warm sample size below 30: P95 is indicative, not a production SLO.");
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    commit: commitHash(),
    mode: "live",
    target: {
      baseUrl,
      account,
      productId: Number(productRef),
      planId: Number(planRef),
      month,
    },
    performanceEvidence: true,
    samples: args.samples,
    scenarios: [result],
    gaps: result.gaps,
    notes,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report =
    args.mode === "live" ? await runLive(args) : await runFake(args);
  const { jsonPath, markdownPath } = writeReport(
    report,
    args.outDir,
    `${args.mode}-${new Date().toISOString().replace(/[:.]/gu, "-")}`,
  );
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const scenario of report.scenarios) {
      const failed = scenario.checks.filter((check) => check.status === "fail");
      const gaps = scenario.checks.filter((check) => check.status === "gap");
      process.stdout.write(
        `${scenario.id}: ${scenario.checks.length - failed.length - gaps.length}/${scenario.checks.length} checks pass` +
          `${failed.length ? `, ${failed.length} FAIL` : ""}` +
          `${gaps.length ? `, ${gaps.length} gap` : ""}\n`,
      );
      for (const check of failed)
        process.stdout.write(`  FAIL ${check.id} (${check.ac}): ${check.detail ?? ""}\n`);
    }
    process.stdout.write(`\nreport: ${markdownPath}\njson:   ${jsonPath}\n`);
  }
  const failed = report.scenarios.some((scenario) =>
    scenario.checks.some((check) => check.status === "fail"),
  );
  if (failed) process.exitCode = 1;
}

void main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
