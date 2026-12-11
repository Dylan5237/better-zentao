import type { Story, StorySummary } from "../core/dto/story.ts";
import type { Task } from "../core/dto/task.ts";

interface AuthorizedBatch<T> {
  readonly items: readonly T[];
  /** Revalidate the central grant and native scope before the report leaves the service. */
  verify(): Promise<void>;
}

export interface NativePlanReadScope {
  readonly account: string;
  readonly signal?: AbortSignal;
  readonly roundDeadline?: number;
  assertCurrent(): void;
}

/**
 * Request-local server dependency for CR-017. A result certifies the full native
 * read segment, including an empty result. For incomplete or unavailable segments
 * return undefined. A native or central denial must reject with a BztError.
 * The account and selectors identify the query, while the provider proves access.
 */
export interface BusinessBatchReads {
  planStories?(selection: {
    readonly productId: number;
    readonly planId: number;
  }): Promise<AuthorizedBatch<Story> | undefined>;
  assignedTasks?(account: string): Promise<AuthorizedBatch<Task> | undefined>;
  assignedStories?(
    account: string,
  ): Promise<AuthorizedBatch<StorySummary> | undefined>;
}
