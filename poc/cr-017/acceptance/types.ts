/**
 * CR-017 acceptance/benchmark runner contract.
 *
 * This module is the only surface the parent integration needs. It mirrors the
 * proposed `BusinessBatchReads` seam in docs/research/database-read/migration-matrix.md:
 * an injected read path either returns a complete, pre-verified segment or
 * `undefined`, in which case the existing native API path stays in charge.
 *
 * Every record type below is already-projected data (`Story`, `Task`,
 * `StorySummary`); raw ZenTao responses never cross this boundary.
 */
import type { Story, StorySummary } from "../../../src/core/dto/story.ts";
import type { Task } from "../../../src/core/dto/task.ts";

export interface BatchReadResult<T> {
  /** Complete segment for the requested scope. Must already be DTO-projected. */
  readonly items: readonly T[];
  /**
   * Re-checks centralized authorization + native proof immediately before the
   * result is published (after queueing / at read completion). Rejection means
   * the whole segment is discarded: never publish, cache, or aggregate it.
   */
  verify(): Promise<void>;
}

export interface PlanStoryScope {
  readonly productId: number;
  readonly planId: number;
}

/**
 * Optional business batch reads. `undefined` means "this provider cannot prove
 * the requested segment"; the service keeps the native read for that segment.
 */
export interface BusinessBatchReads {
  planStories?(
    scope: PlanStoryScope,
  ): Promise<BatchReadResult<Story> | undefined>;
  assignedTasks?(
    account: string,
  ): Promise<BatchReadResult<Task> | undefined>;
  assignedStories?(
    account: string,
  ): Promise<BatchReadResult<StorySummary> | undefined>;
}

/** Live adapter module contract (`--adapter <path>`). */
export interface AcceptanceAdapterContext {
  readonly mode: "fake" | "live";
  readonly baseUrl: string;
  readonly account: string;
  readonly productId: number;
  readonly planId: number;
  readonly month: string;
  /** Read from the process environment only; never from a file or CLI flag. */
  readonly env: NodeJS.ProcessEnv;
}

export interface AcceptanceAdapterMetrics {
  /** MariaDB `Rows_read` session counter delta for this run, when observable. */
  readonly rowsRead?: number | null;
  /** Rows returned by provider reads (not the same as Rows_read). */
  readonly rowsReturned?: number;
  /** Provider-level request count (SQL statements or connector calls). */
  readonly requests?: number;
  readonly source: "fake" | "live";
  readonly note?: string;
}

export interface AcceptanceAdapter {
  readonly name: string;
  /**
   * The parent/Route-B integration sets this to true only after the service
   * seam consumes `reads`. The runner never assumes it: a zero read-call count
   * with `serviceInjection: true` is reported as a wiring failure.
   */
  readonly serviceInjection?: boolean;
  readonly reads?: BusinessBatchReads;
  metrics?(): AcceptanceAdapterMetrics;
  /** Measurement-only path used by the runner to time candidate vs authorization. */
  measure?(): Promise<void>;
  close?(): Promise<void>;
}

export interface AcceptanceAdapterModule {
  readonly name?: string;
  create(
    context: AcceptanceAdapterContext,
  ): AcceptanceAdapter | Promise<AcceptanceAdapter>;
}

export interface RunnerTarget {
  readonly mode: "fake" | "live";
  readonly baseUrl: string;
  readonly account: string;
  readonly password?: string;
  readonly productId: number;
  readonly planId: number;
  readonly month: string;
}

export interface ScenarioDefinition {
  readonly id: string;
  readonly title: string;
  readonly account: string;
  readonly notes: string;
  readonly myWorkInput: Record<string, unknown>;
  readonly planInput: Record<string, unknown>;
  /** Business expectations authored from docs/04 + docs/09 ACs, not from service output. */
  readonly checks: readonly ScenarioCheck[];
}

export interface ScenarioCheck {
  readonly id: string;
  readonly ac: string;
  readonly description: string;
}
