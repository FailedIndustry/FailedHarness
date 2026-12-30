import { useAtomValue } from "@effect/atom-react";
import type { PendingDecision } from "@t3tools/client-runtime/platform";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { threadEnvironment } from "./threads";

const NONE_PENDING_ATOM = Atom.make<ReadonlyArray<PendingDecision>>([]);
const EMPTY_DECISIONS_ATOM = Atom.make<ReadonlyMap<RuntimeRequestId, PendingDecision>>(new Map());
const byRequestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ReadonlyMap<RuntimeRequestId, PendingDecision> =>
      new Map(
        get(threadEnvironment.decisions.pendingAtom(environmentId)).flatMap((entry) =>
          "requestId" in entry.decision.command
            ? [[entry.decision.command.requestId, entry] as const]
            : [],
        ),
      ),
  ),
);

/** Decisions stored on this device that their environment does not have yet, by request. */
export const usePendingDecisions = (environmentId: EnvironmentId | null) =>
  useAtomValue(environmentId === null ? EMPTY_DECISIONS_ATOM : byRequestAtom(environmentId));

export function usePendingStop(threadRef: ScopedThreadRef | null): PendingDecision | null {
  return (
    useAtomValue(
      threadRef === null
        ? NONE_PENDING_ATOM
        : threadEnvironment.decisions.pendingAtom(threadRef.environmentId),
    ).find(
      ({ decision: { command } }) =>
        !("requestId" in command) && command.threadId === threadRef?.threadId,
    ) ?? null
  );
}

export const undoPendingDecision = (entry: PendingDecision) =>
  void runAtomCommand(appAtomRegistry, threadEnvironment.decisions.undo, { entry });
