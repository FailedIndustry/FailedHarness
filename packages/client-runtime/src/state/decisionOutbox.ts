import {
  CommandId,
  DEVICE_EXCHANGE_MAX_DECISIONS,
  type DeviceDecision,
  type DeviceDecisionResult,
  type DeviceExchangeInput,
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { PreparedConnection } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { DecisionOutboxStore, type PendingDecision } from "../platform/decisionOutboxStore.ts";
import { hasDevicePacketRoute } from "../platform/devicePackets.ts";
import { saysNothingAboutTheChange } from "../rpc/client.ts";
import { exchangeWithEnvironment } from "./deviceExchangeHttp.ts";
import { exchangeByPacket } from "./devicePacketExchange.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000] as const;

type Target<I> = { readonly environmentId: EnvironmentId; readonly input: I };
type Pending = ReadonlyArray<PendingDecision>;

export interface RefusedDecision extends PendingDecision {
  readonly reason: string | undefined;
}

/** A newer decision about the same thing replaces the older one. */
const subjectOf = ({ command }: DeviceDecision) =>
  "requestId" in command ? command.requestId : `stop:${command.threadId}`;
const sameSubject = (a: PendingDecision, b: PendingDecision) =>
  a.environmentId === b.environmentId && subjectOf(a.decision) === subjectOf(b.decision);

/**
 * Approvals, answers and Stop, stored on the device until the environment accepted or refused them.
 * What a tap could not deliver goes out as one packet at once, or as one request as soon as a route
 * is prepared. The server applies a command id once, so sending again is safe.
 */
export function createDecisionOutbox<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | SecureRandom.SecureRandom | R,
    E
  >;
  /** Null while unknown. A server without the exchange gets decisions only while connected. */
  readonly exchangeSupportedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean | null>;
}) {
  const entriesAtom = Atom.make<Pending>([]).pipe(Atom.keepAlive);
  /** Decisions a tap is sending right now, which the retry loop leaves alone. */
  const sendingAtom = Atom.make<ReadonlySet<CommandId>>(new Set<CommandId>()).pipe(Atom.keepAlive);
  // The cached thread keeps showing an accepted request as open until it catches up.
  const acceptedAtom = Atom.make<ReadonlySet<RuntimeRequestId>>(new Set<RuntimeRequestId>()).pipe(
    Atom.keepAlive,
  );
  const refusedAtom = Atom.make<ReadonlyArray<RefusedDecision>>([]).pipe(Atom.keepAlive);

  const order = Semaphore.makeUnsafe(1);
  const update = Effect.fn("DecisionOutbox.update")(function* (
    registry: AtomRegistry.AtomRegistry,
    change: (stored: Pending) => Pending,
  ) {
    const store = yield* DecisionOutboxStore;
    if (store === null) return [];
    return yield* store.update(change).pipe(
      Effect.tap((entries) => Effect.sync(() => registry.set(entriesAtom, entries))),
      order.withPermit,
    );
  });
  const forget = (registry: AtomRegistry.AtomRegistry, commandIds: ReadonlySet<CommandId>) =>
    commandIds.size === 0
      ? Effect.void
      : update(registry, (stored) =>
          stored.some((entry) => commandIds.has(entry.decision.command.commandId))
            ? stored.filter((entry) => !commandIds.has(entry.decision.command.commandId))
            : stored,
        );
  const markAccepted = (registry: AtomRegistry.AtomRegistry, { command }: DeviceDecision) => {
    if (!("requestId" in command)) return;
    registry.update(acceptedAtom, (accepted) => new Set(accepted).add(command.requestId));
  };
  const setSending = (registry: AtomRegistry.AtomRegistry, id: CommandId, sending: boolean) =>
    registry.update(sendingAtom, (current) => {
      const next = new Set(current);
      if (sending) next.add(id);
      else next.delete(id);
      return next;
    });

  const deliverable = (
    entries: Pending,
    sending: ReadonlySet<CommandId>,
    environmentId: EnvironmentId,
  ) =>
    entries.filter(
      (entry) =>
        entry.environmentId === environmentId && !sending.has(entry.decision.command.commandId),
    );

  const settle = Effect.fn("DecisionOutbox.settle")(function* (
    registry: AtomRegistry.AtomRegistry,
    batch: Pending,
    results: ReadonlyArray<DeviceDecisionResult>,
  ) {
    const byId = new Map(results.map((result) => [result.commandId, result]));
    const settled = new Set<CommandId>();
    const refused: RefusedDecision[] = [];
    for (const entry of batch) {
      const { commandId } = entry.decision.command;
      const result = byId.get(commandId);
      if (result === undefined || result.status === "retry") continue;
      settled.add(commandId);
      if (result.status === "accepted") markAccepted(registry, entry.decision);
      else refused.push({ ...entry, reason: result.reason });
    }
    // Before forgetting: an empty outbox stops this fiber.
    if (refused.length > 0) registry.update(refusedAtom, (current) => [...current, ...refused]);
    yield* forget(registry, settled);
    return settled.size === batch.length;
  });

  const flush = Effect.fn("DecisionOutbox.flush")(function* (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    prepared: Option.Option<PreparedConnection>,
  ) {
    // Without either, the next route starts this again.
    if (Option.isNone(prepared) && !(yield* hasDevicePacketRoute(environmentId))) return;
    for (let failures = 0; ;) {
      const batch = deliverable(
        yield* update(registry, (stored) => stored),
        registry.get(sendingAtom),
        environmentId,
      ).slice(0, DEVICE_EXCHANGE_MAX_DECISIONS);
      if (batch.length === 0) return;
      const payload = { decisions: batch.map((entry) => entry.decision) };
      const settledAll = yield* exchangeByPacket(environmentId, payload).pipe(
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (Option.isNone(prepared)) return yield* error;
            return yield* exchangeWithEnvironment(prepared.value, payload);
          }),
        ),
        Effect.flatMap(({ results }) => settle(registry, batch, results)),
        Effect.catch((error) =>
          Effect.logDebug("Decisions are still waiting to be sent.", { error }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (settledAll) {
        failures = 0;
        continue;
      }
      yield* Effect.sleep(RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!);
      failures += 1;
    }
  });

  /**
   * Sends what waits for an environment and reads its brief, once and without a socket. For a
   * device in the background, which gets little time and may lose its signal again.
   */
  const checkIn = Effect.fn("DecisionOutbox.checkIn")(function* <PrepareError, PrepareServices>(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    prepare: Effect.Effect<PreparedConnection, PrepareError, PrepareServices>,
    brief: DeviceExchangeInput["brief"],
  ) {
    const stored = yield* update(registry, (current) => current);
    const batch = deliverable(stored, registry.get(sendingAtom), environmentId).slice(
      0,
      DEVICE_EXCHANGE_MAX_DECISIONS,
    );
    if (batch.length === 0 && brief === undefined) return undefined;
    const payload = {
      decisions: batch.map((entry) => entry.decision),
      ...(brief === undefined ? {} : { brief }),
    };
    const answer = yield* exchangeByPacket(environmentId, payload).pipe(
      Effect.catch(
        Effect.fnUntraced(function* () {
          return yield* exchangeWithEnvironment(yield* prepare, payload);
        }),
      ),
    );
    yield* settle(registry, batch, answer.results);
    return answer.brief;
  });

  const loadAtom = input.runtime
    .atom((get) => Effect.asVoid(update(get.registry, (stored) => stored)))
    .pipe(Atom.keepAlive);
  const hasDeliverableAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => deliverable(get(entriesAtom), get(sendingAtom), environmentId).length > 0),
  );
  /** Runs while something waits. Each new route to the environment starts over at once. */
  const deliveryAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime.atom((get) => {
      get.mount(loadAtom);
      if (!get(hasDeliverableAtom(environmentId))) return Effect.void;
      const { registry } = get;
      return EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((environments) =>
          environments.run(
            environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.flatMap((supervisor) =>
                SubscriptionRef.changes(supervisor.prepared).pipe(
                  Stream.switchMap((prepared) =>
                    Stream.fromEffect(flush(registry, environmentId, prepared)),
                  ),
                  Stream.runDrain,
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );
  /** What waits for a connection, without a decision whose first send is still running. */
  const environmentEntriesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      get.mount(deliveryAtom(environmentId));
      return deliverable(get(entriesAtom), get(sendingAtom), environmentId);
    }),
  );

  /** Keeps what the command decides on the device until the environment has it. */
  function keepUntilDelivered<
    I extends { readonly threadId: ThreadId; readonly commandId?: CommandId | undefined },
    CE,
  >(
    command: AtomCommand<Target<I>, { readonly sequence: number }, CE>,
    /** Null for a command that can only be sent while connected. */
    toDecision: (
      target: Target<I & { readonly commandId: CommandId }>,
      registry: AtomRegistry.AtomRegistry,
    ) => DeviceDecision | null,
  ): AtomCommand<Target<I>, { readonly sequence: number; readonly queued?: true }, CE | E> {
    const run = Effect.fn("DecisionOutbox.run")(function* (
      registry: AtomRegistry.AtomRegistry,
      { environmentId, input: given }: Target<I>,
    ) {
      const random = yield* SecureRandom.SecureRandom;
      const commandId = given.commandId ?? CommandId.make(yield* random.uuidV4());
      const target = { environmentId, input: { ...given, commandId } };
      const decision =
        (yield* DecisionOutboxStore) === null ||
        registry.get(input.exchangeSupportedAtom(environmentId)) === false
          ? null
          : toDecision(target, registry);
      if (decision === null) return yield* command.run(registry, target);

      const entry: PendingDecision = { environmentId, decision };
      setSending(registry, commandId, true);
      return yield* Effect.gen(function* () {
        const stored = yield* Effect.exit(
          update(registry, (current) => [
            ...current.filter((candidate) => !sameSubject(candidate, entry)),
            entry,
          ]),
        );
        const sent = yield* Effect.exit(command.run(registry, target));
        if (Exit.isSuccess(sent)) markAccepted(registry, decision);
        else if (saysNothingAboutTheChange(sent.cause) && Exit.isSuccess(stored)) {
          return { sequence: 0, queued: true as const };
        }
        yield* Effect.ignore(forget(registry, new Set([commandId])));
        return yield* sent;
      }).pipe(Effect.ensuring(Effect.sync(() => setSending(registry, commandId, false))));
    });
    return {
      label: command.label,
      run: (registry, target) =>
        run(registry, target).pipe(provideAtomRuntime(registry, input.runtime)),
    };
  }

  /** Takes back a decision that has not been delivered. */
  const undo = Effect.fn("DecisionOutbox.undo")(
    (registry: AtomRegistry.AtomRegistry, target: { readonly entry: PendingDecision }) =>
      forget(registry, new Set([target.entry.decision.command.commandId])).pipe(
        provideAtomRuntime(registry, input.runtime),
        Effect.asVoid,
      ),
  );

  return {
    keepUntilDelivered,
    checkIn,
    undo: { label: "environment-data:commands:thread:undo-decision", run: undo },
    pendingAtom: environmentEntriesAtom,
    acceptedAtom,
    refusedAtom,
    /** The refused decisions not shown yet; each is returned once. */
    takeRefused: (registry: AtomRegistry.AtomRegistry) => {
      const refused = registry.get(refusedAtom);
      if (refused.length > 0) registry.set(refusedAtom, []);
      return refused;
    },
  };
}
