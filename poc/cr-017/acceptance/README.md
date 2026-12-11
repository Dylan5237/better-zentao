# CR-017 shared acceptance / benchmark harness

Owner: test sub-agent. Scope: `poc/cr-017/acceptance/` only. No production writes,
no real accounts, no raw business records, no CR/O-15 document edits.

This harness runs the **real** `TrackingService.getMyWork` and
`ManagementService.getPlanProgress` against:

1. the **native API baseline** (the existing `src/api` read path), and
2. an **injected read path** (`BusinessBatchReads`) once the parent integration
   adds the optional service seam.

It compares object sets, business statistics and gaps through allowlisted
summaries (IDs, statuses, counts, rates, stage names). Titles, specs, comments
and raw rows never enter a report.

## Runner interface to integrate

The adapter contract mirrors the seam agreed with the parent:

```ts
interface BatchReadResult<T> {
  items: readonly T[];      // already DTO-projected segment
  verify(): Promise<void>;  // authorization re-check before publication
}

interface BusinessBatchReads {
  planStories?(scope: { productId: number; planId: number }):
    Promise<BatchReadResult<Story> | undefined>;
  assignedTasks?(account: string):
    Promise<BatchReadResult<Task> | undefined>;
  assignedStories?(account: string):
    Promise<BatchReadResult<StorySummary> | undefined>;
}
```

- `undefined` → this segment is not proven; the service keeps the native read.
- `{items, verify}` → the segment is complete for the requested scope;
  `verify()` runs after queueing / immediately before publication. Rejection
  discards the whole segment (no aggregate, cache or output).
- The Route B draft `{ok:true, items, coverage, verify}` / `{ok:false, gap}` is
  accepted by the loader (`ok:false` → `undefined`), but the parent seam shape
  remains authoritative.

Adapter module (`--adapter <abs path.mjs>`):

```js
export async function create(context) {
  // context: { mode: "fake"|"live", baseUrl, account, productId, planId,
  //            month, env }
  return {
    name: "route-a-connector",     // or route-b-sql
    serviceInjection: true,        // only after services consume `reads`
    reads: {
      planStories: ({ productId, planId }) => /* {items, verify} | undefined */,
      assignedTasks: (account) => /* {items, verify} | undefined */,
      assignedStories: (account) => /* {items, verify} | undefined */,
    },
    metrics() {
      return { rowsRead: 11, rowsReturned: 11, requests: 3, source: "live" };
    },
    async close() {},
  };
}
```

The runner never assumes injection works:

- if `serviceInjection: true` but the services make **zero** injected calls, the
  candidate is reported as `seam-missing` (wiring failure);
- `--expect-service-injection` turns that, and any summary difference, into a
  non-zero exit;
- without the flag, a missing seam is recorded as an explicit gap, not a pass.

## Commands

Prerequisite: dependencies installed with `corepack pnpm install
--frozen-lockfile`. Node 24.11 with native type stripping/transform; no build
step and no changes to `package.json`.

```sh
# Offline synthetic matrix (default scenarios)
node --experimental-transform-types poc/cr-017/acceptance/runner.ts

# All 17 scenarios (includes 100/101, revocation, queue, verify rejection)
node --experimental-transform-types poc/cr-017/acceptance/runner.ts --all \
  --samples 10 --cold-samples 2

# Single scenario / JSON output
node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
  --scenario normal --json

# Live isolated lab, native baseline (loopback only)
node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
  --mode live --lab --samples 10 --cold-samples 2

# Live with the Route A/B adapter and full-service A/B
node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
  --mode live --lab --adapter poc/cr-017/live-connector.ts --expect-service-injection

# Explicit target instead of --lab
node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
  --mode live --base-url http://127.0.0.1:44695 \
  --account bzt_cr017_employee --product 17001 --plan 17101 --month 2026-11 \
  --now 2026-11-24T04:00:00.000Z \
  --token-env CR017_LAB_TOKEN
```

Reports are written to `artifacts/cr017-acceptance/<mode>-<time>.{json,md}`.
Exit code is non-zero only for failed checks (gaps do not fail the run).

## Live isolated lab configuration

The A worker owns the runtime; this harness only consumes it read-only.

