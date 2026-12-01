import {
  EventId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorReportReactor from "./CoordinatorReportReactor.ts";

const NOW = DateTime.makeUnsafe("2026-11-29T12:00:00.000Z");
const COORDINATOR = ThreadId.make("coordinator");
const CHILD = ThreadId.make("child");
const RUN = RunId.make("run-1");
const FROM_COORDINATOR = MessageId.make("from-coordinator");
const FROM_OWNER = MessageId.make("from-owner");

const thread = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread =>
  ({
    id,
    title: id === COORDINATOR ? "Coordinator" : "Invoice export",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    ...(id === COORDINATOR ? { coordinator: true } : {}),
    ...overrides,
  }) as OrchestrationV2AppThread;

const run = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run =>
  ({
    id: RUN,
    ordinal: 1,
    userMessageId: FROM_COORDINATOR,
    status: "completed",
    ...overrides,
  }) as OrchestrationV2Run;

const request = (
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest =>
  ({
    id: RuntimeRequestId.make("request-1"),
    nodeId: NodeId.make("node-1"),
    kind: "user_input",
    status: "pending",
    ...overrides,
  }) as OrchestrationV2RuntimeRequest;

const runEvent = (payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
  id: EventId.make("event-run"),
  threadId: CHILD,
  occurredAt: NOW,
  type: "run.updated",
  payload,
});

const requestEvent = (payload: OrchestrationV2RuntimeRequest): OrchestrationV2DomainEvent => ({
  id: EventId.make("event-request"),
  threadId: CHILD,
  runId: RUN,
  occurredAt: NOW,
  type: "runtime-request.updated",
  payload,
});

const react = (
  event: OrchestrationV2DomainEvent,
  world: {
    readonly coordinator?: OrchestrationV2AppThread;
    readonly childRun?: OrchestrationV2Run;
    readonly coordinatorRuns?: ReadonlyArray<OrchestrationV2Run>;
  } = {},
) =>
  Effect.gen(function* () {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const threads = new Map([
      [COORDINATOR, world.coordinator ?? thread(COORDINATOR)],
      [CHILD, thread(CHILD)],
    ]);
    const messages = new Map<MessageId, OrchestrationV2ConversationMessage>([
      [
        FROM_COORDINATOR,
        { id: FROM_COORDINATOR, senderThreadId: COORDINATOR } as OrchestrationV2ConversationMessage,
      ],
      [FROM_OWNER, { id: FROM_OWNER } as OrchestrationV2ConversationMessage],
    ]);
    const layer = CoordinatorReportReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (id) => Effect.succeed(threads.get(id) ?? null),
            getThreadRecords: (id) =>
              Effect.succeed({
                thread: threads.get(id)!,
                runs: id === CHILD ? [world.childRun ?? run()] : (world.coordinatorRuns ?? []),
              } as never),
            getMessagesById: (_threadId, ids) =>
              Effect.succeed(
                new Map(ids.flatMap((id) => (messages.has(id) ? [[id, messages.get(id)!]] : []))),
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({} as never);
            },
            streamDomainEvents: Stream.empty,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* (yield* CoordinatorReportReactor.CoordinatorReportReactor).handle(event);
    }).pipe(Effect.provide(layer));
    return dispatched;
  });

describe("CoordinatorReportReactor", () => {
  it.effect("wakes the coordinator when a turn it started finishes or fails", () =>
    Effect.gen(function* () {
      for (const status of ["completed", "failed"] as const) {
        const [wake] = yield* react(runEvent(run({ status })), {
          childRun: run({ status }),
        });
        assert.strictEqual(wake?.type, "message.dispatch");
        if (wake?.type !== "message.dispatch") return;
        assert.strictEqual(wake.threadId, COORDINATOR);
        assert.deepStrictEqual(wake.dispatchMode, { type: "queue_after_active" });
        assert.strictEqual(wake.notification?.outcome, status);
        assert.include(wake.text, "threadId child");
      }
    }),
  );

  it.effect("stays quiet for turns it did not start and for coordinators that are gone", () =>
    Effect.gen(function* () {
      const fromOwner = run({ userMessageId: FROM_OWNER });
      assert.lengthOf(yield* react(runEvent(fromOwner), { childRun: fromOwner }), 0);
      assert.lengthOf(
        yield* react(runEvent(run()), {
          coordinator: thread(COORDINATOR, { settledOverride: "settled" }),
        }),
        0,
      );
      assert.lengthOf(yield* react(runEvent(run({ status: "running" }))), 0);
    }),
  );

  it.effect("relays a pending question and withdraws the wake once it is answered", () =>
    Effect.gen(function* () {
      const [ask] = yield* react(requestEvent(request()));
      assert.strictEqual(ask?.type, "message.dispatch");
      if (ask?.type !== "message.dispatch") return;
      assert.include(ask.text, "t3_pending_request");

      const queued = run({
        id: RunId.make("wake-run"),
        status: "queued",
        userMessageId: ask.messageId,
      });
      const [cancel] = yield* react(requestEvent(request({ status: "resolved" })), {
        coordinatorRuns: [queued],
      });
      assert.deepInclude(cancel, { type: "queued-run.cancel", runId: queued.id });

      assert.lengthOf(yield* react(requestEvent(request({ kind: "auth_refresh" }))), 0);
    }),
  );
});
