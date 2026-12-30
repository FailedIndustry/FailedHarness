import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2OwnerTimeout,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  OWNER_UNREACHABLE_APPROVAL_NOTE,
  OWNER_UNREACHABLE_QUESTION_NOTE,
} from "./ownerTimeout.ts";
import * as OwnerTimeoutWorker from "./OwnerTimeoutWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "owner-timeout" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
/** A server's scheduler and worker, started when the test asks for them. */
const layerWorker = Layer.fresh(OwnerTimeoutWorker.layer.pipe(Layer.provide(Scheduler.layer)));

const question = {
  id: "answer",
  header: "Question",
  question: "Which one?",
  options: [],
} satisfies OrchestrationV2UserInputQuestion;

const createThread = Effect.fn(function* (
  name: string,
  ownerTimeout: OrchestrationV2OwnerTimeout | null,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId: ProjectId.make("project:owner-timeout"),
    title: name,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  if (ownerTimeout !== null) {
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`rule:${name}`),
      threadId,
      ownerTimeout,
    });
  }
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`session:${name}`),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderSessionId.make(`session:${name}`),
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
    ],
  });
  return threadId;
});

interface RequestShape {
  readonly kind: OrchestrationV2RuntimeRequest["kind"];
  readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly live?: { readonly supportsFeedback?: boolean; readonly readsTextAnswers?: boolean };
  readonly capability?: OrchestrationV2RuntimeRequest["responseCapability"];
}

const openRequest = Effect.fn(function* (
  name: string,
  shape: RequestShape,
  runId: RunId | null = null,
) {
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(`thread:${name}`);
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const nodeId = NodeId.make(`node:${name}`);
  const now = yield* DateTime.now;
  const base = {
    threadId,
    runId,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    startedAt: now,
    completedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`request:${name}`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: shape.kind,
          status: "pending",
          responseCapability: shape.capability ?? {
            type: "live",
            providerSessionId: ProviderSessionId.make(`session:${name}`),
            ...shape.live,
          },
          createdAt: now,
          resolvedAt: null,
        },
      },
      {
        id: EventId.make(`node:${name}`),
        type: "node.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          ...base,
          id: nodeId,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: shape.kind === "user_input" ? "user_input_request" : "approval_request",
          status: "waiting",
          countsForRun: false,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
        },
      },
      {
        id: EventId.make(`item:${name}`),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          ...base,
          id: TurnItemId.make(`item:${name}`),
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          updatedAt: now,
          requestId,
          ...(shape.kind === "user_input"
            ? { type: "user_input_request", questions: [...(shape.questions ?? [question])] }
            : { type: "approval_request", requestKind: "command" }),
        },
      },
    ],
  });
  return { threadId, requestId };
});

/** The recorded response, and what the thread shows for it. */
const outcome = Effect.fn(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projection = yield* projections.getThreadProjection(threadId);
  const request = projection.runtimeRequests.find((candidate) => candidate.id === requestId)!;
  const notices = projection.turnItems.flatMap((item) =>
    item.type === "system_notice" ? [item.message] : [],
  );
  return {
    projection,
    status: request.status,
    response: {
      decision: request.decision,
      feedback: request.feedback,
      answers: request.answers,
    },
    notices,
    told: projection.messages.map((message) => message.text),
  };
});

/** Applies the rule now: whether it acted, and the responses the provider would be sent. */
const elapse = Effect.fn(function* (threadId: ThreadId, requestId: RuntimeRequestId, attempt = 1) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const commandId = CommandId.make(`elapse:${requestId}:${attempt}`);
  const result = yield* orchestrator
    .dispatch({ type: "runtime-request.owner-timeout", commandId, threadId, requestId })
    .pipe(Effect.result);
  return {
    acted: Result.isSuccess(result),
    sent: (yield* outbox.listByCommandId(commandId)).flatMap(({ request }) =>
      request.type === "runtime-request.respond"
        ? [{ decision: request.decision, feedback: request.feedback, answers: request.answers }]
        : [],
    ),
  };
});

