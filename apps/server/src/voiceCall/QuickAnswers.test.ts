import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_QUICK_MODEL_SELECTION } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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
const ANSWER = "Invoice export is running its tests; nothing needs you.";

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
  /** What the quick thread has said in its latest run. */
  said: ReadonlyArray<string>;
  /** The requests and tool calls of the quick thread's latest run. */
  turnItems: ReadonlyArray<{ readonly type: string; readonly status: string }>;
  readonly missing: Set<string>;
}

const harness = Effect.fn("test.quickAnswers.harness")(function* () {
  const launches = yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>();
  const sent = yield* Queue.unbounded<
    ThreadManagementService.ThreadManagementSendInput & { runId: RunId }
  >();
  const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  /** Offered each time a run's requests and tool calls are read. */
  const checks = yield* Queue.unbounded<ThreadId>();
  const world: World = {
    providers: [antigravity],
    shells: new Map(),
    runs: new Map(),
    said: [],
    turnItems: [],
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
              messages: (threadId === INVOICES
                ? ["Reading the schema.", "Running the\nexport tests now."]
                : world.said
              ).map((text) => ({ text })),
            } as never;
          if (filter?.turnItemTypes !== undefined) return { turnItems: world.turnItems } as never;
          if (filter?.runIds !== undefined)
            return {
              runs: filter.runIds.flatMap((id) => {
                const run = world.runs.get(id);
                return run === undefined ? [] : [{ id, ...run }];
              }),
            } as never;
          const latest = latestOf(threadId);
          return { runs: latest === undefined ? [] : [latest], runtimeRequests: [] } as never;
        }).pipe(
          Effect.tap(() =>
            filter?.turnItemTypes === undefined ? Effect.void : Queue.offer(checks, threadId),
          ),
        ),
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
  const quick = yield* QuickAnswers.makeWith({ answerWithin: "20 seconds" }).pipe(
    Effect.provide(dependencies),
  );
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
  return { quick, world, launches, sent, dispatched, runEnded, requested, checks };
});

