import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_QUICK_MODEL_SELECTION,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuickAnswers from "./QuickAnswers.ts";

const SCRATCH = ProjectId.make("project-scratch");
const SCRATCH_ROOT = "/home/user/.t3/scratch";
const DEFAULT_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-fable-5-2",
};
const INVOICES = ThreadId.make("thread-invoices");
const APP = ProjectId.make("project-app");
const APP_COORDINATOR = ThreadId.make("thread-app-coordinator");

/** Antigravity as a live session reports it: its thinking option under the other id. */
const antigravity = {
  instanceId: ProviderInstanceId.make("antigravity"),
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  availability: "available",
  models: [
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            label: "Thinking Level",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    },
  ],
} as unknown as ServerProvider;

interface World {
  providers: ReadonlyArray<ServerProvider>;
  readonly shells: Map<
    ThreadId,
    { readonly modelSelection: ModelSelection; readonly runtimeMode: RuntimeMode }
  >;
  /** Each run's status and the order it was asked in. */
  readonly runs: Map<
    RunId,
    { status: string; readonly ordinal: number; readonly threadId: ThreadId }
  >;
  readonly missing: Set<string>;
}

const harness = Effect.fn("test.quickAnswers.harness")(function* () {
  const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
  const sent = yield* Queue.unbounded<
    ThreadManagementService.ThreadManagementSendInput & { runId: RunId }
  >();
  const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const world: World = {
    providers: [antigravity],
    shells: new Map(),
    runs: new Map(),
    missing: new Set(),
  };
  const latestOf = (threadId: ThreadId) =>
    [...world.runs]
      .filter(([, run]) => run.threadId === threadId)
      .map(([id, run]) => ({ id, ...run }))
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];

  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest({
      defaultModelSelection: DEFAULT_MODEL,
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.suspend(() => Effect.succeed(world.providers)),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.fromQueue(events) }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.sync(() => {
          if (filter?.messageRunIds !== undefined)
            return {
              messages: ["Reading the schema.", "Running the\nexport tests now."].map((text) => ({
                text,
              })),
            } as never;
          const latest = latestOf(threadId);
          return { runs: latest === undefined ? [] : [latest], runtimeRequests: [] } as never;
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed([]),
      getThreadShell: (threadId) =>
        Effect.sync(() => {
          if (threadId === APP_COORDINATOR)
            return {
              id: threadId,
              projectId: APP,
              title: "Coordinator",
              coordinator: true,
            } as never;
          const shell =
            world.shells.get(threadId) ??
            (threadId === INVOICES
              ? { modelSelection: DEFAULT_MODEL, runtimeMode: "full-access" as const }
              : undefined);
          return (
            shell === undefined
              ? null
              : {
                  id: threadId,
                  projectId: SCRATCH,
                  worktreePath: null,
                  branch: threadId === INVOICES ? "t3/invoice-export" : null,
                  archivedAt: null,
                  settledOverride: null,
                  modelSelection: shell.modelSelection,
                  runtimeMode: shell.runtimeMode,
                  latestRunId: threadId === INVOICES ? RunId.make("run-invoices") : null,
                }
          ) as never;
        }),
      sendToThread: (input) =>
        Effect.gen(function* () {
          const runId = RunId.make(`run-${world.runs.size + 1}`);
          world.runs.set(runId, {
            status: "running",
            ordinal:
              [...world.runs.values()].filter((run) => run.threadId === input.threadId).length + 1,
            threadId: input.threadId,
          });
          yield* Queue.offer(sent, { ...input, runId });
          return { run: { id: runId }, delivery: "queued" } as never;
        }),
      dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`quick-${world.shells.size + 1}`);
          world.shells.set(threadId, {
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
          });
          yield* Queue.offer(launches, input);
          return { threadId } as never;
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeedSome(
          (id === APP
            ? { id, title: "App", workspaceRoot: "/home/user/projects/app" }
            : { id, workspaceRoot: SCRATCH_ROOT }) as never,
        ),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      ensureScratchProject: Effect.succeed({ projectId: SCRATCH }),
      namedProjectsRoot: "/home/user/projects",
    }),
    Layer.mock(ProjectCoordinator.ProjectCoordinator)({
      status: Effect.succeed({
        projects: [
          {
            projectId: APP,
            project: "App",
            coordinatorThreadId: null,
            threads: [
              {
                threadId: INVOICES,
                title: "Invoice export",
                state: "working",
              },
            ],
            notShown: 0,
          },
        ],
      }),
    }),
    FileSystem.layerNoop({
      stat: (path) =>
        world.missing.has(path)
          ? Effect.fail(
              PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method: "stat" }),
            )
          : Effect.succeed({ type: "Directory" } as FileSystem.File.Info),
    }),
    NodeCrypto.layer,
    Layer.succeed(ServerActivation.ServerActivation, Effect.void),
  );
  const quick = yield* QuickAnswers.make.pipe(Effect.provide(dependencies));
  yield* quick.start();
  const runEnded = (input: { readonly runId: RunId; readonly status: "completed" | "failed" }) =>
    Effect.gen(function* () {
      const run = world.runs.get(input.runId)!;
      run.status = input.status;
      yield* Queue.offer(events, {
        id: `event-${input.runId}`,
        threadId: run.threadId,
        occurredAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
        type: "run.updated",
        payload: { id: input.runId, status: input.status },
      } as never);
    });
  const requested = (threadId: ThreadId, kind: "command" | "user_input") =>
    Queue.offer(events, {
      id: `event-request-${kind}`,
      threadId,
      occurredAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
      type: "runtime-request.updated",
      payload: { id: RuntimeRequestId.make(`request-${kind}`), kind, status: "pending" },
    } as never);
  return { quick, world, launches, sent, dispatched, runEnded, requested };
});