const recommending = (...labels: ReadonlyArray<string>) => ({
  ...question,
  options: labels.map((label) => ({ label, description: label })),
});
const suggestion = { ...question, initialAnswer: "Proposed" };
const closed = { ...question, allowCustomAnswer: false };
const approval = { kind: "command", live: { supportsFeedback: true } } satisfies RequestShape;
const plainApproval = { kind: "command" } satisfies RequestShape;
const agentQuestion = {
  kind: "user_input",
  live: { readsTextAnswers: true },
} satisfies RequestShape;
const formQuestion = { kind: "user_input" } satisfies RequestShape;
const declined = { decision: "decline" as const, feedback: undefined, answers: undefined };
const noted = {
  decision: undefined,
  feedback: undefined,
  answers: { answer: OWNER_UNREACHABLE_QUESTION_NOTE },
};

it.effect.each<{
  readonly name: string;
  readonly action: OrchestrationV2OwnerTimeout["action"];
  readonly shape: RequestShape;
  /** Null where the rule leaves the request waiting. */
  readonly sent: object | null;
  readonly told?: ReadonlyArray<string>;
}>([
  {
    name: "suggested sends the agent's own suggestion",
    action: "suggested",
    shape: { ...formQuestion, questions: [suggestion] },
    sent: { decision: undefined, feedback: undefined, answers: { answer: "Proposed" } },
  },
  {
    name: "suggested picks the one option labeled as recommended",
    action: "suggested",
    shape: { ...formQuestion, questions: [recommending("Postgres (Recommended)", "SQLite")] },
    sent: { ...noted, answers: { answer: "Postgres (Recommended)" } },
  },
  {
    name: "suggested does not choose between two recommended options",
    action: "suggested",
    shape: {
      ...agentQuestion,
      questions: [recommending("Postgres (Recommended)", "SQLite (Recommended)")],
    },
    sent: noted,
  },
  {
    name: "suggested continues where nothing is suggested",
    action: "suggested",
    shape: agentQuestion,
    sent: noted,
  },
  {
    name: "suggested continues where only one of two questions has a suggestion",
    action: "suggested",
    shape: { ...agentQuestion, questions: [suggestion, { ...question, id: "other" }] },
    sent: {
      ...noted,
      answers: { ...noted.answers, other: OWNER_UNREACHABLE_QUESTION_NOTE },
    },
  },
  {
    name: "suggested treats a blank editor as no suggestion",
    action: "suggested",
    shape: { ...formQuestion, questions: [{ ...question, initialAnswer: "" }] },
    sent: { ...declined, decision: "cancel" },
    told: [OWNER_UNREACHABLE_QUESTION_NOTE],
  },
  { name: "suggested never touches an approval", action: "suggested", shape: approval, sent: null },
  {
    name: "continue declines an approval and says why",
    action: "continue",
    shape: approval,
    sent: { ...declined, feedback: OWNER_UNREACHABLE_APPROVAL_NOTE },
  },
  {
    name: "continue tells an agent whose approvals take no feedback",
    action: "continue",
    shape: plainApproval,
    sent: declined,
    told: [OWNER_UNREACHABLE_APPROVAL_NOTE],
  },
  {
    name: "continue puts no note in a form's field",
    action: "continue",
    shape: formQuestion,
    sent: { ...declined, decision: "cancel" },
    told: [OWNER_UNREACHABLE_QUESTION_NOTE],
  },
  {
    name: "continue leaves a closed question its provider cannot cancel",
    action: "continue",
    shape: { ...agentQuestion, questions: [closed] },
    sent: null,
  },
  ...(["suggested", "continue", "stop"] as const).flatMap((action) => [
    {
      name: `${action} leaves a request answered by message`,
      action,
      shape: { kind: "user_input", capability: { type: "message" } } satisfies RequestShape,
      sent: null,
    },
    {
      name: `${action} leaves a request whose session is gone`,
      action,
      shape: {
        kind: "command",
        capability: { type: "not_resumable", reason: "The session ended." },
      } satisfies RequestShape,
      sent: null,
    },
  ]),
])("$name", ({ action, shape, sent, told = [] }) =>
  Effect.gen(function* () {
    yield* createThread("case", { action, afterMinutes: 5 });
    const { threadId, requestId } = yield* openRequest("case", shape);
    yield* TestClock.adjust("5 minutes");
    const elapsed = yield* elapse(threadId, requestId);
    const result = yield* outcome(threadId, requestId);
    assert.deepEqual(elapsed, { acted: sent !== null, sent: sent === null ? [] : [sent] });
    assert.equal(result.status, sent === null ? "pending" : "resolved");
    assert.lengthOf(result.notices, sent === null ? 0 : 1);
    assert.deepEqual(result.told, told);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stop ends the run without answering, and an answer after it is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* createThread("stop", { action: "stop", afterMinutes: 5 });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start:stop"),
      threadId,
      messageId: MessageId.make("message:stop"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const { requestId } = yield* openRequest("stop", approval, run.id);
    yield* TestClock.adjust("5 minutes");
    assert.deepEqual(yield* elapse(threadId, requestId), { acted: true, sent: [] });
    const result = yield* outcome(threadId, requestId);
    assert.equal(result.projection.runs[0]?.status, "interrupted");
    assert.lengthOf(result.notices, 1);
    const ordinals = result.projection.turnItems.map((item) => item.ordinal);
    assert.lengthOf(new Set(ordinals), ordinals.length);
    const late = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("late:stop"),
        threadId,
        requestId,
        decision: "accept",
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(late));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "does nothing before the deadline, after an owner's answer, or once the rule is off",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const rule = { action: "continue", afterMinutes: 5 } as const;
      yield* createThread("answered", rule);
      const answered = yield* openRequest("answered", agentQuestion);
      yield* createThread("off", rule);
      const off = yield* openRequest("off", agentQuestion);
      yield* TestClock.adjust("4 minutes");
      assert.isFalse((yield* elapse(answered.threadId, answered.requestId)).acted);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId: answered.threadId,
        requestId: answered.requestId,
        answers: { answer: "This one" },
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rule-off"),
        threadId: off.threadId,
        ownerTimeout: null,
      });
      yield* TestClock.adjust("1 minute");
      assert.isFalse((yield* elapse(answered.threadId, answered.requestId, 2)).acted);
      assert.isFalse((yield* elapse(off.threadId, off.requestId)).acted);
      const kept = yield* outcome(answered.threadId, answered.requestId);
      assert.deepEqual(kept.response.answers, { answer: "This one" });
      assert.deepEqual(kept.notices, []);
      assert.equal((yield* outcome(off.threadId, off.requestId)).status, "pending");
    }).pipe(Effect.provide(layerTest)),
);

