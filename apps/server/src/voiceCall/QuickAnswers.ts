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

const QUICK_THREAD_TITLE = "Deep thread";
/** A fresh thread after this many questions keeps the context, and so each answer, short. */
const MAX_QUESTIONS = 20;
const STATUS_CHARS = 6_000;
const LATEST_CHARS = 300;
/** Says what the list leaves out, or the model reports those threads as not existing. */
const BRIEF_HEADING =
  "Every project and its active threads now (not listed: settled threads, coordinators and this thread):";
export class QuickAnswersError extends Schema.TaggedError<QuickAnswersError>()(
  "QuickAnswersError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const isQuickAnswersError = Schema.is(QuickAnswersError);

export class QuickAnswers extends Context.Service<
  QuickAnswers,
  {
    /** Follows the deep thread: what it asks to do is declined. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Hands the thread something that names no project: the owner's words from a call or a text,
     * or a project coordinator asking up. Its reply is read from the run by whoever sent it.
     */
    readonly message: (input: {
      readonly text: string;
      /** `auto` joins its running turn; `queue` waits for that to end. */
      readonly mode: "auto" | "queue";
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

export const make = Effect.gen(function* () {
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
  let current: ThreadId | null = null;

  const fail = (reason: string) => (cause: unknown) => new QuickAnswersError({ reason, cause });

  /**
   * T3's own tools run unasked in both modes, and T3 refuses this thread the ones that change
   * something. In Auto the agent also runs the commands its own review passes, such as `git log`.
   * Whatever still asks is declined in `start`.
   */
  const runtimeModeOf = (provider: ServerProvider | undefined): RuntimeMode =>
    provider?.supportedRuntimeModes?.includes("auto") === true ? "auto" : "auto-accept-edits";

  /** The quick model when its instance can run it, else the default model. */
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
    yield* Effect.logWarning("The deep thread runs on the default model.", { missing });
    return {
      selection: fallback,
      runtimeMode: runtimeModeOf(
        providers.find((candidate) => candidate.instanceId === fallback.instanceId),
      ),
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
      const { selection, runtimeMode } = yield* chooseModel();
      const { threadId, projectId } = yield* opening.withPermits(1)(
        openThread(selection, runtimeMode),
      );
      const { requests } = yield* latestRun(projections, threadId).pipe(
        Effect.mapError(fail("Could not read the deep thread.")),
      );
      const id = input.id ?? `quick-answers:${yield* random.uuidV4()}`;
      const brief = yield* statusBrief;
      const sent = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          text: brief === "" ? words : `${BRIEF_HEADING}\n${brief}\n\n${words}`,
          attachments: [],
          // An earlier message waiting on a request would hold this one up.
          mode: requests.length > 0 ? "restart" : input.mode,
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (error) => new QuickAnswersError({ reason: error.message, cause: error }),
          ),
        );
      return { threadId, runId: sent.run.id, delivery: sent.delivery };
    },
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
        if (
          event.type !== "runtime-request.updated" ||
          event.threadId !== current ||
          event.payload.status !== "pending"
        )
          return Effect.void;
        return refuse(event.threadId, event.payload).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not decline a quick thread request.", { cause }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("quick answers event stream failed", { cause }),
        ),
      ),
    );
  });

  return QuickAnswers.of({ start, message });
});

export const layer = Layer.effect(QuickAnswers, make);
