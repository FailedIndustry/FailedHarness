import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectCoordinator from "./ProjectCoordinator.ts";
import * as ProjectService from "./ProjectService.ts";

const projectId = ProjectId.make("project-1");
const otherProjectId = ProjectId.make("project-2");
const projectRoot = "/projects/app";
const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku-5-5" };

interface World {
  readonly threads: Array<ActiveThreadListEntry>;
  readonly launches: Array<ThreadLaunchService.ThreadLaunchInput>;
  readonly dispatched: Array<OrchestrationV2ServerCommand>;
  /** Worktree folders threads work in; any other thread works at the project root. */
  readonly worktrees: Map<ThreadId, string>;
  /** Folders deleted from disk. */
  readonly missing: Set<string>;
}

const harness = (world: World) =>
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
                projectId: thread.projectId,
                worktreePath: world.worktrees.get(threadId) ?? null,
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
          getById: (id) => Effect.succeedSome({ id, workspaceRoot: projectRoot } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ServerSettings.layerTest({ defaultModelSelection: modelSelection }),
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
});
