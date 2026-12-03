import { performance } from "node:perf_hooks";
import type { ZentaoReadClient } from "../api/client.ts";
import { getTaskDetail, listExecutionTasks } from "../api/task.ts";
import type {
  PrepareTaskDelivery,
  WecomDeliveryResult,
} from "../api/wecom-application.ts";
import { untilAbort } from "../core/abort.ts";
import { isInQuietHours } from "../core/calendar.ts";
import type { Clock } from "../core/clock.ts";
import type { Task } from "../core/dto/task.ts";
import { TaskPilotStore } from "../core/store/task-pilot-store.ts";

const pageLimit = 3;
const detailLimit = 6;
const readBudgetMs = 8_000;

type PilotState =
  | "disabled"
  | "paused"
  | "busy"
  | "baseline"
  | "quiet"
  | "complete"
  | "partial"
  | "channel_unavailable";
type PilotGap =
  "scope" | "detail" | "budget" | "deadline" | "session" | "store" | "channel";
interface PilotResult {
  state: PilotState;
  completeness: "complete" | "partial";
  gaps: PilotGap[];
  queued: number;
  delivered: number;
  failed: number;
  unknown: number;
  simulated: number;
}

export function taskPilotResult(
  state: PilotState,
  gap?: PilotGap,
): PilotResult {
  return {
    state,
    completeness: gap ? "partial" : "complete",
    gaps: gap ? [gap] : [],
    queued: 0,
    delivered: 0,
    failed: 0,
    unknown: 0,
    simulated: 0,
  };
}

interface PilotContext {
  client: ZentaoReadClient;
  valid: () => boolean;
  schedule: () => Promise<{
    timezone: string;
    quietHours: readonly [string, string];
  }>;
  signal?: AbortSignal;
}

interface PilotOptions {
  dbPath: string;
  scope: string;
  account: string;
  executionId: number;
  clock: Clock;
  mode: "dry-run" | "send";
  prepare?: PrepareTaskDelivery;
  roundMs?: number;
  monotonicNow?: Clock;
}

function isOpenSingleLeaf(
  task: Pick<Task, "isParent" | "mode" | "status">,
): boolean {
  return (
    !task.isParent &&
    (task.mode === null || task.mode === "single") &&
    (task.status === "wait" || task.status === "doing")
  );
}

