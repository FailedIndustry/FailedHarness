import {
  CommandId,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  type ProviderOptionSelection,
  type OrchestrationV2RuntimeRequest,
  type RunId,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ACTIVE_RUN_STATUSES, latestRun } from "../project/threadState.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

const QUICK_THREAD_TITLE = "Quick answers";
/** A fresh thread after this many questions keeps the context, and so each answer, short. */
const MAX_QUESTIONS = 20;
const STATUS_CHARS = 6_000;
const LATEST_CHARS = 200;
/** Says what the list leaves out, or the model reports those threads as not existing. */
const BRIEF_HEADING =
  "Every project and its active threads now (not listed: settled threads, coordinators and this quick answers thread):";
/** Starts the agent's session before the first question, which otherwise waits about 5 s for it. */
const WARM_UP = "The owner just called and has not asked anything yet. Reply with only: Ready.";

export class QuickAnswersError extends Schema.TaggedError<QuickAnswersError>()(
  "QuickAnswersError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const isQuickAnswersError = Schema.is(QuickAnswersError);

/** How a run that outlived the wait ended. */
export type LateAnswer = { readonly answer: string } | { readonly failed: string };

export type QuickAnswer =
  | {
      readonly status: "answered";
      readonly answer: string;
      /** Why another model answered, when the quick one is unavailable. */
      readonly note?: string;
    }
  | { readonly status: "failed"; readonly error: string }
  | {
      readonly status: "working";
      /** What it has said so far, if anything. */
      readonly partial: string | null;
      readonly note?: string;
      /** Waits for the answer, however long the run takes. */
      readonly landed: Effect.Effect<LateAnswer>;
    };

export class QuickAnswers extends Context.Service<
  QuickAnswers,
  {
    /** Follows the quick thread: `ask` hears when a run ends, and what it asks to do is declined. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Answers a question with the quick model in one warm thread that can only read, waiting at most
     * `answerWithin`. A run still going by then is returned as working, with what it said so far.
     */
    readonly ask: (question: string) => Effect.Effect<QuickAnswer>;
    /** Opens the thread and starts its session, so the first question of a call finds it running. */
    readonly warm: Effect.Effect<void>;
  }
>()("t3/voiceCall/QuickAnswers") {}

const sameSelection = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId &&
  a.model === b.model &&
  JSON.stringify(a.options ?? []) === JSON.stringify(b.options ?? []);

/**
 * Agents name the same reasoning control differently (Antigravity has sent both `thinking_level`
 * and `thought_level`); a session skips an option id it does not list, so use the model's own.
 */
const matchReasoningOptions = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  model: ServerProviderModel,
): ReadonlyArray<ProviderOptionSelection> | undefined => {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  return options?.map((option) => {
    if (descriptors.some((descriptor) => descriptor.id === option.id)) return option;
    const reasoning = descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        descriptor.role === "reasoning" &&
        descriptor.options.some((choice) => choice.id === option.value),
    );
    return reasoning === undefined ? option : { ...option, id: reasoning.id };
  });
};

