import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCoordinator from "./ProjectCoordinator.ts";
import * as ProjectService from "./ProjectService.ts";

const projectId = ProjectId.make("project-1");
const otherProjectId = ProjectId.make("project-2");
const scratchProjectId = ProjectId.make("project-scratch");
const projectRoot = "/projects/app";
const titles = new Map([
  [projectId, "GlutWorks"],
  [otherProjectId, "GlutTools"],
  [scratchProjectId, "No project"],
]);
const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku-5-5" };

interface World {
  readonly threads: Array<ActiveThreadListEntry>;
  readonly launches: Array<ThreadLaunchService.ThreadLaunchInput>;
  readonly dispatched: Array<OrchestrationV2ServerCommand>;
  /** Worktree folders threads work in; any other thread works at the project root. */
  readonly worktrees: Map<ThreadId, string>;
  /** Folders deleted from disk. */
  readonly missing: Set<string>;
  readonly sent: Array<ThreadManagementService.ThreadManagementSendInput>;
  /** Each thread's latest run status; absent is idle. */
  readonly runs: Map<ThreadId, string>;
  /** Threads whose turn ended with a subagent still going. */
  readonly background: Set<ThreadId>;
  readonly modes: Map<ThreadId, RuntimeMode>;
  scratchMade: number;
}

const harness = (world: World, settings: Partial<ServerSettingsContract> = {}) =>
  ProjectCoordinator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          listProjectThreads: (input) =>
            Effect.sync(() =>
              world.threads.filter(
                (thread) => input.projectId === undefined || thread.projectId === input.projectId,
              ),
            ),
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              const thread = world.threads.find((candidate) => candidate.id === threadId);
              if (thread === undefined) return null;
              return {
                id: thread.id,
                projectId: thread.projectId,
                title: thread.title,
                coordinator: thread.coordinator,
                runtimeMode: world.modes.get(threadId) ?? "full-access",
                interactionMode: "default",
                worktreePath: world.worktrees.get(threadId) ?? null,
                pendingBackgroundTasks: world.background.has(threadId)
                  ? [{ taskId: "task-1", kind: "subagent" }]
                  : [],
              } as never;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              world.dispatched.push(command);
              if (command.type !== "thread.settle") return {} as never;
              const index = world.threads.findIndex((thread) => thread.id === command.threadId);
              world.threads[index] = { ...world.threads[index]!, settledOverride: "settled" };
              return {} as never;
            }),
          sendToThread: (input) =>
            Effect.sync(() => {
              world.sent.push(input);
              return {
                run: { id: RunId.make(`run-${world.sent.length}`) },
                delivery: "started",
              } as never;
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (threadId) =>
            Effect.sync(() => {
              const status = world.runs.get(threadId);
              return {
                runs: status === undefined ? [] : [{ id: RunId.make("run"), ordinal: 1, status }],
                runtimeRequests:
                  status === "waiting" ? [{ id: "request-1", kind: "user_input" }] : [],
              } as never;
            }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/t3/projects",
          ensureScratchProject: Effect.sync(() => {
            world.scratchMade += 1;
            return { projectId: scratchProjectId };
          }),
          isScratchProject: (id) => Effect.succeed(id === scratchProjectId),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              // Another open waits on the lock while this one is still launching.
              yield* Effect.yieldNow;
              world.launches.push(input);
              const threadId = ThreadId.make(`thread-${world.launches.length}`);
              world.threads.push({
                id: threadId,
                projectId: input.projectId,
                title: input.title,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                settledOverride: null,
                settledAt: null,
                snoozedUntil: null,
                updatedAt: yield* DateTime.now,
                ...(input.coordinator === true ? { coordinator: true } : {}),
              });
              return { threadId } as ThreadLaunchService.ThreadLaunchResult;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeedSome({ id, title: titles.get(id), workspaceRoot: projectRoot } as never),
          listShells: (options) =>
            Effect.succeed(
              [...titles]
                .filter(([id]) => options?.projectIds?.includes(id) ?? true)
                .map(([id, title]) => ({ id, title, archivedAt: null }) as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ServerSettings.layerTest({ defaultModelSelection: modelSelection, ...settings }),
        NodeCrypto.layer,
        FileSystem.layerNoop({
          stat: (path) =>
            world.missing.has(path)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                  }),
                )
              : Effect.succeed({ type: "Directory" } as FileSystem.File.Info),
        }),
      ),
    ),
  );