export function createTaskAssignmentPilot(options: PilotOptions) {
  const {
    dbPath,
    scope,
    clock,
    account,
    executionId,
    mode,
    prepare,
    roundMs = readBudgetMs,
    monotonicNow = () => performance.now(),
  } = options;
  const shutdown = new AbortController();
  let store: TaskPilotStore | undefined;
  let busy = false;
  const paused = () => taskPilotResult("paused", "session");
  const finishStore = () => {
    store?.close();
    store = undefined;
  };

  return {
    async poll(context: PilotContext): Promise<PilotResult> {
      const active = () =>
        !shutdown.signal.aborted && !context.signal?.aborted && context.valid();
      if (!active()) return paused();
      if (busy) return taskPilotResult("busy");
      busy = true;
      const deadline = monotonicNow() + roundMs;
      const timeout = AbortSignal.timeout(roundMs);
      const expired = () => timeout.aborted || monotonicNow() >= deadline;
      const deadlineResult = () => taskPilotResult("partial", "deadline");
      const signal = AbortSignal.any([
        shutdown.signal,
        timeout,
        ...(context.signal ? [context.signal] : []),
      ]);
      let gap: PilotGap = "scope";
      try {
        const { timezone, quietHours } = await untilAbort(
          context.schedule(),
          signal,
        );
        const boundary = { signal, isAuthorized: () => active() && !expired() };
        const detailMatches = async (id: number) => {
          const detail = await getTaskDetail(context.client, id, boundary);
          return (
            detail.id === id &&
            detail.execution === executionId &&
            isOpenSingleLeaf(detail) &&
            detail.deleted === false &&
            detail.team.length === 0 &&
            detail.children.length === 0 &&
            detail.assignedTo === account
          );
        };
        const list = await listExecutionTasks(
          context.client,
          executionId,
          "all",
          {
            ...boundary,
            maxPages: pageLimit,
          },
        );
        if (
          list.truncated ||
          list.items.some(
            (task) =>
              task.execution !== executionId ||
              (isOpenSingleLeaf(task) &&
                task.deleted !== true &&
                (task.deleted === undefined || task.assignedTo === undefined)),
          )
        ) {
          return taskPilotResult("partial", "scope");
        }
        if (!active()) return paused();
        if (expired()) return deadlineResult();

        const ids = new Set(
          list.items
            .filter(
              (task) =>
                isOpenSingleLeaf(task) &&
                task.deleted === false &&
                task.assignedTo === account,
            )
            .map((task) => task.id),
        );
        gap = "store";
        const ledger = (store ??= new TaskPilotStore(dbPath, scope));
        const previous = ledger.baseline();
        const owned = new Set(previous);
        for (const task of list.items) {
          if (task.assignedTo === account) owned.add(task.id);
          else if (task.assignedTo !== undefined) owned.delete(task.id);
        }
        const pendingBefore = ledger.pending();
        const listed = new Map(list.items.map((task) => [task.id, task]));
        // Absence alone cannot prove that a queued task is no longer assigned.
        if (
          pendingBefore.some(
            ({ taskId }) => listed.get(taskId)?.assignedTo === undefined,
          )
        ) {
          return taskPilotResult("partial", "detail");
        }
        if (!previous) {
          if (expired()) return deadlineResult();
          return ledger.reconcile(
            owned,
            new Set(),
            [],
            clock(),
            boundary.isAuthorized,
          )
            ? taskPilotResult("baseline")
            : active()
              ? deadlineResult()
              : paused();
        }

        const before = new Set(previous);
        const newAssignments = new Set(
          [...ids].filter((id) => !before.has(id)),
        );
        const candidates = new Set(newAssignments);
        for (const { taskId } of pendingBefore) {
          if (ids.has(taskId)) candidates.add(taskId);
        }
        if (candidates.size > detailLimit)
          return taskPilotResult("partial", "budget");
        const quiet = () => isInQuietHours(clock(), timezone, quietHours);
        gap = "channel";
        const send =
          mode === "send" && candidates.size && !quiet()
            ? await prepare?.(signal)
            : undefined;
        if (!active()) return paused();
        if (expired()) return deadlineResult();

        gap = "detail";
        for (const id of candidates) {
          if (!(await detailMatches(id)))
            return taskPilotResult("partial", "detail");
        }
        if (!active()) return paused();
        if (expired()) return deadlineResult();

        gap = "store";
        const committed = ledger.reconcile(
          owned,
          newAssignments,
          pendingBefore.filter(({ taskId }) => !ids.has(taskId)),
          clock(),
          boundary.isAuthorized,
        );
        if (!committed) return active() ? deadlineResult() : paused();
        const pending = ledger.pending();
        const summary = taskPilotResult(
          quiet() && pending.length ? "quiet" : "complete",
        );
        summary.queued = pending.length;
        if (summary.state === "quiet" || pending.length === 0) return summary;
        if (mode === "send" && !send) {
          return {
            ...taskPilotResult("channel_unavailable", "channel"),
            queued: pending.length,
          };
        }

        for (const { id, taskId } of pending) {
          if (!boundary.isAuthorized() || quiet()) break;
          if (send) {
            // App preflight and earlier sends can outlast the previous task check.
            try {
              if (!(await detailMatches(taskId))) {
                return {
                  ...summary,
                  state: "partial",
                  completeness: "partial",
                  gaps: ["detail"],
                };
              }
            } catch {
              const stopped = !active()
                ? paused()
                : expired()
                  ? deadlineResult()
                  : taskPilotResult("partial", "detail");
              return {
                ...summary,
                state: stopped.state,
                completeness: stopped.completeness,
                gaps: stopped.gaps,
              };
            }
          }
          if (!boundary.isAuthorized() || quiet()) break;
          if (!ledger.claim(id, clock())) continue;
          if (!boundary.isAuthorized() || quiet()) {
            ledger.settleClaim(id, "queued", clock());
            break;
          }
          let outcome: WecomDeliveryResult | "simulated" = "simulated";
          if (send) {
            try {
              outcome = await send(signal);
            } catch {
              outcome = "unknown";
            }
          }
          ledger.settleClaim(id, outcome, clock());
          const key = outcome === "accepted" ? "delivered" : outcome;
          summary[key]++;
          summary.queued--;
        }
        if (summary.queued) {
          if (!active())
            return {
              ...summary,
              state: "paused",
              completeness: "partial",
              gaps: ["session"],
            };
          if (expired())
            return {
              ...summary,
              state: "partial",
              completeness: "partial",
              gaps: ["deadline"],
            };
          if (quiet()) return { ...summary, state: "quiet" };
        }
        return summary;
      } catch {
        if (!active()) return paused();
        return taskPilotResult("partial", expired() ? "deadline" : gap);
      } finally {
        busy = false;
        if (shutdown.signal.aborted) finishStore();
      }
    },

    close() {
      shutdown.abort();
      if (!busy) finishStore();
    },
  };
}
