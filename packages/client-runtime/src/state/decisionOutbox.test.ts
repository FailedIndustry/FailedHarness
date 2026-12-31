import { expect, it } from "@effect/vitest";
import {
  CommandId,
  type DeviceDecisionResult,
  DeviceExchangeInput,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { readDeviceRequest, sealDeviceReply } from "@t3tools/shared/devicePacket";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Atom, AtomRegistry } from "effect/reactivity";

import { type PreparedConnection, PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { DecisionOutboxStore, makeDecisionOutboxStore } from "../platform/decisionOutboxStore.ts";
import {
  DevicePacketError,
  DevicePackets,
  type DevicePacketsShape,
} from "../platform/devicePackets.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import * as RpcHttp from "../rpc/http.ts";
import { createDecisionOutbox } from "./decisionOutbox.ts";
import { type AtomCommand, provideAtomRuntime } from "./runtime.ts";

const environmentId = EnvironmentId.make("home");
const threadId = ThreadId.make("thread");
const requestId = RuntimeRequestId.make("request");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Home",
  httpBaseUrl: "https://home.example.test",
  wsBaseUrl: "wss://home.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId,
  label: "Home",
  httpBaseUrl: target.httpBaseUrl,
  socketUrl: target.wsBaseUrl,
  httpAuthorization: null,
  target,
};
const PACKET_KEY = new Uint8Array(32).fill(3);
const ROUTE = {
  environmentId,
  host: "home.example.test",
  port: 443,
  sessionId: "0f8a2c54-9d1e-4b7a-8c3d-5e6f70819203",
  key: Base64Url.encode(PACKET_KEY),
};
const decodeInput = Schema.decodeUnknownSync(DeviceExchangeInput);

type Reply = "unreachable" | ReadonlyArray<Omit<DeviceDecisionResult, "commandId">>;
interface Respond {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly decision: "accept" | "decline";
  readonly commandId?: CommandId | undefined;
}

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

let randomCalls = 0;

const makeHarness = Effect.fn("TestDecisionOutbox.make")(function* (options?: {
  readonly storage?: { value: string | null };
  readonly supported?: boolean | null;
  /** Answers a sealed packet; undefined is silence. */
  readonly packet?: (body: unknown) => unknown;
  readonly direct?: (input: Respond) => Effect.Effect<{ readonly sequence: number }, Refused>;
}) {
  const storage = options?.storage ?? { value: null };
  const store = makeDecisionOutboxStore((next) =>
    Effect.sync(() => {
      storage.value = next(storage.value) ?? storage.value;
    }),
  );
  const prepared = yield* SubscriptionRef.make(Option.none<PreparedConnection>());
  const exchanges = yield* Queue.unbounded<{
    readonly input: DeviceExchangeInput;
    readonly reply: (reply: Reply) => void;
  }>();
  const sleeps = yield* Queue.unbounded<{ readonly ms: number; readonly wake: () => void }>();
  const clock = yield* Clock.Clock;
  const fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      void new Response(init?.body).json().then((body) => {
        const input = decodeInput(body);
        Queue.offerUnsafe(exchanges, {
          input,
          reply: (reply) =>
            reply === "unreachable"
              ? reject(new TypeError("Network request failed"))
              : resolve(
                  Response.json({
                    results: input.decisions.map((decision, index) => ({
                      commandId: decision.command.commandId,
                      ...reply[index],
                    })),
                  }),
                ),
        });
      });
    })) as typeof globalThis.fetch;
  const packets: Array<unknown> = [];
  const devicePackets: DevicePacketsShape = {
    routeTo: () => Effect.succeedSome(ROUTE),
    passKey: Effect.succeed("unused"),
    acceptPass: () => Effect.void,
    exchange: ({ packet }) =>
      Effect.suspend(() => {
        const request = readDeviceRequest(packet)!;
        const { body } = request.open(PACKET_KEY)!;
        packets.push(body);
        const answer = options?.packet?.(body);
        return answer === undefined
          ? Effect.fail(new DevicePacketError({ cause: "silence" }))
          : Effect.succeed(sealDeviceReply(PACKET_KEY, request.nonce, new Uint8Array(24), answer)!);
      }),
  };
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
            target,
            prepared,
          } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
      ),
      Layer.succeed(DecisionOutboxStore, store),
      Layer.succeed(DevicePackets, options?.packet ? devicePackets : null),
      Layer.succeed(Clock.Clock, {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) =>
          Effect.callback<void>((resume) => {
            Queue.offerUnsafe(sleeps, {
              ms: Duration.toMillis(duration),
              wake: () => resume(Effect.void),
            });
          }),
      }),
      RpcHttp.layerRemoteHttpClient(fetch),
    ),
  );
  const outbox = createDecisionOutbox({
    runtime,
    exchangeSupportedAtom: () => Atom.make<boolean | null>(options?.supported ?? null),
  });
  const respond: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Respond },
    { readonly sequence: number },
    Refused | EnvironmentRpcUnavailableError
  > = {
    label: "respond",
    run: (_registry, { input }) =>
      options?.direct?.(input) ??
      Effect.fail(
        new EnvironmentRpcUnavailableError({ environmentId, message: "Home is not connected." }),
      ),
  };
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const pendingAtom = outbox.pendingAtom(environmentId);
  registry.mount(pendingAtom);
  return {
    outbox,
    registry,
    runtime,
    pendingAtom,
    prepared,
    exchanges,
    packets,
    stored: store.update((entries) => entries),
    /** Ends the next wait of this length; the request timeout sleeps on the same clock. */
    passBackoff: (ms: number) =>
      Stream.fromQueue(sleeps).pipe(
        Stream.filter((sleep) => sleep.ms === ms),
        Stream.runHead,
        Effect.map((sleep) => Option.getOrThrow(sleep).wake()),
      ),
    respond: (decision: Respond["decision"], id = requestId) =>
      outbox
        .keepUntilDelivered(respond, ({ input }) => ({
          command: { type: "runtime-request.respond", ...input },
        }))
        .run(registry, { environmentId, input: { threadId, requestId: id, decision } }),
    connect: SubscriptionRef.set(prepared, Option.some(PREPARED)),
    nothingPending: Effect.callback<void>((resume) => {
      const check = () => {
        if (registry.get(pendingAtom).length > 0) return;
        unsubscribe();
        resume(Effect.void);
      };
      const unsubscribe = registry.subscribe(pendingAtom, check);
      check();
    }),
  };
});

