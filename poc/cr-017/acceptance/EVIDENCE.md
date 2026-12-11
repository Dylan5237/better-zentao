# CR-017 acceptance harness evidence

- Branch: `t3/cr017-acceptance-harness`
- Baseline commit: `3d43639f0fd50ccbea2c366e0cc3bfac43146eff` (M2 `95ad3b6c` ancestry)
- Node: `v24.11.0`; invocation uses `--experimental-transform-types`, no build step.
- Scope: `poc/cr-017/acceptance/` only. `src/`, `test/`, manifests and CR/O-15 docs untouched.

## 1. Reproducible commands

```sh
# Synthetic matrix (17 scenarios, 41 checks)
node --experimental-transform-types poc/cr-017/acceptance/runner.ts --all \
  --samples 10 --cold-samples 2

# Live isolated ZenTao 22.6 lab, native baseline, 10 warm samples
node --experimental-transform-types poc/cr-017/acceptance/runner.ts \
  --mode live --lab --samples 10 --cold-samples 2
```

Reports from this pre-integration run are retained in worker commit `92d1b454`.
Current results are recorded in the [integrated comparison](../../../docs/research/database-read/isolation-results.md).

- `evidence/fake-2026-12-11T09-10-36-733Z.{json,md}`
- `evidence/live-2026-12-11T09-08-25-762Z.{json,md}`
- Negative/aux live runs: `live-2026-12-11T09-06-31-440Z` (ungrouped),
  `live-2026-12-11T09-06-33-779Z` (private), `live-2026-12-11T09-04-47-676Z`
  (pagination).

## 2. Synthetic fake mode — all checks

`17/17` scenarios, `41/41` checks pass, `assertion = synthetic-fake`.
Every failure mode is exercised with authored expectations from docs/04 and
docs/09 (AC-20/22/23/24/25/26/30/60/61), not from baseline output.

Representative results (`normal`):

| Measurement | Samples | P50 | P95 | Requests | Evidence |
| --- | --- | --- | --- | --- | --- |
| `service.getMyWork.cold` | 1 | 63.920 ms | 63.920 ms | 19 | no (fake) |
| `service.getMyWork.warm` | 10 | 21.757 ms | 24.769 ms | 18 | no (fake) |
| `service.getPlanProgress.cold` | 1 | 19.857 ms | 19.857 ms | 10 | no (fake) |
| `service.getPlanProgress.warm` | 10 | 12.765 ms | 16.675 ms | 10 | no (fake) |
| `candidate.planStories` | 1 | 0.027 ms | 0.027 ms | — | no (fake) |
| `authorization.planStories` | 1 | 0.003 ms | 0.003 ms | — | no (fake) |
| `candidate.assignedTasks` | 1 | 0.041 ms | 0.041 ms | — | no (fake) |
| `authorization.assignedTasks` | 1 | 0.002 ms | 0.002 ms | — | no (fake) |
| `candidate.assignedStories` | 1 | 0.009 ms | 0.009 ms | — | no (fake) |
| `authorization.assignedStories` | 1 | 0.002 ms | 0.002 ms | — | no (fake) |

Fake timings are recorded for plumbing only; the report marks them as **not
performance evidence**. Request counts are semantic evidence.

Provider-level canonical comparison (`normal`):

| Kind | Native set | Candidate set | Result |
| --- | --- | --- | --- |
| `planStories` | 8 raw rows (duplicates: `31`, `32`) | 6 unique rows | equal after set dedup; duplicate rows collapse |
| `assignedTasks` | 12 | 12 | equal (incl. child tasks `121/122`) |
| `assignedStories` | 5 | 5 | equal |

Scenario coverage:

- `normal`: overdue leaves `[11,15]` (linear current holder only), parent risk
  `[12]`, unscheduled `[17]`, due today `[13]`, due soon `[14]`, waiting `[42]`,
  review `[44]`, raised `[45]`; plan total 5 after dedup/parent exclusion;
  delivery `1/4 = 0.25`; task completion `7/14 = 0.5`; history story completed.
- `restricted`: only authorized IDs; complete inside scope.
- `denied`: zero output with `partial` + gaps (never complete empty).
- `private`: detail 403 → `story:38` gap, plan `partial`.
- `cross-product`: story `37` in product-30 plan (1 story, task `0/1`), not in
  product-29 plan.
