import {
  CommandId,
  MessageId,
  type OrchestrationProjectShell,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2Run,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { interactionModeRank, runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import { holdsCompletion, latestRun, stateOf, type ThreadState } from "./threadState.ts";
import { threadWorkspaceRoot } from "./threadWorkspaceRoot.ts";

const COORDINATOR_TITLE = "Coordinator";
const TOP_COORDINATOR_TITLE = "Top coordinator";
const STATUS_THREADS = 8;

/** A thread doing the owner's work, not a coordinator or the quick-answers thread. */
const isWork = (thread: ActiveThreadListEntry) =>
  thread.coordinator !== true && thread.quickAnswers !== true;

export class ProjectCoordinatorError extends Schema.TaggedError<ProjectCoordinatorError>()(
  "ProjectCoordinatorError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface CoordinatorStatus {
  readonly projects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly project: string;
    readonly coordinatorThreadId: ThreadId | null;
    readonly threads: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly title: string;
      readonly state: ThreadState;
    }>;
    readonly notShown: number;
  }>;
}

export class ProjectCoordinator extends Context.Service<
  ProjectCoordinator,
  {
    /**
     * The project's coordinator: its live one, or a new one in the project's own checkout on the
     * owner's default model. Settling or archiving it lets the next open make another, and one
     * whose workspace folder is gone is settled and replaced.
     */
    readonly open: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<
      { readonly threadId: ThreadId; readonly created: boolean },
      ProjectCoordinatorError
    >;
    /** The top coordinator over every project: the No project's coordinator, opened like any. */
    readonly openTop: Effect.Effect<
      { readonly threadId: ThreadId; readonly created: boolean },
      ProjectCoordinatorError
    >;
    /** Every project's active threads, most recent first, and what each is doing. */
    readonly status: Effect.Effect<CoordinatorStatus, ProjectCoordinatorError>;
    /** A live project by its title, part of it, or its id, failing with a sentence to say. */
    readonly findProject: (input: {
      readonly name: string;
    }) => Effect.Effect<OrchestrationProjectShell, ProjectCoordinatorError>;
    /** An active thread by title or part of it, in one project or across all of them. */
    readonly findThread: (input: {
      readonly name: string;
      readonly project?: string | undefined;
    }) => Effect.Effect<ActiveThreadListEntry, ProjectCoordinatorError>;
    /**
     * Sends to a project's coordinator, opening it first, or to the top coordinator when no project
     * is named. A sender thread is named in the text, and may not reach a coordinator that runs
     * with more access than it has.
     */
    readonly message: (input: {
      /** A project's title, part of it, or its id. */
      readonly project?: string | undefined;
      readonly text: string;
      readonly mode: ThreadManagementService.ThreadManagementSendMode;
      readonly senderThreadId?: ThreadId | undefined;
      readonly createdBy: OrchestrationV2Actor;
      readonly creationSource: OrchestrationV2CreationSource;
      /** Makes a retried delivery one message. */
      readonly id?: string | undefined;
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        readonly project: string;
        readonly messageId: MessageId;
        readonly run: OrchestrationV2Run;
        readonly delivery: ThreadManagementService.ThreadManagementSendResult["delivery"];
      },
      ProjectCoordinatorError
    >;
  }
>()("t3/project/ProjectCoordinator") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  // One server makes every coordinator, so one lock keeps two opens from making two.
  const opening = yield* Semaphore.make(1);

  const fail = (reason: string) => (cause: unknown) =>
    new ProjectCoordinatorError({ reason, cause });

  const isDirectory = (path: string) =>
    fileSystem.stat(path).pipe(
      Effect.map((stat) => stat.type === "Directory"),
      Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
    );

  const workspaceMissing = Effect.fn("ProjectCoordinator.workspaceMissing")(function* (
    threadId: ThreadId,
  ) {
    const root = yield* threadWorkspaceRoot(threadId).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      Effect.provideService(ProjectService.ProjectService, projects),
    );
    return root !== undefined && !(yield* isDirectory(root));
  });

  // Every run of a coordinator whose folder is gone fails, so it is retired rather than reused.
  const retire = Effect.fn("ProjectCoordinator.retire")(function* (threadId: ThreadId) {
    const commandId = `coordinator-retire:${yield* random.uuidV4()}`;
    yield* threads
      .dispatch({ type: "thread.settle", commandId: CommandId.make(commandId), threadId })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not settle a coordinator whose folder is gone.", cause).pipe(
            Effect.andThen(
              threads.dispatch({
                type: "thread.unpin",
                commandId: CommandId.make(`${commandId}:unpin`),
                threadId,
              }),
            ),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not unpin a coordinator whose folder is gone.", cause),
        ),
      );
  });

  const live = Effect.fn("ProjectCoordinator.live")(function* (projectId: ProjectId) {
    const listed = yield* threads
      .listProjectThreads({ projectId, includeSubagents: false })
      .pipe(Effect.mapError(fail("Could not read the project's threads.")));
    const candidates = listed.filter(
      (thread) => thread.coordinator === true && thread.settledOverride !== "settled",
    );
    for (const thread of candidates) {
      if (!(yield* workspaceMissing(thread.id))) return thread;
      yield* retire(thread.id);
    }
    return undefined;
  });

  /** With no default model set, the model of the latest thread here, else anywhere. */
  const lastUsedModel = Effect.fn("ProjectCoordinator.lastUsedModel")(
    function* (projectId: ProjectId) {
      const recent = yield* threads.listProjectThreads({ includeSubagents: false });
      const latest = recent.find((thread) => thread.projectId === projectId) ?? recent[0];
      if (latest === undefined) return null;
      const shell = yield* threads.getThreadShell(latest.id);
      return shell?.modelSelection ?? null;
    },
    Effect.mapError(fail("Could not read recent threads.")),
  );

  const create = Effect.fn("ProjectCoordinator.create")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(fail("Could not read the project.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ProjectCoordinatorError({ reason: "Project not found." })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (!(yield* isDirectory(project.workspaceRoot))) {
      return yield* new ProjectCoordinatorError({
        reason: `The project's folder no longer exists: ${project.workspaceRoot}`,
      });
    }
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(fail("Could not read settings.")),
    );
    const defaults = resolveProjectSettings(settings, projectId, project).settings;
    const { selection } =
      settings.coordinatorModelSelection === null
        ? resolveNewThreadModelSelection({
            defaultSelection: defaults.defaultModelSelection,
            fallbackSelection: defaults.fallbackModelSelection,
            providers: yield* providers.getProviders,
            settings: defaults,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          })
        : { selection: settings.coordinatorModelSelection };
    const modelSelection = selection ?? (yield* lastUsedModel(projectId));
    if (modelSelection === null) {
      return yield* new ProjectCoordinatorError({
        reason: "Choose a default model for new threads in Settings first.",
      });
    }
    const commandId = CommandId.make(`coordinator:${yield* random.uuidV4()}`);
    const { threadId } = yield* launches
      .launch({
        commandId,
        projectId,
        title: (yield* managedFolders.isScratchProject(projectId))
          ? TOP_COORDINATOR_TITLE
          : COORDINATOR_TITLE,
        titleRenamed: true,
        modelSelection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
        coordinator: true,
      })
      .pipe(Effect.mapError(fail("Could not start the coordinator.")));
    // Pinned leads its project, and a pinned thread never settles on its own.
    yield* threads
      .dispatch({ type: "thread.pin", commandId: CommandId.make(`${commandId}:pin`), threadId })
      .pipe(
        Effect.catch((cause) => Effect.logWarning("Could not pin the new coordinator.", cause)),
      );
    return threadId;
  });

  const open: ProjectCoordinator["Service"]["open"] = Effect.fn("ProjectCoordinator.open")(
    function* ({ projectId }) {
      return yield* opening.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* live(projectId);
          if (existing !== undefined) return { threadId: existing.id, created: false };
          return { threadId: yield* create(projectId), created: true };
        }),
      );
    },
  );

  const openTop: ProjectCoordinator["Service"]["openTop"] =
    managedFolders.ensureScratchProject.pipe(
      Effect.mapError(
        (error) => new ProjectCoordinatorError({ reason: error.message, cause: error }),
      ),
      Effect.flatMap(({ projectId }) => open({ projectId })),
      Effect.withSpan("ProjectCoordinator.openTop"),
    );

  const liveProjects = projects.listShells().pipe(
    Effect.map((shells) => shells.filter((shell) => shell.archivedAt == null)),
    Effect.mapError(fail("Could not read the projects.")),
  );

  const findProject: ProjectCoordinator["Service"]["findProject"] = Effect.fn(
    "ProjectCoordinator.findProject",
  )(function* ({ name }) {
    const wanted = name.trim().toLowerCase();
    const shells = yield* liveProjects;
    const exact = shells.filter(
      (shell) => shell.title.toLowerCase() === wanted || shell.id === name.trim(),
    );
    const matches =
      exact.length > 0
        ? exact
        : shells.filter((shell) => shell.title.toLowerCase().includes(wanted));
    if (wanted !== "" && matches.length === 1) return matches[0]!;
    return yield* new ProjectCoordinatorError({
      reason:
        matches.length > 1 && wanted !== ""
          ? `"${name}" could be ${matches.map((shell) => `"${shell.title}"`).join(" or ")}. Ask which one.`
          : `No project is called "${name}".`,
    });
  });

  const activeThreads = (projectId?: ProjectId) =>
    threads.listProjectThreads({ projectId, includeSubagents: false }).pipe(
      Effect.map((listed) =>
        listed
          .filter((thread) => thread.settledAt === null)
          .toSorted(
            (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
          ),
      ),
      Effect.mapError(fail("Could not read the threads.")),
    );

  const status: ProjectCoordinator["Service"]["status"] = Effect.gen(function* () {
    const active = yield* activeThreads();
    const projectIds = [...new Set(active.map((thread) => thread.projectId))];
    const shells = yield* projects
      .listShells({ projectIds })
      .pipe(Effect.mapError(fail("Could not read the projects.")));
    const titles = new Map(shells.map((shell) => [shell.id, shell.title]));
    const byProject = yield* Effect.forEach(projectIds, (projectId) =>
      Effect.gen(function* () {
        const here = active.filter((thread) => thread.projectId === projectId);
        const work = here.filter(isWork);
        const shown = work.slice(0, STATUS_THREADS);
        return {
          projectId,
          project: titles.get(projectId) ?? "Unknown project",
          coordinatorThreadId:
            here.find(
              (thread) => thread.coordinator === true && thread.settledOverride !== "settled",
            )?.id ?? null,
          threads: yield* Effect.forEach(shown, (thread) =>
            Effect.all([latestRun(projections, thread.id), threads.getThreadShell(thread.id)]).pipe(
              Effect.map(([latest, shell]) => ({
                threadId: thread.id,
                title: thread.title,
                state: stateOf(latest, holdsCompletion(shell)),
              })),
              Effect.mapError(fail("Could not read a thread's runs.")),
            ),
          ),
          notShown: work.length - shown.length,
        };
      }),
    );
    return { projects: byProject };
  }).pipe(Effect.withSpan("ProjectCoordinator.status"));

  const findThread: ProjectCoordinator["Service"]["findThread"] = Effect.fn(
    "ProjectCoordinator.findThread",
  )(function* ({ name, project }) {
    const wanted = name.trim().toLowerCase();
    const scope =
      project === undefined || project.trim() === ""
        ? undefined
        : yield* findProject({ name: project });
    const where = scope === undefined ? "" : ` in "${scope.title}"`;
    if (wanted === "") return yield* new ProjectCoordinatorError({ reason: "Name a thread." });
    const candidates = (yield* activeThreads(scope?.id)).filter(isWork);
    const exact = candidates.filter((thread) => thread.title.toLowerCase() === wanted);
    const matches =
      exact.length > 0
        ? exact
        : candidates.filter((thread) => thread.title.toLowerCase().includes(wanted));
    const inProjects = [...new Set(matches.map((thread) => thread.projectId))];
    if (matches.length === 0)
      return yield* new ProjectCoordinatorError({
        reason: `No active thread${where} is called "${name}".`,
      });
    if (inProjects.length > 1) {
      const shells = yield* projects
        .listShells({ projectIds: inProjects })
        .pipe(Effect.mapError(fail("Could not read the projects.")));
      return yield* new ProjectCoordinatorError({
        reason: `"${name}" matches threads in ${shells.map((shell) => `"${shell.title}"`).join(" and ")}. Ask which project.`,
      });
    }
    return matches[0]!;
  });

  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ProjectCoordinatorError({ reason: "That thread no longer exists." }),
      ),
    );

  /** How the coordinator a message goes to knows who sent it. */
  const senderLabel = Effect.fn("ProjectCoordinator.senderLabel")(function* (
    sender: Effect.Success<ReturnType<typeof shellOf>>,
  ) {
    if (sender.coordinator !== true) return `thread "${sender.title}"`;
    if (yield* managedFolders.isScratchProject(sender.projectId)) return "the top coordinator";
    const project = yield* projects
      .getById(sender.projectId)
      .pipe(Effect.orElseSucceed(Option.none));
    return `the coordinator of "${Option.match(project, { onNone: () => "its project", onSome: (shell) => shell.title })}"`;
  });

  const message: ProjectCoordinator["Service"]["message"] = Effect.fn("ProjectCoordinator.message")(
    function* (input) {
      const named =
        input.project === undefined || input.project.trim() === ""
          ? undefined
          : yield* findProject({ name: input.project });
      const target = named === undefined ? yield* openTop : yield* open({ projectId: named.id });
      const targetShell = yield* shellOf(target.threadId);
      const project =
        named?.title ??
        (yield* projects.getById(targetShell.projectId).pipe(
          Effect.map(Option.match({ onNone: () => "No project", onSome: (shell) => shell.title })),
          Effect.orElseSucceed(() => "No project"),
        ));
      let text = input.text;
      if (input.senderThreadId !== undefined) {
        if (input.senderThreadId === target.threadId)
          return yield* new ProjectCoordinatorError({ reason: "That coordinator is you." });
        const sender = yield* shellOf(input.senderThreadId);
        if (
          runtimeModeRank(targetShell.runtimeMode) > runtimeModeRank(sender.runtimeMode) ||
          interactionModeRank(targetShell.interactionMode) >
            interactionModeRank(sender.interactionMode)
        )
          return yield* new ProjectCoordinatorError({
            reason: `That coordinator runs in ${targetShell.runtimeMode}/${targetShell.interactionMode}, above your ${sender.runtimeMode}/${sender.interactionMode}.`,
          });
        text = `From ${yield* senderLabel(sender)} (threadId ${sender.id}):\n${input.text}`;
      }
      const id = input.id ?? `coordinator-message:${yield* random.uuidV4()}`;
      const messageId = MessageId.make(id);
      const sent = yield* threads
        .sendToThread({
          projectId: targetShell.projectId,
          commandId: CommandId.make(id),
          threadId: target.threadId,
          messageId,
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          text,
          attachments: [],
          mode: input.mode,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        })
        .pipe(
          Effect.mapError(
            (error) => new ProjectCoordinatorError({ reason: error.message, cause: error }),
          ),
        );
      return {
        threadId: target.threadId,
        project,
        messageId,
        run: sent.run,
        delivery: sent.delivery,
      };
    },
  );

  return ProjectCoordinator.of({ open, openTop, status, findProject, findThread, message });
});

export const layer = Layer.effect(ProjectCoordinator, make);