it.effect("sends an approval tapped offline as soon as a route is known", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    expect(yield* h.respond("accept")).toEqual({ sequence: 0, queued: true });
    const [entry] = yield* h.stored;
    expect(h.registry.get(h.pendingAtom)).toEqual([entry]);

    yield* h.connect;
    const sent = yield* Queue.take(h.exchanges);
    expect(sent.input.decisions).toEqual([entry!.decision]);
    sent.reply([{ status: "accepted" }]);
    yield* h.nothingPending;
    expect(yield* h.stored).toEqual([]);
    expect([...h.registry.get(h.outbox.acceptedAtom)]).toEqual([requestId]);
  }).pipe(Effect.scoped),
);

it.effect("sends the same decision again until the environment answers", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.respond("accept");
    yield* h.connect;
    const first = yield* Queue.take(h.exchanges);
    first.reply("unreachable");
    yield* h.passBackoff(1_000);
    const second = yield* Queue.take(h.exchanges);
    expect(second.input).toEqual(first.input);
    second.reply([{ status: "retry" }]);
    yield* h.passBackoff(2_000);
    const third = yield* Queue.take(h.exchanges);
    expect(third.input).toEqual(first.input);
    third.reply([{ status: "accepted" }]);
    yield* h.nothingPending;
  }).pipe(Effect.scoped),
);

it.effect("sends a decision made before a restart", () =>
  Effect.gen(function* () {
    const storage = { value: null as string | null };
    const before = yield* makeHarness({ storage });
    yield* before.respond("decline");
    before.registry.dispose();
    const after = yield* makeHarness({ storage });
    yield* after.connect;
    const sent = yield* Queue.take(after.exchanges);
    expect(sent.input.decisions).toMatchObject([{ command: { decision: "decline", requestId } }]);
    sent.reply([{ status: "accepted" }]);
    yield* after.nothingPending;
  }).pipe(Effect.scoped),
);