const handled = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.pipe(
    Effect.flatMap((orchestrator) =>
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === threadId &&
            event.type === "runtime-request.updated" &&
            event.payload.status === "resolved",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      ),
    ),
  );

it.effect("fires at each request's own deadline and refuses the owner's later answer", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const first = yield* createThread("first", { action: "continue", afterMinutes: 5 });
    const second = yield* createThread("second", { action: "continue", afterMinutes: 15 });
    yield* createThread("waits", null);
    const waits = yield* openRequest("waits", agentQuestion);
    const { requestId } = yield* openRequest("first", agentQuestion);
    const later = yield* openRequest("second", agentQuestion);
    const firstHandled = yield* handled(first);
    const secondHandled = yield* handled(second);
    yield* TestClock.adjust("5 minutes");
    yield* Fiber.join(firstHandled);
    assert.equal((yield* outcome(second, later.requestId)).status, "pending");
    const late = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("late"),
        threadId: first,
        requestId,
        answers: { answer: "Too late" },
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(late));
    assert.deepEqual((yield* outcome(first, requestId)).response, noted);
    yield* TestClock.adjust("10 minutes");
    yield* Fiber.join(secondHandled);
    assert.equal((yield* outcome(waits.threadId, waits.requestId)).status, "pending");
  }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("a server that starts after the deadline handles the request it finds stored", () =>
  Effect.gen(function* () {
    const threadId = yield* createThread("restart", { action: "continue", afterMinutes: 60 });
    const { requestId } = yield* openRequest("restart", approval);
    yield* TestClock.adjust("2 hours");
    assert.equal((yield* outcome(threadId, requestId)).status, "pending");
    const restarted = yield* handled(threadId);
    yield* Effect.gen(function* () {
      yield* Fiber.join(restarted);
      const result = yield* outcome(threadId, requestId);
      assert.deepEqual(result.response, {
        ...declined,
        feedback: OWNER_UNREACHABLE_APPROVAL_NOTE,
      });
      assert.deepEqual(result.notices, [
        "No answer from you in 1 hour, so this thread's rule declined the request and told the agent to continue.",
      ]);
    }).pipe(Effect.provide(layerWorker));
  }).pipe(Effect.provide(layerTest)),
);
