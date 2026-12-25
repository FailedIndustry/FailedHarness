import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Wakes a coordinator when a turn it asked for ends or stops for the owner, so it can tell the
 * owner without being asked. Only turns the coordinator's own message started report, whether in
 * a thread, in a project coordinator it messaged, or in the deep thread it asked up.
 */
export class CoordinatorReportReactor extends Context.Service<
  CoordinatorReportReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/project/CoordinatorReportReactor") {}

const SENT_CHARS = 600;
const REPLY_CHARS = 1_500;
const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const REPORTED_RUN_STATUSES = new Set(["completed", "failed"]);
// Credential refreshes and dynamic tool calls are the runtime's, not the owner's, to answer.
const OWNER_REQUEST_KINDS = new Set([
  "user_input",
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

const isLive = (thread: OrchestrationV2AppThread) =>
  thread.archivedAt === null && thread.deletedAt === null && thread.settledOverride !== "settled";

const requestWakeId = (coordinatorId: ThreadId, request: OrchestrationV2RuntimeRequest) =>
  MessageId.make(`message:coordinator-request:${coordinatorId}:${request.id}`);

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  /** The live coordinator whose message started this run of `threadId`, if one did. */
  const coordinatorOf = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId | undefined) {
    const thread = yield* projections.findThread(threadId);
    // Subagents report to their own parent.
    if (thread === null || thread.lineage.parentThreadId !== null) return null;
    const { runs } = yield* projections.getThreadRecords(
      threadId,
      ["runs"],
      runId === undefined ? { latestRunLimit: 1 } : { runIds: [runId] },
    );
    const run = runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
    if (run === undefined) return null;
    const messages = yield* projections.getMessagesById(threadId, [run.userMessageId]);
    const sent = messages.get(run.userMessageId);
    if (sent?.senderThreadId === undefined) return null;
    // A coordinator reporting to itself would loop.
    if (sent.senderThreadId === threadId) return null;
    const coordinator = yield* projections.findThread(sent.senderThreadId);
    if (coordinator?.coordinator !== true || !isLive(coordinator)) return null;
    return { thread, run, coordinator, sent: sent.text };
  });

  const wake = (input: {
    readonly key: string;
    readonly coordinatorId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly outcome: "completed" | "failed" | "updated";
    readonly summary: string;
  }) =>
    engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:coordinator-report:${input.key}`),
      threadId: input.coordinatorId,
      messageId: input.messageId,
      text: input.text,
      notification: {
        source: { kind: "system" },
        outcome: input.outcome,
        summary: input.summary,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });

  /**
   * What the coordinator said in this run and what the thread said back, so a conversation over
   * several rounds keeps both sides without the coordinator reading the thread again.
   */
  const exchangeOf = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    const { messages, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["user_input_request", "error"],
      },
    );
    const ordered = turnItems.toSorted((a, b) => a.ordinal - b.ordinal);
    const asked = ordered.findLast((item) => item.type === "user_input_request");
    const { runtimeRequests } =
      asked?.type === "user_input_request"
        ? yield* projections.getThreadRecords(threadId, ["runtimeRequests"], {
            runtimeRequestStatuses: ["resolved"],
          })
        : { runtimeRequests: [] };
    const answered =
      asked?.type === "user_input_request"
        ? runtimeRequests.find((request) => request.id === asked.requestId)?.answers
        : undefined;
    const failure = ordered.findLast((item) => item.type === "error");
    return {
      reply: messages.findLast((message) => message.text.trim() !== "")?.text ?? null,
      question:
        asked?.type === "user_input_request" && answered !== undefined
          ? `${asked.questions.map((question) => question.question).join(" ")} Answered: ${Object.values(answered).map(String).join("; ")}`
          : null,
      failure: failure?.type === "error" ? failure.failure.message : null,
    };
  });

  const reportRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const found = yield* coordinatorOf(threadId, runId);
    if (found === null || found.run.id !== runId) return;
    const { thread, run, coordinator, sent } = found;
    const failed = run.status === "failed";
    const key = `${coordinator.id}:${run.id}`;
    const exchange = yield* exchangeOf(threadId, run);
    const answer = failed
      ? `It failed: ${exchange.failure ?? "no reason was recorded."}`
      : `It answered: ${exchange.reply === null ? "nothing." : `"${clip(exchange.reply, REPLY_CHARS)}"`}`;
    yield* wake({
      key,
      coordinatorId: coordinator.id,
      messageId: MessageId.make(`message:coordinator-report:${key}`),
      text: [
        `Thread "${thread.title}" (threadId ${thread.id}) ${failed ? "failed" : "finished its turn"} on what you sent it.`,
        `You said: "${clip(sent, SENT_CHARS)}"`,
        ...(exchange.question === null ? [] : [`It asked: ${exchange.question}`]),
        answer,
        "Check it is on track; steer, answer or stop it if not. If this ends work the owner asked for, tell them with notify_owner, as your instructions say.",
      ].join("\n"),
      outcome: failed ? "failed" : "completed",
      summary: `"${thread.title}" ${failed ? "failed" : "finished"}`,
    });
  });

  const cancelRequestWake = Effect.fnUntraced(function* (
    coordinatorId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const messageId = requestWakeId(coordinatorId, request);
    const { runs } = yield* projections.getThreadRecords(coordinatorId, ["runs"], {
      runStatuses: ["queued"],
    });
    const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
    if (queued === undefined) return;
    yield* engine.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:coordinator-request-cancel:${coordinatorId}:${request.id}`),
      threadId: coordinatorId,
      runId: queued.id,
    });
  });

  const reportRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId | undefined,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (!OWNER_REQUEST_KINDS.has(request.kind)) return;
    const found = yield* coordinatorOf(threadId, runId);
    if (found === null) return;
    const { thread, coordinator } = found;
    // Answered or dismissed before the coordinator got to it: the wake would be stale.
    if (request.status !== "pending") return yield* cancelRequestWake(coordinator.id, request);
    const question = request.kind === "user_input";
    yield* wake({
      key: `${coordinator.id}:${request.id}`,
      coordinatorId: coordinator.id,
      messageId: requestWakeId(coordinator.id, request),
      text: question
        ? `Thread "${thread.title}" (threadId ${thread.id}) asked a question and waits for it. Read it with t3_pending_request action read, threadId ${thread.id}, requestId ${request.id}. Answer it with action respond if the owner's request and context settle it; otherwise escalate it as your instructions say and answer once you hear back. If it is no longer pending, it was answered.`
        : `Thread "${thread.title}" (threadId ${thread.id}) is waiting for the owner to approve a ${request.kind} request. You cannot approve it. Tell the owner with notify_owner what it waits for.`,
      outcome: "updated",
      summary: `"${thread.title}" needs you`,
    });
  });

  // Runs for every domain event; most return before reading anything.
  const handle: CoordinatorReportReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!REPORTED_RUN_STATUSES.has(event.payload.status)) return;
        return yield* reportRun(event.threadId, event.payload.id);
      }
      if (event.type === "runtime-request.updated") {
        return yield* reportRequest(event.threadId, event.runId, event.payload);
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting to the project coordinator failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: CoordinatorReportReactor["Service"]["start"] = Effect.fn(
    "CoordinatorReportReactor.start",
  )(function* () {
    // Per thread, so a request's cancel never overtakes its own wake.
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "run.updated" || event.type === "runtime-request.updated"
          ? reactions.run(event.threadId, handle(event))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("coordinator report event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies CoordinatorReportReactor["Service"];
});

export const layer = Layer.effect(CoordinatorReportReactor, make);
