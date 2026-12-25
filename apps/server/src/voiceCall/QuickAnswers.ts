import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

const QUICK_THREAD_TITLE = "Deep thread";
/** A fresh thread after this many questions keeps the context, and so each answer, short. */
const MAX_QUESTIONS = 20;
const STATUS_CHARS = 6_000;
const LATEST_CHARS = 300;
/** Says what the list leaves out, or the model reports those threads as not existing. */
const BRIEF_HEADING =
  "Every project and its active threads now (not listed: settled threads, coordinators and this thread):";
/** Sent once when a run ends without a word, as Antigravity's does after a declined request. */
const NUDGE =
  "That ended without an answer. Answer the owner's last question now from what you already have, without calling tools.";
/**
 * Starts the agent's session before the first question, which otherwise waits about 5 s for it,
 * and makes one real read, so a thread that cannot read is known before the owner asks.
 */
const WARM_UP =
  "The owner just called and has not asked anything yet. Check that you can read: call T3's `t3_project_list` tool once, then reply with only: Ready.";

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
      /** Why another model answered, or what the check at the start of the call found wrong. */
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
    /**
     * Hands the thread something that names no project: the owner's words from a call or a text,
     * or a project coordinator asking up. Its reply is read from the run by whoever sent it.
     */
    readonly message: (input: {
      readonly text: string;
      /** The thread asking, named in the text. Without one, the owner. */
      readonly senderThreadId?: ThreadId | undefined;
      /** Makes a retried delivery one message. */
      readonly id?: string | undefined;
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly delivery: ThreadManagementService.ThreadManagementSendResult["delivery"];
      },
      QuickAnswersError
    >;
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
  /** What the latest warm-up check found wrong, until an answer has told the owner. */
  let unhealthy: string | null = null;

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

  /** The thread's branch and what its agent said last in its latest run; its shell carries no words. */
  const detailOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        Effect.gen(function* () {
          const branch = shell?.branch == null ? "" : `, branch ${shell.branch}`;
          if (shell === null || shell.latestRunId === null) return { branch, latest: "" };
          const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
            messageRunIds: [shell.latestRunId],
            messageRoles: ["assistant"],
          });
          const text =
            messages
              .map((message) => message.text.replaceAll(/\s+/g, " ").trim())
              .findLast((words) => words !== "") ?? "";
          const words = text.length <= LATEST_CHARS ? text : `${text.slice(0, LATEST_CHARS)}…`;
          return { branch, latest: text === "" ? "" : ` It last said: ${words}` };
        }),
      ),
      Effect.orElseSucceed(() => ({ branch: "", latest: "" })),
    );

  /**
   * Every project's active threads with their ids, branches and latest words, so most questions need no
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
              detailOf(thread.threadId).pipe(
                Effect.map(
                  ({ branch, latest }) =>
                    `  - ${thread.title} (${thread.state}, threadId ${thread.threadId}${branch}).${latest}`,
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
    options?: {
      readonly onlyIfQuiet?: boolean;
      readonly senderThreadId?: ThreadId | undefined;
      readonly id?: string | undefined;
    },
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
    const id = options?.id ?? `quick-answers:${yield* random.uuidV4()}`;
    const sent = yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        ...(options?.senderThreadId === undefined
          ? {}
          : { senderThreadId: options.senderThreadId }),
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
    return { threadId, runId: sent.run.id, delivery: sent.delivery, note };
  });

  const withBrief = (words: string) =>
    statusBrief.pipe(
      Effect.map((brief) => (brief === "" ? words : `${BRIEF_HEADING}\n${brief}\n\n${words}`)),
    );
  const asQuestion = (question: string) => withBrief(`The owner asks: ${question}`);

  /** How the thread knows who is asking: a project's coordinator, or another thread. */
  const senderLabel = Effect.fn("QuickAnswers.senderLabel")(function* (threadId: ThreadId) {
    const sender = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (sender === null) return "a thread";
    if (sender.coordinator !== true) return `thread "${sender.title}"`;
    const project = yield* projects
      .getById(sender.projectId)
      .pipe(Effect.orElseSucceed(Option.none));
    return `the coordinator of "${Option.match(project, { onNone: () => "its project", onSome: (shell) => shell.title })}"`;
  });

  const message: QuickAnswers["Service"]["message"] = Effect.fn("QuickAnswers.message")(
    function* (input) {
      if (input.senderThreadId !== undefined && input.senderThreadId === current)
        return yield* new QuickAnswersError({
          reason: "That is you. Name the project whose coordinator this is for.",
        });
      const words =
        input.senderThreadId === undefined
          ? `The owner says: ${input.text}`
          : `From ${yield* senderLabel(input.senderThreadId)} (threadId ${input.senderThreadId}):\n${input.text}`;
      const sent = yield* deliver(withBrief(words), {
        senderThreadId: input.senderThreadId,
        id: input.id,
      });
      if (sent === undefined)
        return yield* new QuickAnswersError({ reason: "The deep thread is busy." });
      return { threadId: sent.threadId, runId: sent.runId, delivery: sent.delivery };
    },
  );

  /** Sends `write`'s text; the returned deferred ends with its run. */
  const send = Effect.fn("QuickAnswers.send")(function* (
    write: Effect.Effect<string>,
    options?: { readonly onlyIfQuiet: boolean },
  ) {
    const sent = yield* deliver(write, options);
    if (sent === undefined)
      return yield* new QuickAnswersError({ reason: "The quick thread is busy." });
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

  /** What the warm-up's read shows is wrong with the thread, or null when nothing is. */
  const checked = Effect.fn("QuickAnswers.checked")(function* (
    threadId: ThreadId,
    runId: RunId,
    status: string,
  ) {
    // A question cut the warm-up short, which says nothing about the thread.
    if (status !== "completed" && status !== "failed") return null;
    if (status === "failed") return yield* failureOf(threadId, runId, status);
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["approval_request", "user_input_request", "dynamic_tool"],
    });
    if (turnItems.some((item) => item.type !== "dynamic_tool"))
      return "it had to ask before reading with T3's tools, and nobody can approve on a call";
    if (turnItems.some((item) => item.status === "failed"))
      return "its read with T3's tools failed";
    return (yield* replyOf(threadId, runId)) === null ? "it ended without a word" : null;
  });

  const warm: QuickAnswers["Service"]["warm"] = send(Effect.succeed(WARM_UP), {
    onlyIfQuiet: true,
  }).pipe(
    Effect.tap((sent) => Effect.sync(() => (warming = sent.runId))),
    Effect.flatMap((sent) =>
      // Detached: the check ends after the PIN step that started it.
      Effect.forkDetach(
        Deferred.await(sent.ended).pipe(
          Effect.flatMap((status) => checked(sent.threadId, sent.runId, status)),
          Effect.tap((fault) =>
            fault === null
              ? Effect.void
              : Effect.logWarning("The quick thread failed its read check.", { fault }),
          ),
          Effect.tap((fault) => Effect.sync(() => (unhealthy = fault))),
          Effect.ignore,
        ),
      ),
    ),
    // A busy thread needs no warm-up.
    Effect.catchTags({ QuickAnswersError: () => Effect.void }),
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
  ): Effect.fn.Return<LateAnswer | undefined> {
    if (status !== "completed") return { failed: yield* failureOf(threadId, runId, status) };
    const answer = yield* replyOf(threadId, runId);
    return answer === null ? undefined : { answer };
  });

  type Sent = Effect.Success<ReturnType<typeof send>>;

  interface Started {
    readonly asked: Sent;
    /** The run to read a partial answer from: the question's, or the nudge's after it. */
    readonly latest: { run: Sent };
    readonly landed: Effect.Effect<LateAnswer>;
  }

  /** The run's answer, asking once more when it ended without a word. */
  const settle = Effect.fn("QuickAnswers.settle")(function* (
    asked: Sent,
    latest: { run: Sent },
  ): Effect.fn.Return<LateAnswer> {
    const first = yield* outcomeOf(asked.threadId, asked.runId, yield* Deferred.await(asked.ended));
    if (first !== undefined) return first;
    const silent = { failed: "It ended without an answer." };
    const again = yield* send(Effect.succeed(NUDGE)).pipe(Effect.option);
    if (Option.isNone(again)) return silent;
    latest.run = again.value;
    return (
      (yield* outcomeOf(
        again.value.threadId,
        again.value.runId,
        yield* Deferred.await(again.value.ended),
      )) ?? silent
    );
  });

  const ask: QuickAnswers["Service"]["ask"] = Effect.fn("QuickAnswers.ask")(
    function* (question) {
      let started: Started | null = null;
      // The wait includes opening the thread, but never cuts a send in half.
      const waited = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const asked = yield* send(asQuestion(question));
          const latest = { run: asked };
          // Detached: the answer may land after the wait, and after the call that asked.
          const settling = yield* Effect.forkDetach(settle(asked, latest));
          return (started = { asked, latest, landed: Fiber.join(settling) });
        }),
      ).pipe(
        Effect.flatMap((begun) => begun.landed),
        Effect.timeoutOption(options.answerWithin),
      );
      const begun = started as Started | null;
      if (begun === null)
        return { status: "failed" as const, error: "The quick thread took too long to open." };
      const fault = unhealthy;
      unhealthy = null;
      const notes = [
        ...(begun.asked.note === undefined ? [] : [begun.asked.note]),
        ...(fault === null
          ? []
          : [
              `Quick answers failed its check when the call began: ${fault}. Its answers may lack detail.`,
            ]),
      ];
      const note = notes.length === 0 ? {} : { note: notes.join(" ") };
      if (Option.isSome(waited))
        return "failed" in waited.value
          ? { status: "failed" as const, error: waited.value.failed }
          : { status: "answered" as const, answer: waited.value.answer, ...note };
      return {
        status: "working" as const,
        partial: yield* replyOf(begun.latest.run.threadId, begun.latest.run.runId),
        ...note,
        landed: begun.landed,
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

  return QuickAnswers.of({ start, ask, warm, message });
});

/** About twenty seconds keeps the caller from waiting in silence for long. */
export const layer = Layer.effect(QuickAnswers, makeWith({ answerWithin: Duration.seconds(20) }));
