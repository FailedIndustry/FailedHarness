import {
  EventId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  NodeId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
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
const FOLLOW_UP = MessageId.make("follow-up");
const FROM_ITSELF = MessageId.make("from-itself");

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
    readonly child?: OrchestrationV2AppThread;
    readonly childRun?: OrchestrationV2Run;
    readonly coordinatorRuns?: ReadonlyArray<OrchestrationV2Run>;
    readonly reply?: string;
    readonly turnItems?: ReadonlyArray<unknown>;
    readonly resolved?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  } = {},
) =>
  Effect.gen(function* () {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const threads = new Map([
      [COORDINATOR, world.coordinator ?? thread(COORDINATOR)],
      [CHILD, world.child ?? thread(CHILD)],
    ]);
    const messages = new Map<MessageId, OrchestrationV2ConversationMessage>([
      [
        FROM_COORDINATOR,
        {
          id: FROM_COORDINATOR,
          senderThreadId: COORDINATOR,
          text: "Add a CSV export button.",
        } as OrchestrationV2ConversationMessage,
      ],
      [
        FOLLOW_UP,
        {
          id: FOLLOW_UP,
          senderThreadId: COORDINATOR,
          text: "Now add a PDF export too.",
        } as OrchestrationV2ConversationMessage,
      ],
      [FROM_OWNER, { id: FROM_OWNER } as OrchestrationV2ConversationMessage],
      [
        FROM_ITSELF,
        {
          id: FROM_ITSELF,
          senderThreadId: CHILD,
          text: "Note to self.",
        } as OrchestrationV2ConversationMessage,
      ],
    ]);
    const layer = CoordinatorReportReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            findThread: (id) => Effect.succeed(threads.get(id) ?? null),
            getThreadRecords: (id, _fields, filter) =>
              Effect.succeed(
                (filter?.messageRunIds !== undefined
                  ? {
                      messages: world.reply === undefined ? [] : [{ text: world.reply }],
                      turnItems: world.turnItems ?? [],
                    }
                  : filter?.runtimeRequestStatuses !== undefined
                    ? { runtimeRequests: world.resolved ?? [] }
                    : {
                        thread: threads.get(id)!,
                        runs:
                          id === CHILD ? [world.childRun ?? run()] : (world.coordinatorRuns ?? []),
                      }) as never,
              ),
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

  it.effect(
    "wakes the coordinator with what it said and what the thread said back, each round",
    () =>
      Effect.gen(function* () {
        const [first] = yield* react(runEvent(run()), { reply: "Added it in PR #5." });
        assert.strictEqual(first?.type, "message.dispatch");
        if (first?.type !== "message.dispatch") return;
        assert.include(first.text, 'You said: "Add a CSV export button."');
        assert.include(first.text, 'It answered: "Added it in PR #5."');

        const second = run({ id: RunId.make("run-2"), ordinal: 2, userMessageId: FOLLOW_UP });
        const [next] = yield* react(runEvent(second), {
          childRun: second,
          reply: "PDF export added to PR #5.",
          turnItems: [
            {
              type: "user_input_request",
              ordinal: 1,
              requestId: RuntimeRequestId.make("request-1"),
              questions: [{ id: "size", question: "Which page size?" }],
            },
          ],
          resolved: [request({ status: "resolved", answers: { size: "A4" } })],
        });
        if (next?.type !== "message.dispatch") return assert.fail("no second wake");
        assert.notStrictEqual(next.messageId, first.messageId);
        assert.include(next.text, 'You said: "Now add a PDF export too."');
        assert.include(next.text, "It asked: Which page size? Answered: A4");
        assert.include(next.text, 'It answered: "PDF export added to PR #5."');

        const failed = run({ status: "failed" });
        const [failure] = yield* react(runEvent(failed), {
          childRun: failed,
          turnItems: [{ type: "error", ordinal: 1, failure: { message: "No workspace folder." } }],
        });
        if (failure?.type !== "message.dispatch") return assert.fail("no failure wake");
        assert.include(failure.text, "It failed: No workspace folder.");
      }),
  );

  it.effect(
    "wakes a project coordinator with the pairing when the deep thread answers what it asked up",
    () =>
      Effect.gen(function* () {
        const deepThread = thread(CHILD, { title: "Deep thread", quickAnswers: true });
        const [wake] = yield* react(runEvent(run()), {
          child: deepThread,
          reply: "Yes, share the auth library.",
        });
        if (wake?.type !== "message.dispatch") return assert.fail("no wake");
        assert.strictEqual(wake.threadId, COORDINATOR);
        assert.include(wake.text, 'Thread "Deep thread" (threadId child) finished its turn');
        assert.include(wake.text, 'You said: "Add a CSV export button."');
        assert.include(wake.text, 'It answered: "Yes, share the auth library."');

        // A thread never reports a turn to itself, which would loop.
        const own = run({ userMessageId: FROM_ITSELF });
        assert.lengthOf(yield* react(runEvent(own), { child: deepThread, childRun: own }), 0);

        // The deep thread is not woken by what it handed on: the coordinator tells the owner.
        assert.lengthOf(
          yield* react(runEvent(run()), {
            coordinator: thread(COORDINATOR, {
              title: "Deep thread",
              coordinator: false,
              quickAnswers: true,
            }),
            child: thread(CHILD, { title: "Coordinator", coordinator: true }),
            reply: "Started Invoice export from main.",
          }),
          0,
        );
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
