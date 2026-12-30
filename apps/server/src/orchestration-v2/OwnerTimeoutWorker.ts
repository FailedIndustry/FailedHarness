import { CommandId } from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ownerTimeoutPlan } from "./ownerTimeout.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// Deadlines come from each stored request's open time, so a restart needs nothing re-armed.
const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      event.type === "runtime-request.updated" ||
      event.type === "thread.metadata-updated" ||
      event.type === "thread.unarchived"
        ? due.invalidate
        : Effect.void,
    ),
  );
  return Effect.fn("OwnerTimeoutWorker.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    let wakeAtMs = Infinity;
    for (const { threadId, requestId } of yield* projections.getOwnerTimeoutRequests) {
      yield* Effect.gen(function* () {
        const thread = yield* projections.getThread(threadId);
        const context = yield* projections.getRuntimeResponseContext(threadId, requestId);
        const next = ownerTimeoutPlan(thread.ownerTimeout, context);
        if (next === null) return;
        wakeAtMs = Math.min(wakeAtMs, next.atMs);
        if (next.atMs > nowMs) return;
        yield* orchestrator.dispatch({
          type: "runtime-request.owner-timeout",
          commandId: CommandId.make(`server:owner-timeout:${requestId}:${nowMs}`),
          threadId,
          requestId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.owner-timeout.failed", {
            threadId,
            requestId,
            cause,
          }),
        ),
      );
    }
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("owner-timeout", sweep());
  }),
);