it.effect("hands back a decision the environment refuses", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.respond("accept");
    yield* h.connect;
    const sent = yield* Queue.take(h.exchanges);
    sent.reply([{ status: "refused", reason: "Already answered." }]);
    yield* h.nothingPending;
    expect(h.outbox.takeRefused(h.registry)).toMatchObject([
      { reason: "Already answered.", decision: { command: { requestId } } },
    ]);
    expect(h.outbox.takeRefused(h.registry)).toEqual([]);
    expect([...h.registry.get(h.outbox.acceptedAtom)]).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("keeps the last decision on a request, and none that was taken back", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const other = RuntimeRequestId.make("other");
    yield* h.respond("accept");
    yield* h.respond("accept", other);
    yield* h.respond("decline");
    const undone = (yield* h.stored).find(
      ({ decision: { command } }) => "requestId" in command && command.requestId === other,
    );
    yield* h.outbox.undo.run(h.registry, { entry: undone! });
    yield* h.connect;
    const sent = yield* Queue.take(h.exchanges);
    expect(sent.input.decisions).toMatchObject([{ command: { requestId, decision: "decline" } }]);
    sent.reply([{ status: "accepted" }]);
    yield* h.nothingPending;
  }).pipe(Effect.scoped),
);

it.effect("sends once while connected, and keeps nothing", () =>
  Effect.gen(function* () {
    const answered = yield* Deferred.make<{ readonly sequence: number }>();
    const sending = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      direct: () =>
        Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(answered))),
    });
    yield* h.connect;
    const tap = yield* Effect.forkChild(h.respond("accept"), { startImmediately: true });
    // Stored before it is sent, so an app closed now still delivers it.
    yield* Deferred.await(sending);
    expect(yield* h.stored).toHaveLength(1);
    yield* Deferred.succeed(answered, { sequence: 7 });
    expect(yield* Fiber.join(tap)).toEqual({ sequence: 7 });
    expect(yield* h.stored).toEqual([]);
    expect(yield* Queue.size(h.exchanges)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("checks in once from the background with what waits, and reads the brief", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.respond("accept");
    const checkIn = yield* Effect.forkChild(
      h.outbox
        .checkIn(h.registry, environmentId, Effect.succeed(PREPARED), {
          finishedSince: "2026-12-30T00:00:00.000Z",
        })
        .pipe(provideAtomRuntime(h.registry, h.runtime)),
      { startImmediately: true },
    );
    const sent = yield* Queue.take(h.exchanges);
    expect(sent.input).toMatchObject({
      decisions: [{ command: { requestId } }],
      brief: { finishedSince: "2026-12-30T00:00:00.000Z" },
    });
    sent.reply([{ status: "accepted" }]);
    yield* Fiber.join(checkIn);
    expect(yield* h.stored).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("sends by packet at once, before any route is prepared", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ packet: () => ({ results: ["accepted"] }) });
    yield* h.respond("accept");
    yield* h.nothingPending;
    expect(h.packets).toMatchObject([{ decisions: [{ command: { requestId } }] }]);
    expect([...h.registry.get(h.outbox.acceptedAtom)]).toEqual([requestId]);
    expect(yield* Queue.size(h.exchanges)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("hands back a decision refused by packet, with its reason", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({
      packet: () => ({ results: [{ refused: "Already answered." }] }),
    });
    yield* h.respond("accept");
    yield* h.nothingPending;
    expect(h.outbox.takeRefused(h.registry)).toMatchObject([{ reason: "Already answered." }]);
  }).pipe(Effect.scoped),
);

it.effect("uses HTTPS when packets get no answer, and keeps the decision until then", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ packet: () => undefined });
    yield* h.respond("accept");
    yield* h.passBackoff(1_000);
    expect(yield* h.stored).toHaveLength(1);
    yield* h.connect;
    const sent = yield* Queue.take(h.exchanges);
    expect(sent.input.decisions).toMatchObject([{ command: { requestId } }]);
    sent.reply([{ status: "accepted" }]);
    yield* h.nothingPending;
  }).pipe(Effect.scoped),
);

it.effect("checks in by packet without preparing a connection", () =>
  Effect.gen(function* () {
    const brief = { asOf: "2026-12-31T00:00:00.000Z", waiting: [], finished: [] };
    const h = yield* makeHarness({ packet: () => ({ results: [], brief }) });
    const answer = yield* h.outbox
      .checkIn(h.registry, environmentId, Effect.die("prepared a connection"), {})
      .pipe(provideAtomRuntime(h.registry, h.runtime));
    expect(answer).toEqual(brief);
  }).pipe(Effect.scoped),
);

it.effect("reports a refusal while connected instead of keeping the decision", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ direct: () => Effect.fail(new Refused()) });
    expect(Exit.isFailure(yield* Effect.exit(h.respond("accept")))).toBe(true);
    expect(yield* h.stored).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("does not promise delivery to a server that cannot take it", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ supported: false });
    expect(Exit.isFailure(yield* Effect.exit(h.respond("accept")))).toBe(true);
    expect(yield* h.stored).toEqual([]);
  }).pipe(Effect.scoped),
);
