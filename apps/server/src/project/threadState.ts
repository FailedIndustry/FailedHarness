import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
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

/** A thread's latest run and the requests it waits on the owner for. */
export const latestRun = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
) =>
  projections
    .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
      latestRunLimit: 1,
      runtimeRequestStatuses: ["pending"],
    })
    .pipe(
      Effect.map(({ runs, runtimeRequests }) => ({
        run: runs.toSorted((a, b) => b.ordinal - a.ordinal)[0],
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
