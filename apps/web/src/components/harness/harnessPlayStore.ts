import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isLiveHarnessSession } from "@t3tools/client-runtime/state/harness";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HarnessPacketOutcome,
  HarnessSession,
  HarnessSessionId,
  HarnessSnapshot,
} from "@t3tools/contracts/harness";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { create } from "zustand";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { harnessEnvironment, harnessSnapshotAtom } from "../../state/harness";
import { ensureHarnessApproved } from "../../worktreeLayoutApproval";
import { toastManager } from "../ui/toast";
import type { HarnessCheckout } from "./harnessPlay.logic";

/**
 * The play view: the checkout it plays and the session it shows. Opening starts a session, or
 * attaches to the one already running there; closing stops a session a person plays.
 */
export const useHarnessPlayStore = create<{
  readonly checkout: HarnessCheckout | null;
  readonly sessionId: HarnessSessionId | null;
  /** The session as start answered, until the snapshot carries it. */
  readonly started: HarnessSession | null;
  readonly error: string | null;
}>(() => ({ checkout: null, sessionId: null, started: null, error: null }));

/** Bumped on every open and close, so a launch the person has since left lets go. */
let generation = 0;

const failureMessage = async (
  result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
) => {
  if (isAtomCommandInterrupted(result)) return null;
  const m = await getMessages();
  return (
    thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("The harness request failed."))
  );
};

const command = <W, A, E>(run: AtomCommand<W, A, E>, value: W) =>
  runAtomCommand(appAtomRegistry, run, value, { reportFailure: false });

const readSnapshot = (environmentId: EnvironmentId) =>
  Effect.runPromise(
    // A subscription stays "waiting" for as long as it is open, so its first value is the answer.
    AtomRegistry.getResult(appAtomRegistry, harnessSnapshotAtom(environmentId)).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed((): HarnessSnapshot | null => null),
    ),
  );

const sessionIn = (snapshot: HarnessSnapshot | null, sessionId: HarnessSessionId) =>
  snapshot?.sessions.find((session) => session.id === sessionId) ?? null;

const liveIn = (snapshot: HarnessSnapshot | null, checkout: HarnessCheckout) =>
  snapshot?.sessions.find(
    (session) =>
      isLiveHarnessSession(session) &&
      session.projectId === checkout.projectId &&
      session.worktreePath === checkout.worktreePath,
  ) ?? null;

export function openHarnessPlay(checkout: HarnessCheckout): void {
  const current = useHarnessPlayStore.getState().checkout;
  if (current !== null && sameCheckout(current, checkout)) return;
  if (current !== null) closeHarnessPlay();
  const launch = ++generation;
  useHarnessPlayStore.setState({ checkout, sessionId: null, started: null, error: null });
  void launchSession(checkout, launch);
}

/** Starts the view's session again after it failed or ended, in the same view. */
export function restartHarnessPlay(): void {
  const { checkout } = useHarnessPlayStore.getState();
  if (checkout === null) return;
  const launch = ++generation;
  useHarnessPlayStore.setState({ sessionId: null, started: null, error: null });
  void launchSession(checkout, launch);
}

export function closeHarnessPlay(): void {
  const { checkout, sessionId, started } = useHarnessPlayStore.getState();
  generation++;
  useHarnessPlayStore.setState({ checkout: null, sessionId: null, started: null, error: null });
  if (checkout === null || sessionId === null) return;
  void stopPersonSession(checkout.environmentId, sessionId, started);
}

const sameCheckout = (a: HarnessCheckout, b: HarnessCheckout) =>
  a.environmentId === b.environmentId &&
  a.projectId === b.projectId &&
  a.worktreePath === b.worktreePath &&
  a.claim?.id === b.claim?.id &&
  a.claim?.head === b.claim?.head;

