/** Report writer. Every field is an allowlisted aggregate, never a raw record. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TimingSummary } from "./stats.ts";
import type { MyWorkSummary, PlanSummary, SummaryDiff } from "./summary.ts";

export interface Measurement {
  readonly label: string;
  readonly samples: TimingSummary;
  readonly requests?: Readonly<Record<string, number>>;
  readonly totalRequests?: number;
  readonly rowsRead?: number | null;
  readonly rowsReturned?: number;
  readonly providerRequests?: number;
  readonly performanceEvidence: boolean;
  readonly note?: string;
}

export interface ProviderComparison {
  readonly kind: "planStories" | "assignedTasks" | "assignedStories";
  readonly adapterName: string;
  readonly available: boolean;
  readonly equal: boolean;
  readonly nativeCount: number;
  readonly candidateCount: number;
  readonly missing: readonly number[];
  readonly extra: readonly number[];
  readonly callMs?: number;
  readonly verifyMs?: number;
  readonly verifyRejected?: boolean;
  readonly note?: string;
}

export interface ScenarioResult {
  readonly id: string;
  readonly title: string;
  readonly account: string;
  readonly checks: readonly {
    readonly id: string;
    readonly ac: string;
    readonly description: string;
    readonly assertion: "synthetic-fake" | "live-native";
    readonly status: "pass" | "fail" | "gap" | "skip";
    readonly detail?: string;
  }[];
  readonly baseline: {
    readonly myWork: MyWorkSummary;
    readonly plan: PlanSummary;
  };
  readonly candidate?: {
    readonly adapter: string;
    readonly serviceInjection: "compared" | "seam-missing" | "not-attempted";
    readonly myWork?: MyWorkSummary;
    readonly plan?: PlanSummary;
    readonly diffs: readonly SummaryDiff[];
    readonly readCalls: Readonly<Record<string, number>>;
    readonly verifyCalls: Readonly<Record<string, number>>;
    readonly verifyFailures: number;
    readonly note?: string;
  };
  readonly provider: readonly ProviderComparison[];
  readonly measurements: readonly Measurement[];
  readonly gaps: readonly { readonly source: string; readonly reason: string }[];
}

export interface AcceptanceReport {
  readonly schema: 1;
  readonly generatedAt: string;
  readonly commit: string;
  readonly mode: "fake" | "live";
  readonly target: {
    readonly baseUrl: string;
    readonly account: string;
    readonly productId: number | null;
    readonly planId: number | null;
    readonly month: string | null;
  };
  readonly performanceEvidence: boolean;
  readonly samples: number;
  readonly scenarios: readonly ScenarioResult[];
  readonly gaps: readonly { readonly source: string; readonly reason: string }[];
  readonly notes: readonly string[];
}

function statusIcon(status: string) {
  return status === "pass"
    ? "PASS"
    : status === "fail"
      ? "FAIL"
      : status === "gap"
        ? "GAP"
        : "SKIP";
}

export function renderMarkdown(report: AcceptanceReport): string {
  const lines: string[] = [];
  lines.push("# CR-017 acceptance harness report");
  lines.push("");
  lines.push(`- commit: \`${report.commit}\``);
  lines.push(`- generated: ${report.generatedAt}`);
  lines.push(`- mode: \`${report.mode}\``);
  lines.push(`- performance evidence: ${report.performanceEvidence ? "yes" : "no (synthetic fake)"}`);
  lines.push(`- warm samples per call: ${report.samples}`);
  if (report.target.productId !== null)
    lines.push(
      `- target: product ${report.target.productId}, plan ${report.target.planId}, month ${report.target.month}`,
    );
  lines.push("");
  lines.push("## Checks");
  lines.push("");
  lines.push("| scenario | check | AC | assertion | status | detail |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const scenario of report.scenarios) {
    if (scenario.checks.length === 0) {
      lines.push(`| ${scenario.id} | — | — | — | — | no checks |`);
      continue;
    }
    for (const check of scenario.checks) {
      lines.push(
        `| ${scenario.id} | ${check.id} | ${check.ac} | ${check.assertion} | ${statusIcon(check.status)} | ${(check.detail ?? "").replace(/\|/gu, "\\|").slice(0, 300)} |`,
      );
    }
  }
  lines.push("");
  lines.push("## Baseline summaries");
  lines.push("");
  for (const scenario of report.scenarios) {
    lines.push(`### ${scenario.id} — ${scenario.title}`);
    lines.push("");
    lines.push(
      `- myWork: completeness=${scenario.baseline.myWork.completeness}, counts=${JSON.stringify(scenario.baseline.myWork.counts)}, gaps=${scenario.baseline.myWork.gaps.length}`,
    );
    lines.push(
      `- plan: total=${scenario.baseline.plan.total}, counts=${JSON.stringify(scenario.baseline.plan.counts)}, delivery=${JSON.stringify(scenario.baseline.plan.storyDeliveryRate)}, tasks=${JSON.stringify(scenario.baseline.plan.taskCompletionRate)}, completeness=${scenario.baseline.plan.completeness}`,
    );
    if (scenario.candidate) {
      lines.push(
        `- candidate (${scenario.candidate.adapter}): ${scenario.candidate.serviceInjection}${scenario.candidate.note ? ` — ${scenario.candidate.note}` : ""}`,
      );
      if (scenario.candidate.serviceInjection === "compared")
        lines.push(
          `- candidate diffs: ${scenario.candidate.diffs.length === 0 ? "none" : JSON.stringify(scenario.candidate.diffs).slice(0, 600)}`,
        );
    }
    for (const provider of scenario.provider) {
      lines.push(
        `- provider ${provider.kind}: ${provider.available ? (provider.equal ? "equal" : "DIFF") : "unavailable"} native=${provider.nativeCount} candidate=${provider.candidateCount}${provider.callMs !== undefined ? ` call=${provider.callMs}ms` : ""}${provider.verifyMs !== undefined ? ` verify=${provider.verifyMs}ms` : ""}`,
      );
    }
    const measured = scenario.measurements.filter(
      (measurement) => measurement.samples.samples > 0,
    );
    for (const measurement of measured) {
      lines.push(
        `- timing ${measurement.label}: n=${measurement.samples.samples} p50=${measurement.samples.p50Ms}ms p95=${measurement.samples.p95Ms}ms${measurement.totalRequests !== undefined ? ` requests=${measurement.totalRequests}` : ""}${measurement.rowsRead !== undefined && measurement.rowsRead !== null ? ` Rows_read=${measurement.rowsRead}` : ""}${measurement.performanceEvidence ? "" : " (not performance evidence)"}`,
      );
    }
    lines.push("");
  }
  lines.push("## Gaps");
  lines.push("");
  if (report.gaps.length === 0) lines.push("- none recorded");
  for (const gap of report.gaps)
    lines.push(`- ${gap.source}: ${gap.reason}`);
  lines.push("");
  return lines.join("\n");
}

export function writeReport(
  report: AcceptanceReport,
  outDir: string,
  prefix: string,
) {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, `${prefix}.json`);
  const markdownPath = join(outDir, `${prefix}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, renderMarkdown(report), "utf8");
  return { jsonPath, markdownPath };
}