describe("QuickAnswers", () => {
  const told = (text: string) => ({ text, mode: "auto" as const });

  it.effect("sends the owner's words to a thread that reads unasked, after the status brief", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sent = yield* h.quick.message({ ...told("Tell App to add a CSV export."), id: "t-1" });
      const launched = yield* Queue.take(h.launches);
      assert.deepInclude(launched, {
        projectId: SCRATCH,
        title: "Deep thread",
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        quickAnswers: true,
      });
      // The setting's thinking option reaches the session under the id this model reports.
      assert.deepStrictEqual(launched.modelSelection, {
        ...DEFAULT_QUICK_MODEL_SELECTION,
        options: [{ id: "thought_level", value: "medium" }],
      });
      const message = yield* Queue.take(h.sent);
      // Ids and each thread's latest words, so a closer look is one read and most need none.
      assert.include(message.text, "not listed: settled threads, coordinators and this thread");
      assert.include(message.text, "- App (projectId project-app): 1 shown");
      assert.include(
        message.text,
        "  - Invoice export (working, threadId thread-invoices, branch t3/invoice-export). It last said: Running the export tests now.",
      );
      assert.isTrue(message.text.endsWith("\n\nThe owner says: Tell App to add a CSV export."));
      assert.strictEqual(message.messageId, "t-1");
      assert.strictEqual(message.mode, "auto");
      assert.notProperty(message, "senderThreadId");
      assert.deepStrictEqual(sent, {
        threadId: message.threadId,
        runId: message.runId,
        delivery: "queued",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps one thread for the next message, and replaces it once its folder is gone", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const first = yield* h.quick.message(told("What is running?"));
      yield* h.runEnded({ runId: first.runId, status: "completed" });
      const second = yield* h.quick.message(told("Is anything waiting on me?"));
      assert.strictEqual(second.threadId, first.threadId);
      assert.strictEqual(yield* Queue.size(h.launches), 1);
      yield* h.runEnded({ runId: second.runId, status: "completed" });

      h.world.missing.add(SCRATCH_ROOT);
      const third = yield* h.quick.message(told("What is running now?"));
      assert.deepInclude(yield* Queue.take(h.dispatched), {
        type: "thread.settle",
        threadId: first.threadId,
      });
      assert.notStrictEqual(third.threadId, first.threadId);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "runs in the agent's Auto mode where it offers one, replacing a thread opened without",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        const first = yield* h.quick.message(told("What is running?"));
        assert.strictEqual((yield* Queue.take(h.launches)).runtimeMode, "auto-accept-edits");
        yield* h.runEnded({ runId: first.runId, status: "completed" });

        // Antigravity reports Auto only once a session has advertised it.
        h.world.providers = [
          { ...antigravity, supportedRuntimeModes: ["approval-required", "auto"] },
        ];
        const second = yield* h.quick.message(told("And now?"));
        assert.strictEqual((yield* Queue.take(h.launches)).runtimeMode, "auto");
        assert.notStrictEqual(second.threadId, first.threadId);
      }).pipe(Effect.scoped),
  );

  it.effect("declines what the deep thread asks to do, so no answer waits on an approval", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { threadId } = yield* h.quick.message(told("What is running?"));
      // Another thread's requests are its owner's to answer.
      yield* h.requested(INVOICES, "command");
      yield* h.requested(threadId, "command");
      assert.deepInclude(yield* Queue.take(h.dispatched), {
        type: "runtime-request.respond",
        threadId,
        requestId: RuntimeRequestId.make("request-command"),
        decision: "decline",
      });
      yield* h.requested(threadId, "user_input");
      assert.deepInclude(yield* Queue.take(h.dispatched), {
        type: "thread.user-input.dismiss",
        threadId,
        requestId: RuntimeRequestId.make("request-user_input"),
      });
      assert.strictEqual(yield* Queue.size(h.dispatched), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("names a project coordinator asking up, and refuses the thread messaging itself", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sent = yield* h.quick.message({
        text: "Should App and Docs share the auth library?",
        mode: "queue",
        senderThreadId: APP_COORDINATOR,
      });
      const message = yield* Queue.take(h.sent);
      assert.strictEqual(message.senderThreadId, APP_COORDINATOR);
      assert.isTrue(
        message.text.endsWith(
          `\n\nFrom the coordinator of "App" (threadId ${APP_COORDINATOR}):\nShould App and Docs share the auth library?`,
        ),
      );

      const refused = yield* Effect.flip(
        h.quick.message({ ...told("Hello me"), senderThreadId: sent.threadId }),
      );
      assert.strictEqual(
        refused.reason,
        "That is you. Name the project whose coordinator this is for.",
      );
      assert.strictEqual(yield* Queue.size(h.sent), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("falls back to the default model when the chosen one's provider is missing", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.world.providers = [];
      yield* h.quick.message(told("What is running?"));
      assert.deepStrictEqual((yield* Queue.take(h.launches)).modelSelection, DEFAULT_MODEL);
    }).pipe(Effect.scoped),
  );
});