async function launchSession(checkout: HarnessCheckout, launch: number) {
  const { environmentId } = checkout;
  const left = () => launch !== generation;
  const fail = (error: string | null) => {
    if (!left()) useHarnessPlayStore.setState({ error });
  };

  const live = liveIn(await readSnapshot(environmentId), checkout);
  if (left()) return;
  if (live !== null) {
    if (checkout.claim === undefined || live.claimId === checkout.claim.id) {
      useHarnessPlayStore.setState({ sessionId: live.id });
      return;
    }
    if (live.by === "agent") {
      const m = await getMessages();
      return fail(
        m(msg("An agent playtest is running in this checkout. Play this claim once it finishes.")),
      );
    }
    // The person's own session of another claim gives way to this one.
    const stopped = await command(harnessEnvironment.stop, {
      environmentId,
      input: { sessionId: live.id },
    });
    if (stopped._tag === "Failure") return fail(await failureMessage(stopped));
  }

  const approval = await ensureHarnessApproved(checkout);
  if (left()) return;
  if (approval.status === "cancelled") return closeHarnessPlay();
  if (approval.status === "blocked") return fail(approval.message);

  const result = await command(harnessEnvironment.start, {
    environmentId,
    input: {
      projectId: checkout.projectId,
      worktreePath: checkout.worktreePath,
      by: "person",
      net: "isolated",
      record: true,
      ...(checkout.claim === undefined
        ? {}
        : { claim: { id: checkout.claim.id, head: checkout.claim.head } }),
      ...(checkout.threadId === null ? {} : { threadId: checkout.threadId }),
    },
  });
  if (result._tag === "Failure") return fail(await failureMessage(result));
  if (left()) {
    // Closed while it started: nobody is watching it.
    void stopPersonSession(environmentId, result.value.id, result.value);
    return;
  }
  useHarnessPlayStore.setState({ sessionId: result.value.id, started: result.value });
}

/** Stops a session a person plays, then says what became of its packet. Agents' run on. */
async function stopPersonSession(
  environmentId: EnvironmentId,
  sessionId: HarnessSessionId,
  started: HarnessSession | null,
) {
  const known = sessionIn(await readSnapshot(environmentId), sessionId) ?? started;
  if (known === null || known.by !== "person" || !isLiveHarnessSession(known)) return;
  const stopped = await command(harnessEnvironment.stop, {
    environmentId,
    input: { sessionId },
  });
  if (stopped._tag === "Failure") {
    const description = await failureMessage(stopped);
    if (description === null) return;
    const m = await getMessages();
    toastManager.add({
      type: "error",
      title: m(msg("The harness session did not stop")),
      description,
    });
    return;
  }
  // A claim's session without marks adds no evidence, so it collects no packet.
  if (stopped.value.claimId !== undefined && stopped.value.markCount === 0) return;
  const packet = await Effect.runPromise(
    AtomRegistry.toStream(appAtomRegistry, harnessSnapshotAtom(environmentId)).pipe(
      Stream.map((result) =>
        result._tag === "Success" ? (sessionIn(result.value, sessionId)?.packet ?? null) : null,
      ),
      Stream.filter((outcome): outcome is HarnessPacketOutcome => outcome !== null),
      Stream.runHead,
      Effect.timeout("20 minutes"),
      Effect.orElseSucceed(() => null),
    ),
  );
  const outcome = packet === null ? null : packet._tag === "Some" ? packet.value : null;
  if (outcome === null) return;
  const m = await getMessages();
  if (outcome.status === "stored") {
    toastManager.add({ type: "success", title: m(msg("Review packet stored")) });
    return;
  }
  toastManager.add({
    type: "error",
    title: m(msg("The review packet could not be collected")),
    ...(outcome.detail ? { description: outcome.detail } : {}),
    actionProps: {
      children: m(msg("Try again")),
      onClick: () => {
        void command(harnessEnvironment.packet, {
          environmentId,
          input: { projectId: stopped.value.projectId, worktreePath: stopped.value.worktreePath },
        }).then(async (again) => {
          if (again._tag === "Failure") {
            const description = await failureMessage(again);
            if (description !== null) {
              toastManager.add({
                type: "error",
                title: m(msg("The review packet could not be collected")),
                description,
              });
            }
          } else if (again.value.status === "stored") {
            toastManager.add({ type: "success", title: m(msg("Review packet stored")) });
          }
        });
      },
    },
  });
}