export const makeWith = Effect.fn("QuickAnswers.makeWith")(function* (options: {
  readonly answerWithin: Duration.Input;
}) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const coordinators = yield* ProjectCoordinator.ProjectCoordinator;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const opening = yield* Semaphore.make(1);
  /** By `threadId:runId`: resolves with the run's final status once it ends. */
  const waiters = new Map<string, Deferred.Deferred<string>>();
  let current: ThreadId | null = null;
  let warming: RunId | null = null;

  const fail = (reason: string) => (cause: unknown) => new QuickAnswersError({ reason, cause });

  /**
   * T3's own tools run unasked in both modes, and T3 refuses this thread the ones that change
   * something. In Auto the agent also runs the commands its own review passes, such as `git log`.
   * Whatever still asks is declined in `start`.
   */
  const runtimeModeOf = (provider: ServerProvider | undefined): RuntimeMode =>
    provider?.supportedRuntimeModes?.includes("auto") === true ? "auto" : "auto-accept-edits";

  /** The quick model when its instance can run it, else the default model, saying why. */
  const chooseModel = Effect.fn("QuickAnswers.chooseModel")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(fail("Could not read settings.")),
    );
    const wanted = settings.voiceCalls.quickModelSelection;
    const providers = yield* registry.getProviders;
    const provider = providers.find((candidate) => candidate.instanceId === wanted.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === wanted.model);
    if (
      provider !== undefined &&
      model !== undefined &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider)
    ) {
      const matched = matchReasoningOptions(wanted.options, model);
      return {
        selection: matched === undefined ? wanted : { ...wanted, options: matched },
        runtimeMode: runtimeModeOf(provider),
        note: undefined,
      };
    }
    const fallback = settings.defaultModelSelection;
    const missing =
      provider === undefined
        ? `there is no ${wanted.instanceId} provider`
        : model === undefined
          ? `${wanted.instanceId} does not offer ${wanted.model}`
          : `${wanted.instanceId} is not available`;
    if (fallback === null)
      return yield* new QuickAnswersError({
        reason: `The quick answers model can't run (${missing}), and no default model is set.`,
      });
    return {
      selection: fallback,
      runtimeMode: runtimeModeOf(
        providers.find((candidate) => candidate.instanceId === fallback.instanceId),
      ),
      note: `The quick answers model can't run (${missing}), so the default model, ${fallback.model}, answered.`,
    };
  });

  const workspaceMissing = Effect.fn("QuickAnswers.workspaceMissing")(function* (
    threadId: ThreadId,
  ) {
    const root = yield* threadWorkspaceRoot(threadId).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      Effect.provideService(ProjectService.ProjectService, projects),
    );
    if (root === undefined) return false;
    return yield* fileSystem.stat(root).pipe(
      Effect.map((stat) => stat.type !== "Directory"),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
    );
  });

  const retire = (threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.flatMap((id) =>
        threads.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`quick-answers-retire:${id}`),
          threadId,
        }),
      ),
      Effect.catch((cause) => Effect.logWarning("Could not settle the old quick thread.", cause)),
    );

  /** Whether the thread can take the next question, or should be retired for a fresh one. */
  const usable = Effect.fn("QuickAnswers.usable")(function* (
    threadId: ThreadId,
    selection: ModelSelection,
    runtimeMode: RuntimeMode,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return "gone" as const;
    if (shell.archivedAt !== null || shell.settledOverride === "settled") return "gone" as const;
    const { run } = yield* latestRun(projections, threadId);
    // A question still running there is answered there; only a quiet thread is replaced.
    if (run !== undefined && ACTIVE_RUN_STATUSES.has(run.status)) return "usable" as const;
    if (!sameSelection(shell.modelSelection, selection)) return "retire" as const;
    if (shell.runtimeMode !== runtimeMode) return "retire" as const;
    if ((run?.ordinal ?? 0) >= MAX_QUESTIONS) return "retire" as const;
    if (yield* workspaceMissing(threadId)) return "retire" as const;
    return "usable" as const;
  });

  const openThread = Effect.fn("QuickAnswers.openThread")(
    function* (selection: ModelSelection, runtimeMode: RuntimeMode) {
      const { projectId } = yield* managedFolders.ensureScratchProject;
      // After a restart, the thread a previous run of the server kept warm.
      const candidates =
        current === null
          ? (yield* threads.listProjectThreads({ projectId, includeSubagents: false }))
              .filter((thread) => thread.quickAnswers === true && thread.settledAt === null)
              .toSorted(
                (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
              )
              .map((thread) => thread.id)
          : [current];
      for (const threadId of candidates) {
        const state = yield* usable(threadId, selection, runtimeMode);
        if (state === "usable") {
          current = threadId;
          return { threadId, projectId };
        }
        if (state === "retire") yield* retire(threadId);
      }
      current = null;
      const { threadId } = yield* launches.launch({
        commandId: CommandId.make(`quick-answers:${yield* random.uuidV4()}`),
        projectId,
        title: QUICK_THREAD_TITLE,
        titleRenamed: true,
        modelSelection: selection,
        runtimeMode,
        // Plan mode is a slower planning mode on some agents, such as Antigravity.
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
        quickAnswers: true,
      });
      current = threadId;
      return { threadId, projectId };
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((error) =>
          isQuickAnswersError(error)
            ? error
            : new QuickAnswersError({ reason: "Could not open the quick thread.", cause: error }),
        ),
      ),
  );

  const latestWords = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map((shell) => {
        const latest = shell?.latestVisibleMessage;
        const text = latest?.text.replaceAll(/\s+/g, " ").trim() ?? "";
        if (latest == null || text === "") return "";
        const words = text.length <= LATEST_CHARS ? text : `${text.slice(0, LATEST_CHARS)}…`;
        return ` ${latest.role === "assistant" ? "It last said" : "It was last told"}: ${words}`;
      }),
      Effect.orElseSucceed(() => ""),
    );

  /**
   * Every project's active threads with their ids and latest words, so most questions need no
   * tool call and a closer look is one read, not a search first.
   */
  const statusBrief = coordinators.status.pipe(
    Effect.flatMap((status) =>
      Effect.forEach(
        status.projects,
        (entry) =>
          Effect.forEach(
            entry.threads,
            (thread) =>
              latestWords(thread.threadId).pipe(
                Effect.map(
                  (latest) =>
                    `  - ${thread.title} (${thread.state}, threadId ${thread.threadId}).${latest}`,
                ),
              ),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map((lines) =>
              [
                `- ${entry.project} (projectId ${entry.projectId}): ${
                  lines.length === 0 ? "no active threads" : `${lines.length} shown`
                }${entry.notShown > 0 ? `, ${entry.notShown} more` : ""}`,
                ...lines,
              ].join("\n"),
            ),
          ),
        { concurrency: "unbounded" },
      ),
    ),
    Effect.map((projects) => {
      // Whole projects only: a cut-off id or sentence would be read as the real one.
      let brief = "";
      for (const project of projects) {
        if (brief.length + project.length > STATUS_CHARS)
          return `${brief}- More projects not shown\n`;
        brief += `${project}\n`;
      }
      return brief;
    }),
    Effect.map((brief) => brief.trimEnd()),
    Effect.orElseSucceed(() => ""),
  );

  const runEnded = (threadId: ThreadId, runId: RunId) =>
    projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map(({ runs }) => runs.find((run) => run.id === runId)?.status),
      Effect.map((status) =>
        status === undefined || ACTIVE_RUN_STATUSES.has(status) ? undefined : status,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /** Opens or reuses the thread and sends it `text`, which `write` may build from its status brief. */
  const deliver = Effect.fn("QuickAnswers.deliver")(function* (
    write: Effect.Effect<string>,
    options?: { readonly onlyIfQuiet: boolean },
  ) {
    const { selection, runtimeMode, note } = yield* chooseModel();
    const { threadId, projectId } = yield* opening.withPermits(1)(
      openThread(selection, runtimeMode),
    );
    const { run, requests } = yield* latestRun(projections, threadId).pipe(
      Effect.mapError(fail("Could not read the quick thread.")),
    );
    const busy = run !== undefined && ACTIVE_RUN_STATUSES.has(run.status);
    if (busy && options?.onlyIfQuiet === true) return undefined;
    const id = `quick-answers:${yield* random.uuidV4()}`;
    const sent = yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: yield* write,
        attachments: [],
        // A warm-up still running, or an earlier question waiting on a request, would hold this one up.
        mode: requests.length > 0 || (busy && run.id === warming) ? "restart" : "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError((error) => new QuickAnswersError({ reason: error.message, cause: error })),
      );
    return { threadId, runId: sent.run.id, note };
  });

  /** Sends the question; the returned deferred ends with its run. */
  const send = Effect.fn("QuickAnswers.send")(function* (question: string) {
    const sent = yield* deliver(
      statusBrief.pipe(
        Effect.map((brief) =>
          brief === "" ? question : `${BRIEF_HEADING}\n${brief}\n\nThe owner asks: ${question}`,
        ),
      ),
    );
    // Only `onlyIfQuiet` skips a send.
    if (sent === undefined)
      return yield* new QuickAnswersError({ reason: "The question was not sent." });
    const { threadId, runId, note } = sent;
    const key = `${threadId}:${runId}`;
    const ended = yield* Deferred.make<string>();
    waiters.set(key, ended);
    const already = yield* runEnded(threadId, runId);
    if (already !== undefined) {
      waiters.delete(key);
      yield* Deferred.succeed(ended, already);
    }
    return { threadId, runId, ended, note };
  });

  const warm: QuickAnswers["Service"]["warm"] = deliver(Effect.succeed(WARM_UP), {
    onlyIfQuiet: true,
  }).pipe(
    Effect.tap((sent) => Effect.sync(() => (warming = sent?.runId ?? warming))),
    Effect.catchCause((cause) => Effect.logWarning("Could not warm the quick thread.", { cause })),
    Effect.asVoid,
    Effect.withSpan("QuickAnswers.warm"),
  );

  const replyOf = (threadId: ThreadId, runId: RunId) =>
    projections
      .getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["assistant"],
      })
      .pipe(
        Effect.map(
          ({ messages }) =>
            messages
              .map((message) => message.text.trim())
              .filter((text) => text !== "")
              .join("\n") || null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const failureOf = (threadId: ThreadId, runId: RunId, status: string) =>
    projections
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: ["error"],
      })
      .pipe(
        Effect.map(({ turnItems }) => {
          const last = turnItems.toSorted((a, b) => a.ordinal - b.ordinal).at(-1);
          return last?.type === "error" ? last.failure.message : `It was ${status}.`;
        }),
        Effect.orElseSucceed(() => `It was ${status}.`),
      );

  const outcomeOf = Effect.fn("QuickAnswers.outcomeOf")(function* (
    threadId: ThreadId,
    runId: RunId,
    status: string,
  ): Effect.fn.Return<LateAnswer> {
    if (status !== "completed") return { failed: yield* failureOf(threadId, runId, status) };
    return { answer: (yield* replyOf(threadId, runId)) ?? "It finished without an answer." };
  });

  const ask: QuickAnswers["Service"]["ask"] = Effect.fn("QuickAnswers.ask")(
    function* (question) {
      let sent: Effect.Success<ReturnType<typeof send>> | null = null;
      // The wait includes opening the thread, but never cuts a send in half.
      const waited = yield* Effect.uninterruptible(send(question)).pipe(
        Effect.tap((result) => Effect.sync(() => (sent = result))),
        Effect.flatMap((result) => Deferred.await(result.ended)),
        Effect.timeoutOption(options.answerWithin),
      );
      const asked = sent as Effect.Success<ReturnType<typeof send>> | null;
      if (asked === null)
        return { status: "failed" as const, error: "The quick thread took too long to open." };
      const note = asked.note === undefined ? {} : { note: asked.note };
      if (Option.isSome(waited)) {
        const outcome = yield* outcomeOf(asked.threadId, asked.runId, waited.value);
        return "failed" in outcome
          ? { status: "failed" as const, error: outcome.failed }
          : { status: "answered" as const, answer: outcome.answer, ...note };
      }
      return {
        status: "working" as const,
        partial: yield* replyOf(asked.threadId, asked.runId),
        ...note,
        landed: Deferred.await(asked.ended).pipe(
          Effect.flatMap((status) => outcomeOf(asked.threadId, asked.runId, status)),
        ),
      };
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          QuickAnswersError: (error) =>
            Effect.succeed({ status: "failed" as const, error: error.message }),
        }),
      ),
  );

  /** Nobody is on the thread to approve or answer, so a request would hold the answer up for good. */
  const refuse = Effect.fn("QuickAnswers.refuse")(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (request.kind === "dynamic_tool_call" || request.kind === "auth_refresh") return;
    const commandId = CommandId.make(`quick-answers-refuse:${request.id}`);
    yield* threads.dispatch(
      request.kind === "user_input"
        ? { type: "thread.user-input.dismiss", commandId, threadId, requestId: request.id }
        : {
            type: "runtime-request.respond",
            commandId,
            threadId,
            requestId: request.id,
            decision: "decline",
          },
    );
  });

  const start: QuickAnswers["Service"]["start"] = Effect.fn("QuickAnswers.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type === "runtime-request.updated")
          return event.threadId === current && event.payload.status === "pending"
            ? refuse(event.threadId, event.payload).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Could not decline a quick thread request.", { cause }),
                ),
              )
            : Effect.void;
        if (event.type !== "run.updated" || ACTIVE_RUN_STATUSES.has(event.payload.status))
          return Effect.void;
        const key = `${event.threadId}:${event.payload.id}`;
        const waiter = waiters.get(key);
        if (waiter === undefined) return Effect.void;
        waiters.delete(key);
        return Deferred.succeed(waiter, event.payload.status).pipe(Effect.asVoid);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("quick answers event stream failed", { cause }),
        ),
      ),
    );
  });

  return QuickAnswers.of({ start, ask, warm });
});

/** About twenty seconds keeps the caller from waiting in silence for long. */
export const layer = Layer.effect(QuickAnswers, makeWith({ answerWithin: Duration.seconds(20) }));