describe("QuickAnswers", () => {
  it.effect("asks the quick model in a thread that reads unasked and returns its answer", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.world.said = [ANSWER];
      const asking = yield* Effect.forkChild(h.quick.ask("What is Invoice export doing?"));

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
      const question = yield* Queue.take(h.sent);
      // Ids and each thread's latest words, so a closer look is one read and most need none.
      assert.include(question.text, "not listed: settled threads, coordinators and this thread");
      assert.include(question.text, "- App (projectId project-app): 1 shown");
      assert.include(
        question.text,
        "  - Invoice export (working, threadId thread-invoices, branch t3/invoice-export). It last said: Running the export tests now.",
      );
      assert.isTrue(question.text.endsWith("The owner asks: What is Invoice export doing?"));

      yield* h.runEnded({ runId: question.runId, status: "completed" });
      assert.deepStrictEqual(yield* Fiber.join(asking), { status: "answered", answer: ANSWER });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps one warm thread for the next question, and replaces it once its folder is gone",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        h.world.said = [ANSWER];
        const first = yield* Effect.forkChild(h.quick.ask("What is running?"));
        yield* Queue.take(h.launches);
        const firstQuestion = yield* Queue.take(h.sent);
        yield* h.runEnded({ runId: firstQuestion.runId, status: "completed" });
        yield* Fiber.join(first);

        const second = yield* Effect.forkChild(h.quick.ask("Is anything waiting on me?"));
        const secondQuestion = yield* Queue.take(h.sent);
        assert.strictEqual(secondQuestion.threadId, firstQuestion.threadId);
        assert.strictEqual(yield* Queue.size(h.launches), 0);
        yield* h.runEnded({ runId: secondQuestion.runId, status: "completed" });
        yield* Fiber.join(second);

        h.world.missing.add(SCRATCH_ROOT);
        const third = yield* Effect.forkChild(h.quick.ask("What is running now?"));
        assert.deepInclude(yield* Queue.take(h.dispatched), {
          type: "thread.settle",
          threadId: firstQuestion.threadId,
        });
        yield* Queue.take(h.launches);
        const thirdQuestion = yield* Queue.take(h.sent);
        assert.notStrictEqual(thirdQuestion.threadId, firstQuestion.threadId);
        yield* h.runEnded({ runId: thirdQuestion.runId, status: "completed" });
        yield* Fiber.join(third);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "runs in the agent's Auto mode where it offers one, replacing a thread opened without",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        h.world.said = [ANSWER];
        const first = yield* Effect.forkChild(h.quick.ask("What is running?"));
        assert.strictEqual((yield* Queue.take(h.launches)).runtimeMode, "auto-accept-edits");
        const firstQuestion = yield* Queue.take(h.sent);
        yield* h.runEnded({ runId: firstQuestion.runId, status: "completed" });
        yield* Fiber.join(first);

        // Antigravity reports Auto only once a session has advertised it.
        h.world.providers = [
          { ...antigravity, supportedRuntimeModes: ["approval-required", "auto"] },
        ];
        const second = yield* Effect.forkChild(h.quick.ask("And now?"));
        assert.strictEqual((yield* Queue.take(h.launches)).runtimeMode, "auto");
        const secondQuestion = yield* Queue.take(h.sent);
        assert.notStrictEqual(secondQuestion.threadId, firstQuestion.threadId);
        yield* h.runEnded({ runId: secondQuestion.runId, status: "completed" });
        yield* Fiber.join(second);
      }).pipe(Effect.scoped),
  );

  it.effect("warms the thread before the first question, which then cuts the warm-up short", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.world.said = [ANSWER];
      yield* h.quick.warm;
      yield* Queue.take(h.launches);
      const warmUp = yield* Queue.take(h.sent);
      assert.include(warmUp.text, "reply with only: Ready.");
      assert.strictEqual(warmUp.mode, "queue");
      // A second call's warm-up leaves a busy thread alone.
      yield* h.quick.warm;
      assert.strictEqual(yield* Queue.size(h.sent), 0);

      const asking = yield* Effect.forkChild(h.quick.ask("What is running?"));
      const question = yield* Queue.take(h.sent);
      assert.strictEqual(question.threadId, warmUp.threadId);
      assert.strictEqual(question.mode, "restart");
      h.world.runs.get(warmUp.runId)!.status = "interrupted";
      yield* h.runEnded({ runId: question.runId, status: "completed" });
      assert.deepStrictEqual(yield* Fiber.join(asking), { status: "answered", answer: ANSWER });

      // Once the warm-up is over, questions queue as usual.
      const next = yield* Effect.forkChild(h.quick.ask("And now?"));
      const nextQuestion = yield* Queue.take(h.sent);
      assert.strictEqual(nextQuestion.mode, "queue");
      yield* h.runEnded({ runId: nextQuestion.runId, status: "completed" });
      yield* Fiber.join(next);
    }).pipe(Effect.scoped),
  );

  it.effect("declines what the quick thread asks to do, so no answer waits on an approval", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.world.said = [ANSWER];
      const asking = yield* Effect.forkChild(h.quick.ask("What is running?"));
      const question = yield* Queue.take(h.sent);

      yield* h.requested(question.threadId, "command");
      assert.deepInclude(yield* Queue.take(h.dispatched), {
        type: "runtime-request.respond",
        threadId: question.threadId,
        requestId: RuntimeRequestId.make("request-command"),
        decision: "decline",
      });
      yield* h.requested(question.threadId, "user_input");
      assert.deepInclude(yield* Queue.take(h.dispatched), {
        type: "thread.user-input.dismiss",
        threadId: question.threadId,
        requestId: RuntimeRequestId.make("request-user_input"),
      });
      // Another thread's requests are its owner's to answer.
      yield* h.requested(INVOICES, "command");

      yield* h.runEnded({ runId: question.runId, status: "completed" });
      yield* Fiber.join(asking);
      assert.strictEqual(yield* Queue.size(h.dispatched), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("tells the owner once when the warm-up's read had to ask for approval", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      h.world.said = [ANSWER];
      yield* h.quick.warm;
      const warmUp = yield* Queue.take(h.sent);
      assert.include(warmUp.text, "t3_project_list");
      h.world.turnItems = [
        { type: "dynamic_tool", status: "failed" },
        { type: "approval_request", status: "waiting" },
      ];
      yield* h.runEnded({ runId: warmUp.runId, status: "completed" });
      yield* Queue.take(h.checks);
      h.world.turnItems = [];

      const first = yield* Effect.forkChild(h.quick.ask("What is running?"));
      yield* h.runEnded({ runId: (yield* Queue.take(h.sent)).runId, status: "completed" });
      const told = yield* Fiber.join(first);
      assert.strictEqual(told.status, "answered");
      if (told.status !== "answered") return;
      assert.include(told.note, "failed its check when the call began");
      assert.include(told.note, "nobody can approve on a call");

      const second = yield* Effect.forkChild(h.quick.ask("And now?"));
      yield* h.runEnded({ runId: (yield* Queue.take(h.sent)).runId, status: "completed" });
      assert.deepStrictEqual(yield* Fiber.join(second), { status: "answered", answer: ANSWER });
    }).pipe(Effect.scoped),
  );

  it.effect("asks once more when a run ends without a word, and fails if that does too", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      // Antigravity ends the turn silently when a request is declined.
      const asking = yield* Effect.forkChild(h.quick.ask("Is the queue clear?"));
      const question = yield* Queue.take(h.sent);
      yield* h.runEnded({ runId: question.runId, status: "completed" });
      const nudge = yield* Queue.take(h.sent);
      assert.strictEqual(nudge.threadId, question.threadId);
      assert.include(nudge.text, "without calling tools");
      h.world.said = [ANSWER];
      yield* h.runEnded({ runId: nudge.runId, status: "completed" });
      assert.deepStrictEqual(yield* Fiber.join(asking), { status: "answered", answer: ANSWER });

      h.world.said = [];
      const again = yield* Effect.forkChild(h.quick.ask("And the checks?"));
      yield* h.runEnded({ runId: (yield* Queue.take(h.sent)).runId, status: "completed" });
      yield* h.runEnded({ runId: (yield* Queue.take(h.sent)).runId, status: "completed" });
      assert.deepStrictEqual(yield* Fiber.join(again), {
        status: "failed",
        error: "It ended without an answer.",
      });
      assert.strictEqual(yield* Queue.size(h.sent), 0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "past the wait, says it is still working with what it has, and hands over the rest",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        const asking = yield* Effect.forkChild(h.quick.ask("Why did the CSV tests fail?"));
        const question = yield* Queue.take(h.sent);
        h.world.said = ["The date column looks wrong so far."];

        yield* TestClock.adjust("20 seconds");
        const working = yield* Fiber.join(asking);
        assert.strictEqual(working.status, "working");
        if (working.status !== "working") return;
        assert.strictEqual(working.partial, "The date column looks wrong so far.");

        const landed = yield* Effect.forkChild(working.landed);
        h.world.said = ["A date column was parsed as text."];
        yield* h.runEnded({ runId: question.runId, status: "completed" });
        assert.deepStrictEqual(yield* Fiber.join(landed), {
          answer: "A date column was parsed as text.",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("passes the owner's words on after the status brief, and replies on the run", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sent = yield* h.quick.message({ text: "Tell App to add a CSV export.", id: "text-1" });
      yield* Queue.take(h.launches);
      const message = yield* Queue.take(h.sent);
      assert.include(message.text, "- App (projectId project-app): 1 shown");
      assert.isTrue(message.text.endsWith("\n\nThe owner says: Tell App to add a CSV export."));
      assert.strictEqual(message.messageId, "text-1");
      assert.notProperty(message, "senderThreadId");
      assert.deepStrictEqual(sent, {
        threadId: message.threadId,
        runId: message.runId,
        delivery: "queued",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("names a project coordinator asking up, and refuses the thread messaging itself", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const sent = yield* h.quick.message({
        text: "Should App and Docs share the auth library?",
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
        h.quick.message({ text: "Hello me", senderThreadId: sent.threadId }),
      );
      assert.strictEqual(
        refused.reason,
        "That is you. Name the project whose coordinator this is for.",
      );
      assert.strictEqual(yield* Queue.size(h.sent), 0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to the default model, and says so, when the quick instance is missing",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        h.world.providers = [];
        h.world.said = [ANSWER];
        const asking = yield* Effect.forkChild(h.quick.ask("What is running?"));
        assert.deepStrictEqual((yield* Queue.take(h.launches)).modelSelection, DEFAULT_MODEL);
        const question = yield* Queue.take(h.sent);
        yield* h.runEnded({ runId: question.runId, status: "completed" });
        const answered = yield* Fiber.join(asking);
        assert.strictEqual(answered.status, "answered");
        if (answered.status !== "answered") return;
        assert.strictEqual(answered.answer, ANSWER);
        assert.include(answered.note, "there is no antigravity provider");
        assert.include(answered.note, "claude-fable-5-2");
      }).pipe(Effect.scoped),
  );
});