| Item | Value |
| --- | --- |
| Container | `bzt-cr017-a-62068c4b` (image digest `01fe3eea…`) |
| Loopback port | `docker port bzt-cr017-a-62068c4b 80/tcp` → `127.0.0.1:<port>` |
| Normal account | `bzt_cr017_employee` |
| Restricted account | `bzt_cr017_restricted` |
| Ungrouped account | `bzt_cr017_ungrouped` |
| Password | `docker exec <container> cat /run/bzt-cr017-fixture-password` (runtime memory only) |
| Open product / plan | `17001` / `17101` (Nov 2026) |
| Empty plan | `17105` |
| 101-story plan | `17104` |
| Private product / plan | `17002` / `17102` |
| Fixture month / clock | `2026-11`, `--now 2026-11-24T04:00:00.000Z` |
| Expected native objects | stories `17301/17302/17303`, tasks `17401–17406`, executions `17202/17203`, project `17201` |

`--lab` discovers the port and reads the synthetic fixture password through
`docker exec`; the value stays in process memory and is never logged or written.
Live targets use loopback addresses. The runner exchanges the synthetic user's
password for a token or accepts a token from the environment. Both services use
that employee's native context for business reads.

`--live-scenario`: `normal` (employee), `private` / `restricted` (restricted on
private plan), `ungrouped` (no group), `pagination` (employee product 17001).

## Scenario matrix

| Scenario | Covers | Assertions |
| --- | --- | --- |
| `normal` | AC-20/22/23/24/25/26/60/61 | overdue leaves, linear current holder, parent risk, unscheduled, waiting/review/raised, dedup leaf, two denominators, history |
| `my-work-fast` | AC-20/26 | native `my/work` fast path vs per-execution scan object equality |
| `qa-can-start` | AC-30 | test task appears in `can_start.tests` |
| `restricted` | AC-20/26 | only authorized IDs, complete inside scope |
| `denied` | AC-26 | zero output must be `partial` with gaps, never a complete empty |
| `private` | AC-26 | detail 403 becomes `story:*` gap; plan partial |
| `cross-product` | AC-60 | shared execution task binds to its own product plan; excluded from the other |
| `zero-complete` | AC-26/60 | proven empty plan is `complete` with total 0 |
| `no-tasks` | AC-61 | no show of 100% delivery; task denominator 0 → rate null |
| `pagination-100/101` | AC-60 | exactly 100 stays one page; 101 reads page 2 |
| `plan-101` / `plan-101-partial` | AC-26/60 | execution task page 2 success vs failure → complete vs partial |
| `revocation-query` | AC-26 / CR-017 §7 | native revocation mid-query → partial, no unauthorized data |
| `revocation-late` | AC-26 | late response after revocation is discarded (`me` gap) |
| `queue-revocation` | CR-017 §7 | queued read never dispatches after revocation |
| `verify-rejection` | CR-017 §7 | provider `verify()` rejection marks all segments undeliverable |

## Evidence rules

- Every check carries `assertion: "synthetic-fake" | "live-native"`.
- Fake mode timings are **not** performance evidence; only request counts
  (semantic cost) are. Reports label this explicitly.
- Cold = new client (and, for live, login included only in the first cold run);
  warm = reused client/token with a fresh store. Service story cache is disabled
  (`fresh: true`) so A/B inputs are identical.
- `P50/P95` use nearest-rank over the recorded samples. Reports warn when warm
  samples are below 30; live SLO claims require a larger run.
- `Rows_read` is reported only when the injected adapter exposes the MariaDB
  session counter (`metrics().rowsRead`); otherwise it is `null`, not inferred.
- Candidate / authorization / full service are timed separately:
  `candidate.<kind>`, `authorization.<kind>`, `service.getMyWork*`,
  `service.getPlanProgress*`.
- Provider-level comparison canonicalizes only `{id, status, type, product,
  parent(s), isParent, mode, deadline, story, execution}`.

## Integrated evidence

The runner exercises the integrated batch dependency and uses paged native
plan relationships for provider comparisons. The live connector adapter
substitutes the plan segment. Personal assignment candidates still need
native reads for the rest of the personal scope. See the
[integrated comparison](../../../docs/research/database-read/isolation-results.md).
An adapter reports `Rows_read` only for its measured physical session.

## Files

| File | Purpose |
| --- | --- |
| `runner.ts` | CLI, scenario orchestration, live/fake modes, reports |
| `services.ts` | real service construction, native views, adapter loading, instrumented reads |
| `fake-zentao.ts` | in-memory HTTP fake with request ledger and fault injection |
| `dataset.ts` | synthetic dataset schema + deterministic 100/101 builders |
| `scenarios.ts` | scenario definitions and authored checks |
| `summary.ts` | allowlisted summaries and structural diff |
| `stats.ts` | nearest-rank timing summaries |
| `report.ts` | JSON/Markdown report writer |
| `fixtures/synthetic-dataset.json` | the only fixture source; synthetic IDs only |
| `artifacts/cr017-acceptance/` | generated reports from the commands above |