const makeWorld = (): World => ({
  threads: [],
  launches: [],
  dispatched: [],
  worktrees: new Map(),
  missing: new Set(),
  sent: [],
  runs: new Map(),
  background: new Set(),
  modes: new Map(),
  scratchMade: 0,
});

const addThread = (
  world: World,
  input: { readonly id: string; readonly projectId: ProjectId; readonly title: string },
) =>
  Effect.gen(function* () {
    const id = ThreadId.make(input.id);
    world.threads.push({
      id,
      projectId: input.projectId,
      title: input.title,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      updatedAt: yield* DateTime.now,
    });
    return id;
  });

describe("ProjectCoordinator", () => {
  it.effect(
    "opens the project's live coordinator, and makes a new one only when it has none",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
        const first = yield* coordinator.open({ projectId });
        expect(first.created).toBe(true);
        expect(world.launches).toMatchObject([
          {
            projectId,
            title: "Coordinator",
            titleRenamed: true,
            modelSelection,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            coordinator: true,
          },
        ]);
        expect(world.dispatched).toMatchObject([{ type: "thread.pin", threadId: first.threadId }]);

        expect(yield* coordinator.open({ projectId })).toEqual({
          threadId: first.threadId,
          created: false,
        });
        // Another project's coordinator is its own.
        const other = yield* coordinator.open({ projectId: otherProjectId });
        expect(other.created).toBe(true);
        expect(other.threadId).not.toBe(first.threadId);

        const index = world.threads.findIndex((thread) => thread.id === first.threadId);
        world.threads[index] = {
          ...world.threads[index]!,
          settledOverride: "settled",
          settledAt: yield* DateTime.now,
        };
        const afterSettle = yield* coordinator.open({ projectId });
        expect(afterSettle.created).toBe(true);
        expect(afterSettle.threadId).not.toBe(first.threadId);

        // An archived one is gone from the active list, as the projection leaves it out.
        world.threads.splice(
          world.threads.findIndex((thread) => thread.id === afterSettle.threadId),
          1,
        );
        expect((yield* coordinator.open({ projectId })).created).toBe(true);
        expect(world.launches).toHaveLength(4);
      }).pipe(Effect.provide(harness(world)));
    },
  );

  it.effect("makes one coordinator when two clients open it at once", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const opened = yield* Effect.all(
        [coordinator.open({ projectId }), coordinator.open({ projectId })],
        { concurrency: "unbounded" },
      );
      expect(world.launches).toHaveLength(1);
      expect(opened.map((result) => result.threadId)).toEqual([
        opened[0]!.threadId,
        opened[0]!.threadId,
      ]);
      expect(opened.map((result) => result.created).toSorted()).toEqual([false, true]);
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect("never takes an ordinary thread for the coordinator", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const ordinary = ThreadId.make("ordinary");
      world.threads.push({
        id: ordinary,
        projectId,
        title: "Coordinator",
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ordinary },
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        updatedAt: yield* DateTime.now,
      });
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const opened = yield* coordinator.open({ projectId });
      expect(opened.created).toBe(true);
      expect(opened.threadId).not.toBe(ordinary);
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect(
    "replaces a coordinator whose workspace folder is gone, and keeps a healthy one",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
        const dead = yield* coordinator.open({ projectId });
        world.worktrees.set(dead.threadId, "/worktrees/app-old");
        world.missing.add("/worktrees/app-old");

        const replacement = yield* coordinator.open({ projectId });
        expect(replacement.created).toBe(true);
        expect(replacement.threadId).not.toBe(dead.threadId);
        expect(world.launches.at(-1)).toMatchObject({ workspaceStrategy: { type: "root" } });
        expect(world.dispatched).toContainEqual(
          expect.objectContaining({ type: "thread.settle", threadId: dead.threadId }),
        );

        expect(yield* coordinator.open({ projectId })).toEqual({
          threadId: replacement.threadId,
          created: false,
        });
        expect(world.launches).toHaveLength(2);
        expect(world.dispatched.filter((command) => command.type === "thread.settle")).toHaveLength(
          1,
        );
      }).pipe(Effect.provide(harness(world)));
    },
  );

  it.effect("says the project's folder is gone instead of making a coordinator there", () => {
    const world = makeWorld();
    world.missing.add(projectRoot);
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const error = yield* Effect.flip(coordinator.open({ projectId }));
      expect(error.reason).toContain(projectRoot);
      expect(world.launches).toHaveLength(0);
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect(
    "makes one top coordinator in the No project, lazily, and replaces it when its folder is gone",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
        expect(world.scratchMade).toBe(0);
        const opened = yield* Effect.all([coordinator.openTop, coordinator.openTop], {
          concurrency: "unbounded",
        });
        expect(world.launches).toHaveLength(1);
        expect(world.launches[0]).toMatchObject({
          projectId: scratchProjectId,
          title: "Top coordinator",
          coordinator: true,
          workspaceStrategy: { type: "root" },
          modelSelection,
        });
        expect(opened[1]!.threadId).toBe(opened[0]!.threadId);
        expect(world.dispatched).toMatchObject([{ type: "thread.pin" }]);

        world.worktrees.set(opened[0]!.threadId, "/t3/scratch/2026-11-30-top-coordinator");
        world.missing.add("/t3/scratch/2026-11-30-top-coordinator");
        const replacement = yield* coordinator.openTop;
        expect(replacement.created).toBe(true);
        expect(replacement.threadId).not.toBe(opened[0]!.threadId);
        expect(world.dispatched).toContainEqual(
          expect.objectContaining({ type: "thread.settle", threadId: opened[0]!.threadId }),
        );
      }).pipe(Effect.provide(harness(world)));
    },
  );

  it.effect("reports every project's active threads with their state and coordinator", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const glutCoordinator = yield* coordinator.open({ projectId });
      const invoices = yield* addThread(world, { id: "invoices", projectId, title: "Invoices" });
      const auth = yield* addThread(world, { id: "auth", projectId, title: "Auth refresh" });
      const docs = yield* addThread(world, {
        id: "docs",
        projectId: otherProjectId,
        title: "Docs site",
      });
      world.runs.set(invoices, "running");
      world.runs.set(auth, "waiting");
      world.runs.set(docs, "failed");

      const { projects } = yield* coordinator.status;
      expect(projects).toHaveLength(2);
      expect(projects.find((entry) => entry.projectId === projectId)).toMatchObject({
        project: "GlutWorks",
        coordinatorThreadId: glutCoordinator.threadId,
        threads: expect.arrayContaining([
          { threadId: invoices, title: "Invoices", state: "working" },
          { threadId: auth, title: "Auth refresh", state: "waiting for the owner" },
        ]),
        notShown: 0,
      });
      expect(projects.find((entry) => entry.projectId === otherProjectId)).toMatchObject({
        project: "GlutTools",
        coordinatorThreadId: null,
        threads: [{ threadId: docs, title: "Docs site", state: "failed" }],
      });
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect("reports a thread whose turn ended with a subagent still going as working", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const mining = yield* addThread(world, { id: "mining", projectId, title: "Mining" });
      const crafting = yield* addThread(world, { id: "crafting", projectId, title: "Crafting" });
      const broken = yield* addThread(world, { id: "broken", projectId, title: "Broken" });
      world.runs.set(mining, "completed");
      world.runs.set(crafting, "completed");
      world.runs.set(broken, "failed");
      world.background.add(mining);
      world.background.add(broken);

      const { projects } = yield* coordinator.status;
      expect(projects[0]?.threads).toEqual(
        expect.arrayContaining([
          { threadId: mining, title: "Mining", state: "working" },
          { threadId: crafting, title: "Crafting", state: "done" },
          { threadId: broken, title: "Broken", state: "failed" },
        ]),
      );
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect(
    "routes by project name, opening its coordinator, and asks back when a name is ambiguous",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
        const sent = yield* coordinator.message({
          project: "glutworks",
          text: "Add a CSV export.",
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        });
        expect(sent.project).toBe("GlutWorks");
        expect(world.launches).toMatchObject([{ projectId, title: "Coordinator" }]);
        expect(world.sent).toMatchObject([
          { projectId, threadId: sent.threadId, text: "Add a CSV export.", mode: "queue" },
        ]);

        const ambiguous = yield* Effect.flip(
          coordinator.message({
            project: "glut",
            text: "Hello",
            mode: "queue",
            createdBy: "user",
            creationSource: "server",
          }),
        );
        expect(ambiguous.reason).toBe('"glut" could be "GlutWorks" or "GlutTools". Ask which one.');
        expect(world.sent).toHaveLength(1);
        expect((yield* coordinator.findProject({ name: "tools" })).id).toBe(otherProjectId);

        yield* addThread(world, { id: "a", projectId, title: "Invoice export" });
        yield* addThread(world, { id: "b", projectId: otherProjectId, title: "Invoice export" });
        const across = yield* Effect.flip(coordinator.findThread({ name: "invoice" }));
        expect(across.reason).toContain('matches threads in "GlutWorks" and "GlutTools"');
        expect((yield* coordinator.findThread({ name: "invoice", project: "GlutTools" })).id).toBe(
          ThreadId.make("b"),
        );
      }).pipe(Effect.provide(harness(world)));
    },
  );

  it.effect("sends a project coordinator's ask-up to the top coordinator, saying who asks", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      const asker = yield* coordinator.open({ projectId });
      const top = yield* coordinator.message({
        text: "Should GlutWorks and GlutTools share the auth library?",
        mode: "auto",
        senderThreadId: asker.threadId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      expect(world.launches.at(-1)).toMatchObject({ projectId: scratchProjectId });
      expect(world.sent.at(-1)).toMatchObject({
        threadId: top.threadId,
        senderThreadId: asker.threadId,
        text: `From the coordinator of "GlutWorks" (threadId ${asker.threadId}):\nShould GlutWorks and GlutTools share the auth library?`,
      });

      // Down from the top, the project coordinator hears who sent it.
      yield* coordinator.message({
        project: "GlutWorks",
        text: "Yes, share it.",
        mode: "queue",
        senderThreadId: top.threadId,
        createdBy: "agent",
        creationSource: "mcp",
      });
      expect(world.sent.at(-1)?.text).toBe(
        `From the top coordinator (threadId ${top.threadId}):\nYes, share it.`,
      );

      // A narrower thread cannot reach a coordinator that runs with more access than it has.
      const narrow = yield* addThread(world, { id: "narrow", projectId, title: "Docs" });
      world.modes.set(narrow, "approval-required");
      const refused = yield* Effect.flip(
        coordinator.message({
          text: "Do something for me.",
          mode: "queue",
          senderThreadId: narrow,
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );
      expect(refused.reason).toContain("above your approval-required/default");
      expect(
        yield* Effect.flip(
          coordinator.message({
            text: "Hello me",
            mode: "queue",
            senderThreadId: top.threadId,
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
      ).toMatchObject({ reason: "That coordinator is you." });
    }).pipe(Effect.provide(harness(world)));
  });

  it.effect("starts every coordinator on the coordinator model when one is set", () => {
    const world = makeWorld();
    const coordinatorModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-fable-5-2",
      options: [{ id: "effort", value: "high" }],
    };
    return Effect.gen(function* () {
      const coordinator = yield* ProjectCoordinator.ProjectCoordinator;
      yield* coordinator.open({ projectId });
      yield* coordinator.openTop;
      expect(world.launches.map((launch) => launch.modelSelection)).toEqual([
        coordinatorModel,
        coordinatorModel,
      ]);
    }).pipe(Effect.provide(harness(world, { coordinatorModelSelection: coordinatorModel })));
  });
});