- `zero-complete`: empty plan `complete`, total 0, no gaps.
- `no-tasks`: `待接收`, delivery `0/1`, task rate `0/0 → null` (AC-61).
- `pagination-100`: 100 my-work items, no page-2 request, complete.
- `pagination-101`: 101 items, page-2 request, complete, last ID present.
- `plan-101`: execution-task page 2 served → complete; `plan-101-partial`: page 2
  500 → `partial` + `tasks:7` gap.
- `revocation-query`: native revocation mid-query → `partial`, no items.
- `revocation-late`: late `/user` response discarded → `me` gap, no items.
- `queue-revocation`: queued read rejected and never dispatched after revocation.
- `verify-rejection`: all three provider segments marked undeliverable when
  `verify()` rejects.

## 3. Live isolated lab — native baseline

Target: `http://127.0.0.1:44695`, container `bzt-cr017-a-62068c4b`,
account `bzt_cr017_employee`, product `17001`, plan `17101`, month `2026-11`,
clock `2026-11-24T04:00:00Z`. Synthetic fixture only; business calls are reads
plus token exchange.

| Measurement | Samples | P50 | P95 | Requests |
| --- | --- | --- | --- | --- |
| `service.getMyWork.cold` | 2 | 3134.596 ms | 3367.182 ms | 119 |
| `service.getMyWork.warm` | 10 | 3836.646 ms | 4923.463 ms | 119 |
| `service.getPlanProgress.cold` | 2 | 62.987 ms | 64.174 ms | 2 |
| `service.getPlanProgress.warm` | 10 | 60.292 ms | 80.900 ms | 2 |

- `getMyWork` completeness: `complete`, 0 gaps; counts:
  `toReceive=1`, `maintained=104`, `raised=104` (the lab's 101 synthetic
  row-limit stories are opened by the same account), no overdue/due buckets.
- Warm is not faster than cold because each run issues 119 upstream requests
  sequentially through the single-token slot; the fixture is small and local.
- Warm sample size is 10 (<30): P95 is indicative, not an SLO.
- `getPlanProgress` is `partial` with gap `plan:17101`
  (`ZENTAO_SCHEMA_MISMATCH`): at `3d43639f` `getPlanDetail` rejects the deployed
  module menu `['/']`. Main commit `36d3c7ce` adds `listPlanStories` for the
  plan relationship; the live plan leg must be re-run after that merge. The
  harness records this as a `gap` (`live-plan-completeness`), not a false pass.

Negative live runs (all `live-native`):

| Scenario | Account | myWork | Plan | Result |
| --- | --- | --- | --- | --- |
| `ungrouped` | `bzt_cr017_ungrouped` | `partial`, 5 gaps, 7 requests | `partial`, `plans:17001` `PERMISSION_DENIED`, 1 request | pass |
| `private` | `bzt_cr017_restricted` | `partial`, 1 gap, 13 requests | `NOT_FOUND` (no matching L3 plan), 1 request | pass |
| `pagination` | `bzt_cr017_employee` | product-story list `items=103`, 2 page requests, `truncated=false` | — | pass |

## 4. Candidate / authorization / full-service measurement

- Fake mode: candidate and no-op authorization timings are recorded next to the
  full-service timings; all labelled non-evidence.
- Live mode with `--adapter`: the same report gains `candidate.<kind>`,
  `authorization.<kind>`, `metrics().rowsRead`, `rowsReturned` and
  `providerRequests`; `Rows_read` is `null` when the adapter does not expose it
  (currently no live adapter is wired, so the live report has full-service
  timings only).
- Service injection is reported `seam-missing` at this commit. With
  `--expect-service-injection` the runner fails if the services do not call the
  injected reads or if any summary differs.

## 5. Current gaps (exact)

1. `BusinessBatchReads` consumption is not implemented at `3d43639f`; all
   candidate service comparisons are `seam-missing` / provider-level only.
2. Live plan view needs main `36d3c7ce` (`listPlanStories`); before that, live
   plan baseline is `partial` and planStories provider comparison is marked
   unavailable with the reason.
3. `Rows_read` requires a live adapter exposing the MariaDB session counter.
4. Live private-object coverage is limited to the lab's existing private
   product/plan/execution; creating new fixture objects remains the A worker's
   decision.

## 6. Data safety

- All fixture rows are synthetic; the JSON fixture contains no real account,
  person, token or business text.
- Live mode refuses non-loopback targets unless `--allow-host` is given for an
  approved isolated ZenTao; `--lab` only reads the container port and the
  synthetic fixture password at runtime, never logging or persisting them.
- No business writes: only `getMyWork` / `getPlanProgress` reads and token
  exchange. The report contains IDs, statuses, counts and timings only.
