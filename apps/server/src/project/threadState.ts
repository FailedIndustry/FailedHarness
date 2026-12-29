import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * The run a thread is on: the one executing, not a message queued behind it, which has said and
 * done nothing yet. Otherwise its latest. With it, the requests it waits on the owner for.
 */
export const latestRun = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) =>
  projections
    .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
      runStatuses: ["queued"],
      includeLatestExecutedRun: true,
      runtimeRequestStatuses: ["pending"],
    })
    .pipe(
      Effect.map(({ runs, runtimeRequests }) => ({
        run:
          runs.find((run) => run.status !== "queued" && ACTIVE_RUN_STATUSES.has(run.status)) ??
          runs.toSorted((a, b) => b.ordinal - a.ordinal)[0],
        requests: runtimeRequests,
      })),
    );

export type LatestRun = Effect.Success<ReturnType<typeof latestRun>>;

export type ThreadState =
  | "waiting for the owner"
  | "idle"
  | "working"
  | "done"
  | "failed"
  | "stopped";

/** Whether the thread's turn ended with a subagent or awaited background work still going. */
export const holdsCompletion = (
  shell: Pick<OrchestrationV2ThreadShell, "pendingBackgroundTasks"> | null,
) => backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? []);

// A turn that ended while its work goes on is still working, as the sidebar shows it.
export const stateOf = ({ run, requests }: LatestRun, held = false): ThreadState =>
  requests.length > 0
    ? "waiting for the owner"
    : run === undefined
      ? "idle"
      : ACTIVE_RUN_STATUSES.has(run.status)
        ? "working"
        : run.status === "failed"
          ? "failed"
          : held
            ? "working"
            : run.status === "completed"
              ? "done"
              : "stopped";
