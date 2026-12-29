// @effect-diagnostics nodeBuiltinImport:off - the test signs as Telnyx does, with Ed25519.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type ServerSettings,
  type VoiceCallSettings,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import type { ThreadState } from "../project/threadState.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as CallLookups from "./CallLookups.ts";
import * as CallRecord from "./CallRecord.ts";
import * as CallSummary from "./CallSummary.ts";
import * as VoiceCallHttp from "./http.ts";
import * as Live from "./live.ts";
import * as QuickAnswers from "./QuickAnswers.ts";
import { makeTelnyxClient, verifyTelnyxSignature } from "./telnyx.ts";
import * as VoiceCalls from "./VoiceCalls.ts";

const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");
const sign = (signed: string, timestamp: number) => ({
  "telnyx-timestamp": String(timestamp),
  "telnyx-signature-ed25519": NodeCrypto.sign(
    null,
    Buffer.from(`${timestamp}|${signed}`),
    privateKey,
  ).toString("base64"),
});

const OWNER = "+15550100";
const LINE = "+15550199";
const PROJECT = ProjectId.make("project-app");
const GLUT = ProjectId.make("project-glut");
/** App's coordinator. */
const COORDINATOR = ThreadId.make("coordinator");
/** The deep thread, over every project, where words that name no project go. */
const DEEP_THREAD = ThreadId.make("deep-thread");
const GLUT_COORDINATOR = ThreadId.make("glut-coordinator");
const WORKER = ThreadId.make("thread-invoices");
const GLUT_WORKER = ThreadId.make("thread-glut-export");
const PROJECT_TITLES = new Map([
  [PROJECT, "App"],
  [GLUT, "GlutWorks"],
]);
const REPLY = "Started Invoice export from main. Nothing needs you.";
const FAILURE = "The workspace folder /home/user/app no longer exists.";
const FAKE_MODEL_PATH = "/fake-openai-live";
/** The floor is checked this often, so a free floor is used at most this long after it frees. */
const FLOOR_TICK_MS = 300;

type Json = { readonly [key: string]: unknown };

/** What the fake projections answer with; tests change it between steps. */
interface World {
  workerRunStatus: "running" | "completed" | "failed";
  pending: ReadonlyArray<{ readonly id: RuntimeRequestId; readonly kind: string }>;
  steerable: boolean;
  /** A message waiting behind the worker's run. */
  queuedBehind: boolean;
  /** What the worker's ended turn left running. */
  background: ReadonlyArray<{ readonly kind: string; readonly description: string }>;
  /** What a thread's finished run says. */
  reply: string;
  /** What the small model answers a request for a summary with. */
  summary: Json;
  /** Holds a code search back until it completes. */
  searchGate: Effect.Effect<void>;
  /** What the status says Invoice export is doing. */
  invoiceState: ThreadState;
}

const QUESTION = RuntimeRequestId.make("request-1");

const settings = (openaiKey: string, overrides: Partial<VoiceCallSettings>) =>
  ({
    cloudSpeechCredentials: { openai: openaiKey, xai: "", openrouter: "" },
    voiceCalls: {
      enabled: true,
      // Older configs name a project; it is ignored now.
      projectId: PROJECT,
      telnyxApiKey: "telnyx-key",
      telnyxPublicKey: PUBLIC_KEY,
      telnyxConnectionId: "connection-1",
      telnyxNumber: LINE,
      ownerNumber: OWNER,
      pin: "4719",
      notifyCeiling: "call",
      quietHoursStart: "",
      quietHoursEnd: "",
      publicUrl: "https://host.example",
      voice: "marin",
      ...overrides,
    },
  }) as unknown as ServerSettings;

const harness = Effect.fn("test.voiceCalls.harness")(function* (
  options: {
    readonly openaiKey?: string;
    readonly calls?: Partial<VoiceCallSettings>;
    /** The voice model refuses the session, as OpenAI does for an account with no credit. */
    readonly refuseSession?: boolean;
  } = {},
) {
  const telnyxRequests = yield* Queue.unbounded<{ url: string; body: Json }>();
  /** Everything the calls' records were given, in order. */
  const recorded: Array<CallRecord.CallRecordEntry> = [];
  /** Replies the bridge asked the small model to sum up. */
  const summarized = yield* Queue.unbounded<Json>();
  const sent = yield* Queue.unbounded<{
    threadId: ThreadId;
    text: string;
    mode: string;
    messageId: MessageId;
    runId: RunId;
  }>();
  const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand | { type: "interrupt" }>();
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const toModel = yield* Queue.unbounded<Json>();
  const modelWriter = yield* Deferred.make<Socket.Writer>();
  const fakeModelUrl = yield* Deferred.make<string>();
  const world: World = {
    workerRunStatus: "running",
    pending: [],
    steerable: true,
    queuedBehind: false,
    background: [],
    reply: REPLY,
    summary: {},
    searchGate: Effect.void,
    invoiceState: "working",
  };
  /** A thread whose reply was read, which the bridge then queues for the owner. */
  const replied = yield* Queue.unbounded<ThreadId>();
  const deep = yield* Queue.unbounded<{
    text: string;
    mode: string;
    id: string | undefined;
    senderThreadId: ThreadId | undefined;
    runId: RunId;
  }>();
  const updatedAt = DateTime.subtract(yield* DateTime.now, { minutes: 5 });
  let runs = 0;
  const workers = [
    { id: WORKER, projectId: PROJECT, title: "Invoice export", settledAt: null, updatedAt },
    { id: GLUT_WORKER, projectId: GLUT, title: "CSV export", settledAt: null, updatedAt },
  ];
  const coordinatorError = (reason: string) =>
    new ProjectCoordinator.ProjectCoordinatorError({ reason });
  const recordSend = (input: {
    readonly threadId: ThreadId;
    readonly text: string;
    readonly mode: string;
    readonly messageId: MessageId;
  }) =>
    Effect.gen(function* () {
      if ((input.mode === "steer" || input.mode === "restart") && !world.steerable)
        return yield* new ThreadManagementService.ThreadManagementNoSteerableRunError({
          threadId: input.threadId,
          mode: input.mode === "restart" ? "restart" : "steer",
        });
      const runId = RunId.make(`run-${++runs}`);
      yield* Queue.offer(sent, { ...input, runId });
      return {
        run: { id: runId },
        delivery:
          input.mode === "queue" || (input.mode === "auto" && !world.steerable)
            ? ("queued" as const)
            : ("steered" as const),
      };
    });

  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      if (request.url === CallSummary.SUMMARY_URL) {
        yield* Queue.offer(summarized, JSON.parse(new TextDecoder().decode(bytes)) as Json);
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(world.summary), { status: 200 }),
        );
      }
      yield* Queue.offer(telnyxRequests, {
        url: request.url,
        body: JSON.parse(new TextDecoder().decode(bytes)),
      });
      return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
    }),
  );
  // Stands in for OpenAI GPT-Live: records what the bridge sends and lets the test speak as it.
  const fakeModel = HttpRouter.add(
    "GET",
    FAKE_MODEL_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* socket.writer;
          yield* Deferred.succeed(modelWriter, writer);
          const reader = yield* socket.reader;
          return yield* Effect.forever(
            reader.pull.pipe(
              Effect.flatMap((frames) =>
                Effect.forEach(frames, (frame) => {
                  const event = JSON.parse(String(frame)) as Json;
                  // As the real model does, it accepts or refuses the session it is asked for.
                  return Queue.offer(toModel, event).pipe(
                    Effect.andThen(
                      event.type === "session.start"
                        ? writer.write(
                            JSON.stringify(
                              options.refuseSession
                                ? {
                                    type: "error",
                                    error: { code: "insufficient_quota", message: "No credit." },
                                  }
                                : { type: "session.started" },
                            ),
                          )
                        : Effect.void,
                    ),
                  );
                }),
              ),
            ),
          );
        }),
      ).pipe(Effect.ignore);
      return HttpServerResponse.empty();
    }),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.mock(ServerSettingsModule.ServerSettingsService)({
      getSettings: Effect.succeed(settings(options.openaiKey ?? "sk-test", options.calls ?? {})),
    }),
    Layer.mock(SecretResolver.SecretResolver)({}),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => NodeCrypto.randomBytes(size)),
    ),
    Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
      inspectConnector: Effect.succeed(null),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromQueue(domainEvents),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (id) =>
        Effect.succeed(
          (id === COORDINATOR
            ? { id, title: "Coordinator", coordinator: true, projectId: PROJECT }
            : { id, projectId: PROJECT }) as never,
        ),
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.sync(() => {
          if (filter?.turnItemRequestIds !== undefined)
            return {
              turnItems: [
                {
                  type: "user_input_request",
                  requestId: QUESTION,
                  questions: [
                    {
                      id: "format",
                      question: "Which format should the export use?",
                      options: [
                        { label: "CSV", description: "Comma separated", value: "csv" },
                        { label: "PDF", description: "Printable" },
                      ],
                    },
                  ],
                },
              ],
            } as never;
          if (filter?.turnItemStatuses !== undefined)
            return {
              turnItems: [{ type: "command_execution", title: null, input: "vp test", ordinal: 2 }],
            } as never;
          if (filter?.turnItemTypes !== undefined)
            return {
              turnItems: [{ type: "error", ordinal: 1, failure: { message: FAILURE } }],
            } as never;
          if (filter?.messageRunIds !== undefined) {
            Queue.offerUnsafe(replied, threadId);
            // A queued message's run has said nothing yet.
            return {
              messages: filter.messageRunIds.some((id) => id !== "queued-run")
                ? [{ text: world.reply }]
                : [],
            } as never;
          }
          return {
            runs:
              threadId === WORKER
                ? [
                    { id: RunId.make("worker-run"), ordinal: 1, status: world.workerRunStatus },
                    ...(world.queuedBehind
                      ? [{ id: RunId.make("queued-run"), ordinal: 2, status: "queued" }]
                      : []),
                  ]
                : [],
            runtimeRequests: threadId === WORKER ? world.pending : [],
          } as never;
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed({
          id,
          projectId: id === GLUT_COORDINATOR ? GLUT : PROJECT,
          title: "Coordinator",
          coordinator: true,
          pendingBackgroundTasks: id === WORKER ? world.background : [],
        } as never),
      sendToThread: (input) =>
        recordSend({
          threadId: input.threadId,
          text: input.text,
          mode: input.mode,
          messageId: input.messageId,
        }) as never,
      dispatch: (command) => Queue.offer(commands, command).pipe(Effect.as({} as never)),
      interruptThread: () =>
        Queue.offer(commands, { type: "interrupt" }).pipe(
          Effect.as({ type: "interrupt_requested" } as never),
        ),
    }),
    // Routing by name is ProjectCoordinator's, tested there; this stands in with its answers.
    Layer.mock(ProjectCoordinator.ProjectCoordinator)({
      status: Effect.sync(() => ({
        projects: [
          {
            projectId: PROJECT,
            project: "App",
            coordinatorThreadId: null,
            threads: [{ threadId: WORKER, title: "Invoice export", state: world.invoiceState }],
            notShown: 0,
          },
          {
            projectId: GLUT,
            project: "GlutWorks",
            coordinatorThreadId: GLUT_COORDINATOR,
            threads: [{ threadId: GLUT_WORKER, title: "CSV export", state: "done" }],
            notShown: 0,
          },
        ],
      })),
      findThread: ({ name, project }) =>
        Effect.gen(function* () {
          if (project !== undefined && !"glutworks".includes(project.toLowerCase()))
            return yield* coordinatorError(`No project is called "${project}".`);
          const matches = workers.filter(
            (worker) =>
              (project === undefined || worker.projectId === GLUT) &&
              worker.title.toLowerCase().includes(name.toLowerCase()),
          );
          if (matches.length === 0)
            return yield* coordinatorError(`No active thread is called "${name}".`);
          if (matches.length > 1)
            return yield* coordinatorError(
              `"${name}" matches threads in "App" and "GlutWorks". Ask which project.`,
            );
          return matches[0] as never;
        }),
      message: (input) =>
        Effect.gen(function* () {
          if (input.project.toLowerCase() !== "glutworks")
            return yield* coordinatorError(
              `"${input.project}" could be "GlutWorks" or "GlutTools". Ask which one.`,
            );
          const threadId = GLUT_COORDINATOR;
          const messageId = MessageId.make(input.id ?? "message");
          const result = yield* recordSend({
            threadId,
            text: input.text,
            mode: input.mode,
            messageId,
          }).pipe(Effect.mapError((error) => coordinatorError(error.message)));
          return {
            threadId,
            project: "GlutWorks",
            messageId,
            run: result.run as never,
            delivery: result.delivery,
          };
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) => Effect.succeedSome({ id, title: PROJECT_TITLES.get(id) } as never),
    }),
    Layer.succeed(
      Live.LiveConnector,
      Live.LiveConnector.of({
        connect: () =>
          Socket.makeWebSocket(Deferred.await(fakeModelUrl)).pipe(
            Effect.provide(NodeSocket.layerWebSocketConstructor),
          ),
      }),
    ),
    Layer.succeed(ServerActivation.ServerActivation, Effect.void),
    Layer.mock(QuickAnswers.QuickAnswers)({
      start: () => Effect.void,
      message: (input) =>
        Effect.gen(function* () {
          const runId = RunId.make(`run-${++runs}`);
          yield* Queue.offer(deep, {
            text: input.text,
            mode: input.mode,
            id: input.id,
            senderThreadId: input.senderThreadId,
            runId,
          });
          return { threadId: DEEP_THREAD, runId, delivery: "queued" as const };
        }),
    }),
    Layer.mock(CallRecord.CallRecord)({
      // Through the real scrub, as a line of the file would be.
      open: (_direction, pin) =>
        Effect.succeed((entry) =>
          Effect.sync(
            () =>
              void recorded.push(
                JSON.parse(CallRecord.withoutPin(pin)(JSON.stringify(entry))) as never,
              ),
          ),
        ),
    }),
    Layer.mock(CallLookups.CallLookups)({
      searchCode: ({ project, query }) =>
        Effect.suspend(() => world.searchGate).pipe(
          Effect.as({ project, matches: [`src/export.ts:12: ${query}`], truncated: false }),
        ),
      pullRequests: ({ project }) =>
        Effect.succeed({ error: `No project is called "${project}".` }),
    }),
  );
  const context = yield* Layer.build(
    HttpRouter.serve(Layer.mergeAll(VoiceCallHttp.routesLayer, fakeModel), {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(VoiceCalls.layer.pipe(Layer.provide(dependencies))),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(context, HttpServer.HttpServer).address as NetAddress.InetAddress;
  const origin = `http://127.0.0.1:${address.port}`;
  yield* Deferred.succeed(fakeModelUrl, `ws://127.0.0.1:${address.port}${FAKE_MODEL_PATH}`);
  const calls = Context.get(context, VoiceCalls.VoiceCalls);
  yield* calls.start();
  return {
    origin,
    world,
    replied,
    deep,
    telnyxRequests,
    summarized,
    recorded,
    sent,
    commands,
    domainEvents,
    toModel,
    calls,
    // A tool call on its own is a whole backend response: it begins, names the call, and ends.
    speakAsModel: (event: Json) =>
      Deferred.await(modelWriter).pipe(
        Effect.flatMap((writer) =>
          Effect.forEach(
            isToolCall(event)
              ? [backendResponse("created"), event, backendResponse("completed")]
              : [event],
            (each) => writer.write(JSON.stringify(each)),
            { discard: true },
          ),
        ),
        Effect.orDie,
      ),
    /** One event as it is, for a backend response that makes several tool calls. */
    speakRaw: (event: Json) =>
      Deferred.await(modelWriter).pipe(
        Effect.flatMap((writer) => writer.write(JSON.stringify(event))),
        Effect.orDie,
      ),
    runEnded: (threadId: ThreadId, runId: RunId, status: "completed" | "failed") =>
      Queue.offer(domainEvents, {
        id: `event-${runId}`,
        threadId,
        occurredAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
        type: "run.updated",
        payload: { id: runId, status, userMessageId: "unused" },
      } as never),
  };
});

const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));

// Requests the test sends as Telnyx would, over a real connection to the test server.
const realHttp = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie);

const postWebhook = Effect.fn("test.voiceCalls.postWebhook")(function* (
  origin: string,
  event: unknown,
  headers?: Record<string, string>,
) {
  const body = JSON.stringify(event);
  const signed = headers ?? sign(body, yield* nowSeconds);
  const response = yield* HttpClientRequest.post(
    `${origin}${VoiceCalls.VOICE_CALL_WEBHOOK_PATH}`,
  ).pipe(
    HttpClientRequest.setHeaders(signed),
    HttpClientRequest.bodyText(body, "application/json"),
    realHttp,
  );
  return response.status;
});

const incoming = (from: string) => ({
  data: {
    event_type: "call.initiated",
    payload: { call_control_id: "call-1", from, to: LINE, direction: "incoming", state: "parked" },
  },
});

const callEvent = (type: string, clientState: unknown, extra: Json = {}) => ({
  data: {
    event_type: type,
    payload: { call_control_id: "call-2", client_state: clientState, ...extra },
  },
});

let textIds = 0;
const textFrom = (from: string, text: string) => ({
  data: {
    event_type: "message.received",
    payload: {
      id: `message-${++textIds}`,
      direction: "inbound",
      from: { phone_number: from, carrier: "Carrier", line_type: "Wireless" },
      to: [{ phone_number: LINE }],
      text,
    },
  },
});

/** Telnyx's delivery report for a text this server sent. */
const textFinalized = (text: string, status: string, errors: ReadonlyArray<Json> = []) => ({
  data: {
    event_type: "message.finalized",
    payload: {
      id: `message-${++textIds}`,
      direction: "outbound",
      from: { phone_number: LINE },
      to: [{ phone_number: OWNER, status }],
      text,
      errors,
    },
  },
});

/** The start or end of one of the backend model's responses. */
const backendResponse = (stage: "created" | "completed") => ({
  type: "response.event",
  delegation_id: "delegation-1",
  event: { type: `response.${stage}` },
});
const isToolCall = (event: Json) =>
  (event.event as { type?: string } | undefined)?.type === "response.output_item.done";

/** A tool call from the backend model, as the voice model's session passes it on. */
const toolCall = (name: string, args: Json) => ({
  type: "response.event",
  delegation_id: "delegation-1",
  event: {
    type: "response.output_item.done",
    item: {
      type: "function_call",
      call_id: `call-${name}`,
      name,
      arguments: JSON.stringify(args),
    },
  },
});

interface Backend {
  readonly instructions: string;
  readonly tools: ReadonlyArray<{ readonly type: string; readonly name: string }>;
  readonly parallel_tool_calls?: boolean;
  readonly tool_choice?: unknown;
}
/** What a session start or update gives the backend model to work from. */
const backendOf = (event: Json) =>
  (event.session as { delegation: { type: string; responses: Backend } }).delegation.responses;
const toolNames = (event: Json) =>
  backendOf(event).tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : []));
const searchesWeb = (event: Json) =>
  backendOf(event).tools.some((tool) => tool.type === "web_search");

/** The output the bridge returned for a tool call, and any change of backend made before it. */
const toolResult = Effect.fn("test.voiceCalls.toolResult")(function* (queue: Queue.Queue<Json>) {
  let event = yield* Queue.take(queue);
  const reconfigured = event.type === "session.update" ? event : null;
  // With the line's tools, the voice is told what is running, silently. The backend model reads
  // where things stand in the PIN's result instead.
  let running: string | null = null;
  if (reconfigured) {
    const told = yield* Queue.take(queue);
    assert.strictEqual(told.type, "session.thinking.append");
    running = String(told.content);
    event = yield* Queue.take(queue);
  }
  assert.strictEqual(event.type, "response.item.create");
  const item = event.item as { type: string; output: string };
  assert.strictEqual(item.type, "function_call_output");
  assert.strictEqual((yield* Queue.take(queue)).type, "response.create");
  return { output: JSON.parse(item.output) as Json, reconfigured, running };
});

/**
 * An update as the floor hands it over: the backend model is told, then the voice model is given
 * one line to say in its own turn.
 */
const passedOn = Effect.fn("test.voiceCalls.passedOn")(function* (queue: Queue.Queue<Json>) {
  const note = yield* Queue.take(queue);
  assert.deepInclude(note.item, { type: "message", role: "developer" });
  const backend = (note.item as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(backend, /^The owner is being told this now, in one line\. /);
  const said = yield* Queue.take(queue);
  assert.strictEqual(said.type, "session.commentary.append");
  assert.strictEqual(said.delegation_id, null);
  const line = String(said.content);
  assert.notInclude(line, "\n");
  assert.isAtMost(line.length, 201);
  return { backend, said: line };
});

/** What the floor tells both models, silently, about what waits for the owner. */
const listed = Effect.fn("test.voiceCalls.listed")(function* (queue: Queue.Queue<Json>) {
  const note = yield* Queue.take(queue);
  assert.strictEqual(note.type, "session.thinking.append");
  const text = String(note.content);
  assert.deepInclude((yield* Queue.take(queue)).item, {
    role: "developer",
    content: [{ type: "input_text", text }],
  });
  return text;
});

/** Something the bridge handed the voice model to say when the owner is not speaking. */
const spokenNote = Effect.fn("test.voiceCalls.spokenNote")(function* (queue: Queue.Queue<Json>) {
  const note = yield* Queue.take(queue);
  assert.strictEqual(note.type, "session.commentary.append");
  return String(note.content);
});

/**
 * A lookup whose answer must be the next thing the voice model gets: the bridge has handled all
 * that came before, and the floor handed nothing over in the meantime.
 */
const nothingHandedOver = (h: Effect.Success<ReturnType<typeof harness>>) =>
  h.speakAsModel(toolCall("status", {})).pipe(Effect.andThen(toolResult(h.toModel)), Effect.asVoid);

/** Words on the call as the voice model hears them, once the bridge has taken them in. */
const wordsOn = (h: Effect.Success<ReturnType<typeof harness>>, toPhone: Queue.Queue<Json>) => {
  const words = (type: string) => (delta: string) =>
    h.speakAsModel({ type, delta }).pipe(
      // Frames are handled in order, so the audio coming through marks the words as handled.
      Effect.andThen(h.speakAsModel({ type: "session.output_audio.delta", delta: "AAAA" })),
      Effect.andThen(Queue.take(toPhone)),
      Effect.asVoid,
    );
  return {
    owner: words("session.input_transcript.delta"),
    voice: words("session.output_transcript.delta"),
  };
};

/** Joins a call's media socket as Telnyx would, once the call is answered. */
const joinCall = Effect.fn("test.voiceCalls.joinCall")(function* (
  origin: string,
  streamUrl: string,
) {
  const local = streamUrl.replace("wss://host.example", origin.replace("http", "ws"));
  const phone = new WebSocket(local, { headers: sign(streamUrl, yield* nowSeconds) } as never);
  const toPhone = yield* Queue.unbounded<Json>();
  phone.addEventListener("message", ({ data }) => {
    Queue.offerUnsafe(toPhone, JSON.parse(String(data)));
  });
  yield* Effect.promise(
    () => new Promise((resolve) => phone.addEventListener("open", resolve, { once: true })),
  );
  phone.send(JSON.stringify({ event: "start", start: { call_control_id: "call-1" } }));
  yield* Effect.addFinalizer(() => Effect.sync(() => phone.close()));
  return { phone, toPhone, local };
});

/** Answers the owner's incoming call and gets through the PIN. */
const verifiedCall = Effect.fn("test.voiceCalls.verifiedCall")(function* (
  h: Effect.Success<ReturnType<typeof harness>>,
) {
  yield* postWebhook(h.origin, incoming(OWNER));
  const answer = yield* Queue.take(h.telnyxRequests);
  const call = yield* joinCall(h.origin, String(answer.body.stream_url));
  assert.strictEqual((yield* Queue.take(h.toModel)).type, "session.start");
  yield* h.speakAsModel(toolCall("check_pin", { digits: "4719" }));
  const unlocked = yield* toolResult(h.toModel);
  return { ...call, unlocked };
});

describe("makeTelnyxClient", () => {
  it.effect("carries Telnyx's reason for refusing a request into the error", () =>
    Effect.gen(function* () {
      const refusing = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              {
                errors: [{ code: "10010", detail: "Can not make calls to non-verified numbers." }],
              },
              { status: 403 },
            ),
          ),
        ),
      );
      const error = yield* Effect.flip(
        makeTelnyxClient(refusing, "key").dial({
          connectionId: "connection-1",
          from: LINE,
          to: OWNER,
          streamUrl: "wss://host.example/media",
          webhookUrl: "https://host.example/webhook",
          clientState: "",
        }),
      );
      assert.strictEqual(
        error.message,
        "Telnyx dial failed (403). Can not make calls to non-verified numbers.",
      );
    }),
  );
});

describe("verifyTelnyxSignature", () => {
  it("accepts Telnyx's signature and refuses a changed body or an old timestamp", () => {
    const now = 1_800_000_000;
    const headers = sign("{}", now);
    const check = (signed: string, nowSeconds: number) =>
      verifyTelnyxSignature({
        publicKey: PUBLIC_KEY,
        signature: headers["telnyx-signature-ed25519"],
        timestamp: headers["telnyx-timestamp"],
        signed,
        nowSeconds,
      });
    expect(check("{}", now)).toBe(true);
    expect(check('{"a":1}', now)).toBe(false);
    expect(check("{}", now + 301)).toBe(false);
  });
});

describe("channelFor", () => {
  const calls = (overrides: Partial<VoiceCallSettings>) =>
    settings("", overrides).voiceCalls as VoiceCallSettings;
  const at = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

  it("maps urgency to a channel, capped by the ceiling", () => {
    const open = calls({});
    expect(VoiceCalls.channelFor("urgent", open, at("12:00"))).toBe("call");
    expect(VoiceCalls.channelFor("normal", open, at("12:00"))).toBe("text");
    expect(VoiceCalls.channelFor("low", open, at("12:00"))).toBe("app");
    expect(VoiceCalls.channelFor("urgent", calls({ notifyCeiling: "text" }), at("12:00"))).toBe(
      "text",
    );
    expect(VoiceCalls.channelFor("normal", calls({ notifyCeiling: "app" }), at("12:00"))).toBe(
      "app",
    );
  });

  it("turns a call in quiet hours, even across midnight, into a text", () => {
    const night = calls({ quietHoursStart: "22:00", quietHoursEnd: "07:00" });
    expect(VoiceCalls.channelFor("urgent", night, at("23:30"))).toBe("text");
    expect(VoiceCalls.channelFor("urgent", night, at("06:59"))).toBe("text");
    expect(VoiceCalls.channelFor("urgent", night, at("07:00"))).toBe("call");
    expect(VoiceCalls.channelFor("normal", night, at("23:30"))).toBe("text");
    const lunch = calls({ quietHoursStart: "12:00", quietHoursEnd: "13:00" });
    expect(VoiceCalls.channelFor("urgent", lunch, at("12:30"))).toBe("text");
    expect(VoiceCalls.channelFor("urgent", lunch, at("13:30"))).toBe("call");
  });
});

describe("VoiceCalls", () => {
  // On the test clock: the floor hands updates over only as the test moves time on.
  it.effect("bridges the owner's call to the voice model behind a PIN, with T3 tools", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { origin, telnyxRequests, sent, deep, toModel, speakAsModel, runEnded } = h;

      assert.strictEqual(
        yield* postWebhook(origin, incoming(OWNER), { "telnyx-timestamp": "1" }),
        401,
      );
      yield* postWebhook(origin, incoming("+15550111"));
      assert.include((yield* Queue.take(telnyxRequests)).url, "/calls/call-1/actions/hangup");

      yield* postWebhook(origin, incoming(OWNER));
      const answer = yield* Queue.take(telnyxRequests);
      assert.include(answer.url, "/calls/call-1/actions/answer");
      assert.deepInclude(answer.body, {
        stream_bidirectional_mode: "rtp",
        stream_bidirectional_codec: "PCMU",
      });
      const streamUrl = String(answer.body.stream_url);
      const { phone, toPhone, local } = yield* joinCall(origin, streamUrl);
      assert.strictEqual(
        (yield* realHttp(HttpClientRequest.get(local.replace("ws", "http")))).status,
        403,
      );

      // The voice model has no tools: a backend model calls them. Until the PIN is right that
      // model has only check_pin, and the server refuses the rest.
      const locked = yield* Queue.take(toModel);
      assert.strictEqual(locked.type, "session.start");
      const start = locked.session as {
        model: string;
        instructions: string;
        input: Array<{ role: string; content: Array<{ text: string }> }>;
        audio: Json;
      };
      assert.strictEqual(start.model, "gpt-live-1.1");
      assert.deepStrictEqual(start.audio, {
        format: { type: "audio/pcmu", rate: 8000 },
        output: { voice: "marin" },
      });
      assert.include(start.instructions, "Until the backend says the PIN is right");
      assert.strictEqual(start.input[0]!.role, "developer");
      assert.include(start.input[0]!.content[0]!.text, "ask for their PIN");
      assert.deepStrictEqual(toolNames(locked), ["check_pin"]);
      // Web search has to be listed from the start, so until the PIN the backend model is held
      // to the one tool.
      assert.deepInclude(backendOf(locked), {
        parallel_tool_calls: true,
        tool_choice: { type: "function", name: "check_pin" },
      });
      yield* speakAsModel(toolCall("check_pin", { digits: "" }));
      assert.include(String((yield* toolResult(toModel)).output.next), "No PIN was heard");
      yield* speakAsModel(toolCall("status", {}));
      assert.include(String((yield* toolResult(toModel)).output.error), "PIN");

      yield* speakAsModel(toolCall("check_pin", { digits: "4 7 1 9" }));
      const unlocked = yield* toolResult(toModel);
      assert.strictEqual(unlocked.output.ok, true);
      assert.isTrue(searchesWeb(unlocked.reconfigured!));
      assert.deepInclude(backendOf(unlocked.reconfigured!), { tool_choice: "auto" });
      // Only now is anyone told what is running, in a line a project.
      assert.strictEqual(
        unlocked.running,
        "What is running now, by project. App: Invoice export, working. GlutWorks: CSV export, done.",
      );
      // Getting through opens with where things stand, most pressing first.
      assert.include(
        String(unlocked.output.next),
        'Finished: "CSV export" in GlutWorks. Still working: "Invoice export" in App.',
      );
      assert.deepStrictEqual(toolNames(unlocked.reconfigured!), [
        "status",
        "search_threads",
        "pull_requests",
        "issues",
        "search_code",
        "read_file",
        "read_thread",
        "send_message",
        "answer_question",
        "stop_thread",
        "take_update",
        "text_me",
        "flag",
        "hang_up",
      ]);

      // Audio passes through untouched both ways. The model takes its own turns and stops itself
      // when the owner cuts in, so nothing is cleared at Telnyx.
      phone.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: "f39/" } }));
      assert.deepStrictEqual(yield* Queue.take(toModel), {
        type: "session.input_audio.append",
        audio: "f39/",
      });
      yield* speakAsModel({ type: "session.input_transcript.delta", delta: "Wait," });
      yield* speakAsModel({ type: "session.output_audio.delta", delta: "AAAA" });
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "media",
        media: { payload: "AAAA" },
      });

      // A model can repeat the PIN it heard once the call is unlocked.
      yield* speakAsModel({
        type: "response.event",
        event: {
          type: "response.completed",
          response: {
            output: [{ arguments: '{"digits":"4 7 1 9"}', text: "Four, seven, one nine." }],
          },
        },
      });

      // "Flag that" marks the moment in the call's record, which holds every word both ways after
      // the PIN, and none of the audio. Before it, only what kind of event came is kept.
      yield* speakAsModel(toolCall("flag", { wanted: "Just the PR number." }));
      assert.deepStrictEqual((yield* toolResult(toModel)).output, {
        flagged: true,
        next: 'Return only "Flagged."',
      });
      const record = JSON.stringify(h.recorded);
      assert.deepInclude(h.recorded, { from: "flag", wanted: "Just the PR number." });
      assert.deepInclude(h.recorded, {
        from: "model",
        event: { type: "session.input_transcript.delta", delta: "Wait," },
      });
      assert.include(record, '"event":"start"');
      assert.include(record, '"type":"session.start"');
      assert.include(record, '"withheld":"before the PIN"');
      assert.include(record, "[PIN]");
      for (const pin of ["4 7 1 9", "4719", "seven", 'digits\\":\\"\\"'])
        assert.notInclude(record.toLowerCase(), pin);
      assert.include(record, "flagged");
      assert.notInclude(record, "AAAA");
      assert.notInclude(record, "f39/");

      // Words that name no project go to the deep thread without waiting.
      yield* speakAsModel(toolCall("send_message", { context: "Add a CSV export." }));
      const queued = (yield* toolResult(toModel)).output;
      const request = yield* Queue.take(deep);
      const inFull = String(request.text);
      assert.deepStrictEqual(queued, { messageId: request.id, delivery: "queued" });
      // The owner's own words go with it, and none of what was said before the PIN.
      assert.include(inFull, '"Wait,"');
      assert.isTrue(inFull.endsWith("go by the owner's words: Add a CSV export."));
      assert.deepInclude(request, { mode: "auto", senderThreadId: undefined });
      assert.strictEqual(yield* Queue.size(sent), 0);
      yield* runEnded(DEEP_THREAD, request.runId, "completed");
      yield* Queue.take(h.replied);
      // The owner's "Wait," has not been answered, so the reply waits for the voice to answer it.
      yield* TestClock.adjust("3 seconds");
      yield* nothingHandedOver(h);
      const { voice } = wordsOn(h, toPhone);
      yield* voice("Sure, go on.");
      yield* TestClock.adjust(1_500 + FLOOR_TICK_MS);
      // Then the voice is given the reply to say in one line, and the backend model the whole.
      const reply = yield* passedOn(toModel);
      assert.strictEqual(reply.said, `The reply from the deep thread: ${REPLY}`);
      assert.include(reply.backend, `${REPLY} It answers: `);
      // Once the voice has said it, it no longer waits to be read or texted.
      yield* voice("The CSV export has started.");
      yield* speakAsModel(toolCall("take_update", {}));
      assert.deepStrictEqual((yield* toolResult(toModel)).output, { error: "Nothing is waiting." });

      // Hanging up waits for the goodbye to be said, then for Telnyx to finish playing it.
      yield* speakAsModel(toolCall("hang_up", {}));
      assert.strictEqual((yield* toolResult(toModel)).output.ok, true);
      assert.strictEqual(yield* Queue.size(toPhone), 0);
      yield* speakAsModel({ type: "session.output_transcript.delta", delta: "Goodbye." });
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "mark",
        mark: { name: "hang-up" },
      });
      phone.send(JSON.stringify({ event: "mark", mark: { name: "hang-up" } }));
      assert.include((yield* Queue.take(telnyxRequests)).url, "/calls/call-1/actions/hangup");
    }).pipe(Effect.scoped),
  );

  it.live("joins a running turn unless asked to wait, and says why a send or a run failed", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);

      // With no mode the words join the running turn, as a send from the app does.
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: "Add a header." }));
      assert.strictEqual((yield* toolResult(h.toModel)).output.delivery, "steered");
      assert.deepInclude(yield* Queue.take(h.sent), { threadId: WORKER, mode: "auto" });

      yield* h.speakAsModel(
        toolCall("send_message", { to: "invoice", context: "Then a footer.", wait: true }),
      );
      assert.strictEqual((yield* toolResult(h.toModel)).output.delivery, "queued");
      assert.strictEqual((yield* Queue.take(h.sent)).mode, "queue");

      yield* h.speakAsModel(
        toolCall("send_message", { to: "invoice", context: "Use semicolons.", wait: false }),
      );
      assert.strictEqual((yield* toolResult(h.toModel)).output.delivery, "steered");
      const steered = yield* Queue.take(h.sent);
      assert.deepInclude(steered, { threadId: WORKER, mode: "auto" });
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: " " }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "nothing to send");

      h.world.steerable = false;
      // Nothing to steer is no error for a plain send: it waits its turn.
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: "And ODS." }));
      assert.strictEqual((yield* toolResult(h.toModel)).output.delivery, "queued");
      yield* Queue.take(h.sent);
      yield* h.speakAsModel(toolCall("send_message", { to: "billing", context: "Hello" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "No active thread");
      yield* h.speakAsModel(toolCall("send_message", { to: "export", context: "Hello" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "Ask which project");

      // The steered run fails: the owner hears which thread it was and the run's own reason.
      yield* h.runEnded(WORKER, steered.runId, "failed");
      const failed = yield* passedOn(h.toModel);
      assert.include(failed.said, "What you asked Invoice export failed");
      assert.include(failed.said, FAILURE);
    }).pipe(Effect.scoped),
  );

  it.live("reads a thread, answers its question, stops it, and texts a link", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);

      yield* h.speakAsModel(toolCall("read_thread", { thread: "invoice" }));
      const working = (yield* toolResult(h.toModel)).output;
      assert.deepInclude(working, { title: "Invoice export", state: "working", doing: "vp test" });
      assert.strictEqual(working.minutesSinceChange, 5);
      assert.strictEqual(working.lastMessage, REPLY);

      // A message queued behind the turn has said and done nothing: the running one is read. A
      // long message keeps its end, where threads put what they need.
      h.world.queuedBehind = true;
      h.world.reply = `${"Tests pass. ".repeat(200)}Can I install it?`;
      yield* h.speakAsModel(toolCall("read_thread", { thread: "invoice" }));
      const behind = (yield* toolResult(h.toModel)).output;
      assert.deepInclude(behind, { state: "working", doing: "vp test" });
      assert.isTrue(String(behind.lastMessage).endsWith("Can I install it?"));
      h.world.queuedBehind = false;

      // Its turn has ended and says so, with only background work left.
      h.world.workerRunStatus = "completed";
      h.world.background = [{ kind: "subagent", description: "Review the export" }];
      yield* h.speakAsModel(toolCall("read_thread", { thread: "invoice" }));
      const over = (yield* toolResult(h.toModel)).output;
      assert.include(String(over.state), "its turn is over");
      assert.deepStrictEqual(over.background, ["Review the export"]);
      h.world.workerRunStatus = "running";

      h.world.pending = [{ id: QUESTION, kind: "user_input" }];
      yield* h.speakAsModel(toolCall("read_thread", { thread: "invoice" }));
      const waiting = (yield* toolResult(h.toModel)).output;
      assert.strictEqual(waiting.state, "waiting for the owner");
      assert.include(String(waiting.waitingOn), "Which format should the export use?");

      yield* h.speakAsModel(toolCall("answer_question", { thread: "invoice", answers: ["csv"] }));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, { answered: true });
      assert.deepInclude(yield* Queue.take(h.commands), {
        type: "runtime-request.respond",
        threadId: WORKER,
        requestId: QUESTION,
        answers: { format: "csv" },
      });

      // Only questions are answered by voice; an approval is never one.
      h.world.pending = [{ id: RuntimeRequestId.make("approval-1"), kind: "command" }];
      yield* h.speakAsModel(toolCall("answer_question", { thread: "invoice", answers: ["yes"] }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "no question");

      yield* h.speakAsModel(toolCall("stop_thread", { thread: "invoice" }));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, { stopping: true });
      assert.deepStrictEqual(yield* Queue.take(h.commands), { type: "interrupt" });

      yield* h.speakAsModel(toolCall("text_me", { text: "https://github.com/acme/app/pull/41" }));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, { sent: true });
      const text = yield* Queue.take(h.telnyxRequests);
      assert.isTrue(text.url.endsWith("/v2/messages"));
      assert.deepStrictEqual(text.body, {
        from: LINE,
        to: OWNER,
        text: "https://github.com/acme/app/pull/41",
      });
    }).pipe(Effect.scoped),
  );

  it.live("takes texts from the owner only, and texts the deep thread's reply back", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const unsigned = JSON.stringify(textFrom(OWNER, "Ship it"));
      assert.strictEqual(
        yield* postWebhook(h.origin, textFrom(OWNER, "Ship it"), sign(unsigned, 1)),
        401,
      );
      assert.strictEqual(yield* postWebhook(h.origin, textFrom("+15550111", "Ship it")), 200);
      assert.strictEqual(yield* Queue.size(h.deep), 0);

      assert.strictEqual(yield* postWebhook(h.origin, textFrom(OWNER, "Add a CSV export.")), 200);
      const request = yield* Queue.take(h.deep);
      assert.strictEqual(request.text, "Add a CSV export.");
      assert.match(request.id ?? "", /^voice-text:message-/);
      yield* h.runEnded(DEEP_THREAD, request.runId, "completed");
      const reply = yield* Queue.take(h.telnyxRequests);
      assert.isTrue(reply.url.endsWith("/v2/messages"));
      assert.deepStrictEqual(reply.body, { from: LINE, to: OWNER, text: REPLY });
    }).pipe(Effect.scoped),
  );

  it.live("pairs the owner's texted replies with the notices they answer", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const first = yield* h.calls.notifyOwner({
        message: "Invoice export asks: CSV or PDF?",
        urgency: "normal",
      });
      const second = yield* h.calls.notifyOwner({
        message: "Auth refresh wants to change the session length.",
        urgency: "normal",
      });
      assert.strictEqual(first.channel, "text");
      assert.notStrictEqual(first.ref, second.ref);
      assert.strictEqual(
        (yield* Queue.take(h.telnyxRequests)).body.text,
        `[${first.ref}] Invoice export asks: CSV or PDF?`,
      );
      yield* Queue.take(h.telnyxRequests);

      // A bare reply answers the latest notice; one that names a ref answers that notice. Neither
      // notice names a sender thread, so both replies go to the deep thread.
      yield* postWebhook(h.origin, textFrom(OWNER, "Keep it at an hour."));
      assert.strictEqual(
        (yield* Queue.take(h.deep)).text,
        `Owner replied to ${second.ref} "Auth refresh wants to change the session length.": Keep it at an hour.`,
      );
      yield* postWebhook(h.origin, textFrom(OWNER, `${first.ref.toLowerCase()}: CSV`));
      assert.strictEqual(
        (yield* Queue.take(h.deep)).text,
        `Owner replied to ${first.ref} "Invoice export asks: CSV or PDF?": CSV`,
      );
      // Both answered, so the next text is new words for the deep thread.
      yield* postWebhook(h.origin, textFrom(OWNER, "What is running?"));
      const asked = yield* Queue.take(h.deep);
      assert.strictEqual(asked.text, "What is running?");
      yield* h.runEnded(DEEP_THREAD, asked.runId, "completed");
      assert.deepStrictEqual((yield* Queue.take(h.telnyxRequests)).body, {
        from: LINE,
        to: OWNER,
        text: REPLY,
      });
    }).pipe(Effect.scoped),
  );

  it.live("tells the sender when the carrier refuses a text, and forgets that notice", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const unregistered = [{ code: "40010", title: "Not 10DLC registered" }];
      const notice = yield* h.calls.notifyOwner({
        message: "CSV export is ready for review.",
        urgency: "normal",
        senderThreadId: GLUT_COORDINATOR,
      });
      assert.strictEqual(notice.channel, "text");
      const texted = String((yield* Queue.take(h.telnyxRequests)).body.text);

      // A text that arrived, or whose receipt never came, is no news.
      yield* postWebhook(h.origin, textFinalized(texted, "delivered"));
      yield* postWebhook(h.origin, textFinalized(texted, "delivery_unconfirmed"));
      assert.strictEqual(yield* Queue.size(h.sent), 0);

      assert.strictEqual(
        yield* postWebhook(h.origin, textFinalized(texted, "delivery_failed", unregistered)),
        200,
      );
      assert.deepInclude(yield* Queue.take(h.sent), {
        threadId: GLUT_COORDINATOR,
        mode: "queue",
        text: `The text to the owner for notice ${notice.ref} "CSV export is ready for review." was not delivered, so they have not seen it. Telnyx says: Not 10DLC registered, code 40010. Another text is likely to fail the same way.`,
      });
      // The owner never saw that notice, so their next words are not a reply to it.
      yield* postWebhook(h.origin, textFrom(OWNER, "What is running?"));
      assert.strictEqual((yield* Queue.take(h.deep)).text, "What is running?");

      // A refused text that was no notice goes to the deep thread.
      yield* postWebhook(h.origin, textFinalized("Pull request 12 is open.", "sending_failed"));
      assert.strictEqual(
        (yield* Queue.take(h.deep)).text,
        'The text to the owner "Pull request 12 is open." was not delivered, so they have not seen it. Another text is likely to fail the same way.',
      );
    }).pipe(Effect.scoped),
  );

  it.live("calls for urgent notices, and texts them when nobody or voicemail answers", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      assert.deepInclude(yield* h.calls.notifyOwner({ message: "FYI", urgency: "low" }), {
        channel: "app",
      });
      assert.strictEqual(yield* Queue.size(h.telnyxRequests), 0);

      const missed = yield* h.calls.notifyOwner({ message: "Main is broken.", urgency: "urgent" });
      assert.strictEqual(missed.channel, "call");
      const dial = yield* Queue.take(h.telnyxRequests);
      assert.isTrue(dial.url.endsWith("/v2/calls"));
      assert.deepInclude(dial.body, { to: OWNER, answering_machine_detection: "detect" });
      yield* postWebhook(h.origin, callEvent("call.hangup", dial.body.client_state));
      assert.deepInclude((yield* Queue.take(h.telnyxRequests)).body, {
        to: OWNER,
        text: `[${missed.ref}] Main is broken.`,
      });

      const voicemail = yield* h.calls.notifyOwner({
        message: "Deploy failed.",
        urgency: "urgent",
      });
      const second = yield* Queue.take(h.telnyxRequests);
      yield* postWebhook(h.origin, callEvent("call.answered", second.body.client_state));
      yield* postWebhook(
        h.origin,
        callEvent("call.machine.detection.ended", second.body.client_state, { result: "machine" }),
      );
      // Telnyx can take the owner for a machine, so the call is left up and the text goes as well.
      assert.strictEqual(
        (yield* Queue.take(h.telnyxRequests)).body.text,
        `[${voicemail.ref}] Deploy failed.`,
      );
      // The hangup that follows sends nothing more.
      yield* postWebhook(h.origin, callEvent("call.hangup", second.body.client_state));
      assert.strictEqual(yield* Queue.size(h.telnyxRequests), 0);
    }).pipe(Effect.scoped),
  );

  it.live("keeps urgent notices to a text under a text ceiling", () =>
    Effect.gen(function* () {
      const h = yield* harness({ calls: { notifyCeiling: "text" } });
      const notice = yield* h.calls.notifyOwner({ message: "Main is broken.", urgency: "urgent" });
      assert.strictEqual(notice.channel, "text");
      assert.isTrue((yield* Queue.take(h.telnyxRequests)).url.endsWith("/v2/messages"));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "says urgent notices on the owner's call, keeps normal ones until asked, and leaves low ones to the app",
    () =>
      Effect.gen(function* () {
        const h = yield* harness();
        yield* verifiedCall(h);
        const low = yield* h.calls.notifyOwner({ message: "Docs rebuilt.", urgency: "low" });
        assert.strictEqual(low.channel, "app");
        const notice = yield* h.calls.notifyOwner({
          message: "Invoice export asks: CSV or PDF?",
          urgency: "normal",
        });
        assert.strictEqual(notice.channel, "on-call");
        // A normal notice is not said: both models are told, silently, that it waits.
        yield* TestClock.adjust(FLOOR_TICK_MS);
        const waiting = yield* listed(h.toModel);
        assert.include(waiting, `Waiting for the owner, by id: [U1] Notice ${notice.ref}:`);
        assert.notInclude(waiting, "Docs rebuilt.");
        yield* nothingHandedOver(h);

        // Asked for, it is read out with how to send the answer back.
        yield* h.speakAsModel(toolCall("take_update", {}));
        assert.deepInclude((yield* toolResult(h.toModel)).output, {
          update: `[${notice.ref}] Invoice export asks: CSV or PDF?`,
          stillWaiting: "nothing",
        });
        yield* TestClock.adjust(FLOOR_TICK_MS);
        assert.strictEqual(yield* listed(h.toModel), "Nothing is waiting for the owner now.");
        // A notice with no sender thread is answered to the deep thread.
        yield* h.speakAsModel(toolCall("send_message", { context: "CSV", replyTo: notice.ref }));
        yield* toolResult(h.toModel);
        assert.strictEqual(
          (yield* Queue.take(h.deep)).text,
          `Owner replied to ${notice.ref} "Invoice export asks: CSV or PDF?": CSV`,
        );

        // An urgent one is said, without its code; the backend model knows how to answer it.
        const urgent = yield* h.calls.notifyOwner({
          message: "Main is broken.",
          urgency: "urgent",
        });
        assert.strictEqual(urgent.channel, "on-call");
        yield* TestClock.adjust(FLOOR_TICK_MS);
        const told = yield* passedOn(h.toModel);
        assert.strictEqual(told.said, "Main is broken.");
        assert.include(told.backend, `replyTo ${urgent.ref}`);
      }).pipe(Effect.scoped),
  );

  it.live("caps calls and texts to the owner per hour, but not what they hear on a call", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { phone } = yield* verifiedCall(h);
      for (let index = 0; index < 12; index++) {
        const notice = yield* h.calls.notifyOwner({ message: `Item ${index}`, urgency: "urgent" });
        assert.strictEqual(notice.channel, "on-call");
        assert.notProperty(notice, "downgraded");
      }
      const parked = yield* h.calls.notifyOwner({ message: "Docs rebuilt.", urgency: "normal" });
      assert.strictEqual(parked.channel, "on-call");
      yield* h.speakAsModel(toolCall("send_message", { context: "Is main green?" }));
      yield* toolResult(h.toModel);
      yield* h.runEnded(DEEP_THREAD, (yield* Queue.take(h.deep)).runId, "completed");
      yield* Queue.take(h.replied);
      const closed = new Promise((resolve) =>
        phone.addEventListener("close", resolve, { once: true }),
      );
      phone.send(JSON.stringify({ event: "stop" }));
      yield* Effect.promise(() => closed);
      // What the owner was waiting for or had to know, and never heard on the call, reaches them
      // as one text, outside the hourly cap. What could wait stays in the app.
      const unheard = String((yield* Queue.take(h.telnyxRequests)).body.text);
      assert.include(unheard, "Not heard on the call:");
      assert.include(unheard, "Item 0");
      assert.include(unheard, "Item 11");
      assert.include(unheard, REPLY);
      assert.notInclude(unheard, "Docs rebuilt.");

      for (let index = 0; index < 3; index++) {
        const notice = yield* h.calls.notifyOwner({
          message: "Main is broken.",
          urgency: "urgent",
        });
        assert.strictEqual(notice.channel, "call");
        assert.isTrue((yield* Queue.take(h.telnyxRequests)).url.endsWith("/v2/calls"));
      }
      const fourth = yield* h.calls.notifyOwner({ message: "Main is broken.", urgency: "urgent" });
      assert.strictEqual(fourth.channel, "text");
      assert.include(fourth.downgraded, "already called 3 times");
      assert.isTrue((yield* Queue.take(h.telnyxRequests)).url.endsWith("/v2/messages"));

      for (let index = 0; index < 9; index++) {
        const notice = yield* h.calls.notifyOwner({ message: "FYI", urgency: "normal" });
        assert.strictEqual(notice.channel, "text");
        yield* Queue.take(h.telnyxRequests);
      }
      const eleventh = yield* h.calls.notifyOwner({ message: "FYI", urgency: "normal" });
      assert.strictEqual(eleventh.channel, "app");
      assert.include(eleventh.downgraded, "already texted 10 times");
      assert.strictEqual(yield* Queue.size(h.telnyxRequests), 0);
    }).pipe(Effect.scoped),
  );

  it.live("tells the owner when the coordinator's own run fails", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* h.runEnded(COORDINATOR, RunId.make("coordinator-run"), "failed");
      const text = yield* Queue.take(h.telnyxRequests);
      assert.isTrue(text.url.endsWith("/v2/messages"));
      assert.include(String(text.body.text), `Coordinator of App failed: ${FAILURE}`);
    }).pipe(Effect.scoped),
  );

  it.live("reports what setup still needs and places a test call to the owner", () =>
    Effect.gen(function* () {
      const unready = yield* harness({ openaiKey: "" });
      assert.deepStrictEqual(yield* unready.calls.status, {
        webhookUrl: `https://host.example${VoiceCalls.VOICE_CALL_WEBHOOK_PATH}`,
        missing: ["openai-api-key"],
      });
      assert.include((yield* Effect.flip(unready.calls.callMe)).message, "openai-api-key");

      const { telnyxRequests, calls } = yield* harness();
      yield* calls.callMe;
      const dial = yield* Queue.take(telnyxRequests);
      assert.isTrue(dial.url.endsWith("/v2/calls"));
      assert.deepInclude(dial.body, { from: LINE, to: OWNER });
      assert.notProperty(dial.body, "answering_machine_detection");
    }).pipe(Effect.scoped),
  );

  it.live("works across projects: a named project's coordinator, and asks back", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);

      // "Tell GlutWorks to …" goes to that project's coordinator, and its answer comes back.
      yield* h.speakAsModel(
        toolCall("send_message", { project: "GlutWorks", context: "Ship the CSV export." }),
      );
      assert.strictEqual((yield* toolResult(h.toModel)).output.delivery, "steered");
      const told = yield* Queue.take(h.sent);
      assert.deepInclude(told, {
        threadId: GLUT_COORDINATOR,
        text: "Ship the CSV export.",
        mode: "auto",
      });
      yield* h.runEnded(GLUT_COORDINATOR, told.runId, "completed");
      assert.include((yield* passedOn(h.toModel)).said, "The reply from GlutWorks coordinator");

      // Its long reply is summed up by the small model, which gets the whole of it.
      const longReply = `Started **CSV export** in a new worktree from \`main\`.\n\n${"- Watch out for the open pagination change.\n".repeat(8)}Tests run next.`;
      h.world.reply = longReply;
      h.world.summary = {
        output: [
          { type: "reasoning" },
          {
            content: [
              { type: "output_text", text: "The CSV export is underway. Nothing needs you." },
            ],
          },
        ],
      };
      yield* h.speakAsModel(
        toolCall("send_message", { project: "GlutWorks", context: "And now?" }),
      );
      yield* toolResult(h.toModel);
      yield* h.runEnded(GLUT_COORDINATOR, (yield* Queue.take(h.sent)).runId, "completed");
      assert.strictEqual((yield* Queue.take(h.summarized)).input, longReply);
      const summed = yield* passedOn(h.toModel);
      assert.strictEqual(
        summed.said,
        "The reply from GlutWorks coordinator: The CSV export is underway. Nothing needs you.",
      );
      assert.include(summed.backend, longReply);

      // Without a summary short enough to say, the reply is cut to a line like any update.
      h.world.summary = { output: [{ content: [{ text: "Too long. ".repeat(40) }] }] };
      yield* h.speakAsModel(toolCall("send_message", { project: "GlutWorks", context: "Again?" }));
      yield* toolResult(h.toModel);
      yield* h.runEnded(GLUT_COORDINATOR, (yield* Queue.take(h.sent)).runId, "completed");
      assert.match(
        (yield* passedOn(h.toModel)).said,
        /^The reply from GlutWorks coordinator: Started CSV export in a new worktree from main\./,
      );

      yield* h.speakAsModel(toolCall("send_message", { project: "glut", context: "Hello" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "Ask which one");

      yield* h.speakAsModel(toolCall("read_thread", { thread: "export" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "Ask which project");
      yield* h.speakAsModel(toolCall("read_thread", { thread: "export", project: "GlutWorks" }));
      assert.strictEqual((yield* toolResult(h.toModel)).output.title, "CSV export");
    }).pipe(Effect.scoped),
  );

  it.live("sends the owner's reply to whichever thread sent the notice", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const fromGlut = yield* h.calls.notifyOwner({
        message: "GlutWorks: ship the CSV export today?",
        urgency: "normal",
        senderThreadId: GLUT_COORDINATOR,
      });
      const fromDeep = yield* h.calls.notifyOwner({
        message: "Both projects want the auth library.",
        urgency: "normal",
        senderThreadId: DEEP_THREAD,
      });
      yield* Queue.take(h.telnyxRequests);
      yield* Queue.take(h.telnyxRequests);

      yield* postWebhook(h.origin, textFrom(OWNER, `${fromGlut.ref} yes`));
      assert.deepInclude(yield* Queue.take(h.sent), {
        threadId: GLUT_COORDINATOR,
        text: `Owner replied to ${fromGlut.ref} "GlutWorks: ship the CSV export today?": yes`,
      });
      yield* postWebhook(h.origin, textFrom(OWNER, `${fromDeep.ref}: share it`));
      assert.strictEqual((yield* Queue.take(h.sent)).threadId, DEEP_THREAD);
      // Words that answer no notice are new, and go to the deep thread to work out.
      yield* postWebhook(h.origin, textFrom(OWNER, "What is running in GlutWorks?"));
      assert.strictEqual((yield* Queue.take(h.deep)).text, "What is running in GlutWorks?");
      assert.strictEqual(yield* Queue.size(h.sent), 0);
    }).pipe(Effect.scoped),
  );

  it.live("looks things up itself, and says when what is running changes", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);

      yield* h.speakAsModel(toolCall("status", {}));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, {
        projects: [
          { project: "App", threads: [{ title: "Invoice export", state: "working" }] },
          { project: "GlutWorks", threads: [{ title: "CSV export", state: "done" }] },
        ],
      });
      yield* h.speakAsModel(toolCall("search_code", { project: "App", query: "toCsv" }));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, {
        project: "App",
        matches: ["src/export.ts:12: toCsv"],
        truncated: false,
      });
      yield* h.speakAsModel(toolCall("pull_requests", { project: "Billing" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "No project is called");

      // A run ends and a thread's state changes: both models hear only the change.
      h.world.invoiceState = "done";
      yield* h.runEnded(WORKER, RunId.make("worker-run"), "completed");
      const told = yield* Queue.take(h.toModel);
      assert.strictEqual(told.type, "session.thinking.append");
      assert.strictEqual(
        told.content,
        "A change in what is running. Invoice export in App is now done.",
      );
      assert.include(JSON.stringify((yield* Queue.take(h.toModel)).item), "is now done");
      // A run that changes nothing says nothing.
      yield* h.runEnded(WORKER, RunId.make("worker-run-2"), "completed");
      yield* h.speakAsModel(toolCall("status", {}));
      yield* toolResult(h.toModel);
    }).pipe(Effect.scoped),
  );

  it.live("runs the lookups of one response together, and carries on once for all of them", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);
      const released = yield* Deferred.make<void>();
      h.world.searchGate = Deferred.await(released);

      yield* h.speakRaw(backendResponse("created"));
      yield* h.speakRaw(toolCall("search_code", { project: "App", query: "export" }));
      yield* h.speakRaw(toolCall("status", {}));
      // The quick one answers while the slow one runs, and nothing carries on yet.
      const first = yield* Queue.take(h.toModel);
      assert.deepInclude(first.item, { type: "function_call_output", call_id: "call-status" });
      yield* h.speakRaw(backendResponse("completed"));
      yield* Deferred.succeed(released, undefined);
      const second = yield* Queue.take(h.toModel);
      assert.deepInclude(second.item, {
        type: "function_call_output",
        call_id: "call-search_code",
      });
      assert.strictEqual((yield* Queue.take(h.toModel)).type, "response.create");

      // Outputs that are all in before the response ends wait for its end, then carry on once.
      h.world.searchGate = Effect.void;
      yield* h.speakRaw(backendResponse("created"));
      yield* h.speakRaw(toolCall("status", {}));
      assert.deepInclude((yield* Queue.take(h.toModel)).item, { call_id: "call-status" });
      yield* h.speakRaw(toolCall("search_code", { project: "App", query: "export" }));
      assert.deepInclude((yield* Queue.take(h.toModel)).item, { call_id: "call-search_code" });
      yield* h.speakRaw(backendResponse("completed"));
      assert.strictEqual((yield* Queue.take(h.toModel)).type, "response.create");
      // A response that only speaks is not answered.
      yield* h.speakRaw(backendResponse("created"));
      yield* h.speakRaw(backendResponse("completed"));
      yield* h.speakAsModel(toolCall("status", {}));
      yield* toolResult(h.toModel);
    }).pipe(Effect.scoped),
  );

  it.live("sums up a long reply from any thread, not only a coordinator's", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* verifiedCall(h);
      h.world.reply = `Nothing is running right now. ${"The details go on. ".repeat(20)}I need your yes to install it.`;
      h.world.summary = { output: [{ content: [{ text: "It needs your yes to install." }] }] };
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: "Is it ready?" }));
      yield* toolResult(h.toModel);
      yield* h.runEnded(WORKER, (yield* Queue.take(h.sent)).runId, "completed");
      assert.strictEqual(
        (yield* passedOn(h.toModel)).said,
        "The reply from Invoice export: It needs your yes to install.",
      );
    }).pipe(Effect.scoped),
  );

  it.live("sends the owner's own words, and never the PIN", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* postWebhook(h.origin, incoming(OWNER));
      const answer = yield* Queue.take(h.telnyxRequests);
      yield* joinCall(h.origin, String(answer.body.stream_url));
      yield* Queue.take(h.toModel);
      const owner = (delta: string) =>
        h.speakAsModel({ type: "session.input_transcript.delta", delta });
      const handedOver = h.speakAsModel({ type: "session.delegation.created" });
      yield* owner("It's four seven one nine.");
      yield* handedOver;
      yield* h.speakAsModel(toolCall("check_pin", { digits: "4719" }));
      yield* toolResult(h.toModel);

      yield* owner("Can you ask it if it's");
      yield* owner(" ready to merge?");
      yield* handedOver;
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: "" }));
      yield* toolResult(h.toModel);
      const quoted = (words: string) =>
        `The owner, on a phone call (transcribed, so a word may be misheard): "${words}"`;
      assert.strictEqual(
        (yield* Queue.take(h.sent)).text,
        quoted("Can you ask it if it's ready to merge?"),
      );

      yield* owner("Only that, no tests.");
      yield* handedOver;
      yield* h.speakAsModel(toolCall("send_message", { to: "invoice", context: "" }));
      yield* toolResult(h.toModel);
      assert.strictEqual((yield* Queue.take(h.sent)).text, quoted("Only that, no tests."));
    }).pipe(Effect.scoped),
  );

  it.effect("waits for the owner to finish and be answered before it passes on a reply", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { toPhone } = yield* verifiedCall(h);
      const { owner, voice } = wordsOn(h, toPhone);

      yield* owner("Add a CSV export to the app,");
      yield* h.speakAsModel(toolCall("send_message", { context: "Add a CSV export." }));
      yield* toolResult(h.toModel);
      yield* h.runEnded(DEEP_THREAD, (yield* Queue.take(h.deep)).runId, "completed");
      yield* Queue.take(h.replied);
      // The owner is still talking: nothing is handed over.
      yield* TestClock.adjust("2 seconds");
      yield* nothingHandedOver(h);
      yield* owner("and make it quick.");
      yield* TestClock.adjust("2 seconds");
      yield* nothingHandedOver(h);
      // They have stopped, but the voice has not answered them yet.
      yield* TestClock.adjust("1 second");
      yield* nothingHandedOver(h);
      // The backend model takes the request, and the voice's "one moment" is not the answer, so
      // the reply waits even past the time a silent voice would give up the floor.
      yield* h.speakAsModel({ type: "session.delegation.created" });
      yield* voice("One moment.");
      yield* TestClock.adjust("5 seconds");
      yield* nothingHandedOver(h);
      // The backend model answers without a tool call, and the voice says the answer.
      yield* h.speakRaw(backendResponse("created"));
      yield* h.speakRaw(backendResponse("completed"));
      yield* voice("It's started.");
      yield* TestClock.adjust("1200 millis");
      yield* nothingHandedOver(h);
      // Once the voice has been quiet a moment, the reply is said in one line.
      yield* TestClock.adjust(300 + FLOOR_TICK_MS);
      const reply = yield* passedOn(h.toModel);
      assert.strictEqual(reply.said, `The reply from the deep thread: ${REPLY}`);

      // The owner speaks before the voice gets to it, so it is handed over again later.
      yield* owner("Wait, one more thing.");
      yield* voice("Sure?");
      yield* TestClock.adjust(2_500 + FLOOR_TICK_MS);
      assert.strictEqual((yield* passedOn(h.toModel)).said, reply.said);
      // Said this time: it no longer waits.
      yield* voice(reply.said);
      yield* h.speakAsModel(toolCall("take_update", {}));
      assert.deepStrictEqual((yield* toolResult(h.toModel)).output, {
        error: "Nothing is waiting.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps an update to one line on the call, and reads the rest out when asked", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { toPhone } = yield* verifiedCall(h);
      const { voice } = wordsOn(h, toPhone);

      const long = (subject: string) => `${subject} ${"The details go on. ".repeat(40)}`;
      const broken = yield* h.calls.notifyOwner({
        message: long("Main is broken."),
        urgency: "urgent",
      });
      yield* TestClock.adjust(FLOOR_TICK_MS);
      const first = yield* passedOn(h.toModel);
      assert.isTrue(first.said.startsWith("Main is broken. The details go on."));
      assert.isTrue(first.said.endsWith("."));
      assert.include(first.backend, long("Main is broken.").trim());
      assert.include(first.backend, `replyTo ${broken.ref}`);
      yield* voice(first.said);

      yield* h.calls.notifyOwner({ message: long("Deploy finished."), urgency: "normal" });
      yield* h.calls.notifyOwner({ message: long("Tests passed."), urgency: "normal" });
      yield* TestClock.adjust(1_500 + FLOOR_TICK_MS);
      const waiting = yield* listed(h.toModel);
      assert.include(waiting, "[U2] Notice");
      assert.include(waiting, "[U3] Notice");
      assert.notInclude(waiting, "[U1]");
      yield* nothingHandedOver(h);

      // The backend model is told to carry on only once every tool it called has answered.
      const answered = yield* Deferred.make<void>();
      h.world.searchGate = Deferred.await(answered);
      yield* h.speakAsModel(toolCall("search_code", { project: "App", query: "toCsv" }));
      yield* h.speakAsModel(toolCall("text_me", { text: "https://github.com/acme/app/pull/41" }));
      const texted = yield* Queue.take(h.toModel);
      assert.strictEqual((texted.item as { call_id: string }).call_id, "call-text_me");
      assert.strictEqual(yield* Queue.size(h.toModel), 0);
      yield* Deferred.succeed(answered, undefined);
      assert.include(JSON.stringify((yield* toolResult(h.toModel)).output), "src/export.ts:12");

      // The owner picks what to hear, in full; the rest stays queued.
      yield* h.speakAsModel(toolCall("take_update", { id: "u2" }));
      const taken = (yield* toolResult(h.toModel)).output;
      assert.include(String(taken.update), long("Deploy finished.").trim());
      assert.strictEqual(String(taken.stillWaiting).startsWith("[U3] Notice"), true);
      yield* h.speakAsModel(toolCall("take_update", { id: "U9" }));
      assert.include(String((yield* toolResult(h.toModel)).output.error), "no U9");
    }).pipe(Effect.scoped),
  );

  it.effect("holds a goodbye for an answer the owner has not heard, then hangs up", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      const { toPhone, phone } = yield* verifiedCall(h);
      yield* h.speakAsModel(toolCall("send_message", { context: "Is main green?" }));
      yield* toolResult(h.toModel);
      yield* h.runEnded(DEEP_THREAD, (yield* Queue.take(h.deep)).runId, "completed");
      yield* Queue.take(h.replied);
      yield* nothingHandedOver(h);

      yield* h.speakAsModel(toolCall("hang_up", {}));
      const held = (yield* toolResult(h.toModel)).output;
      assert.strictEqual(held.ok, false);
      assert.strictEqual(held.tell, `The reply from the deep thread: ${REPLY}`);
      assert.include(String(held.next), "not ending yet");
      // The call stays up: no goodbye is waited for, and the answer is not handed over again.
      yield* TestClock.adjust("5 seconds");
      yield* h.speakAsModel({ type: "session.output_audio.delta", delta: "AAAA" });
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "media",
        media: { payload: "AAAA" },
      });
      yield* nothingHandedOver(h);

      yield* h.speakAsModel(toolCall("hang_up", {}));
      assert.strictEqual((yield* toolResult(h.toModel)).output.ok, true);
      yield* h.speakAsModel({ type: "session.output_transcript.delta", delta: "Goodbye." });
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "mark",
        mark: { name: "hang-up" },
      });
      phone.send(JSON.stringify({ event: "mark", mark: { name: "hang-up" } }));
      assert.include((yield* Queue.take(h.telnyxRequests)).url, "/calls/call-1/actions/hangup");
      // The answer was told with the goodbye, so it is not texted after the call.
      const closed = new Promise((resolve) =>
        phone.addEventListener("close", resolve, { once: true }),
      );
      phone.send(JSON.stringify({ event: "stop" }));
      yield* Effect.promise(() => closed);
      assert.strictEqual(yield* Queue.size(h.telnyxRequests), 0);
    }).pipe(Effect.scoped),
  );

  it.live("takes a keyed-in PIN, and places calls that need none", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* postWebhook(h.origin, incoming(OWNER));
      const answer = yield* Queue.take(h.telnyxRequests);
      const { phone } = yield* joinCall(h.origin, String(answer.body.stream_url));
      yield* Queue.take(h.toModel);
      for (const digit of "4719#") phone.send(JSON.stringify({ event: "dtmf", dtmf: { digit } }));
      assert.include(toolNames(yield* Queue.take(h.toModel)), "read_thread");
      // The record shows keys were pressed, not which.
      assert.deepInclude(h.recorded, { from: "phone", event: { event: "dtmf" } });
      assert.notInclude(JSON.stringify(h.recorded), '"dtmf":{');
      assert.strictEqual((yield* Queue.take(h.toModel)).type, "session.thinking.append");
      assert.include(yield* spokenNote(h.toModel), "they are through");

      // A call the server places goes to the owner's own number: no PIN, and the line's tools.
      const out = yield* harness();
      const notice = yield* out.calls.notifyOwner({ message: "Deploy failed.", urgency: "urgent" });
      const dial = yield* Queue.take(out.telnyxRequests);
      assert.isTrue(dial.url.endsWith("/v2/calls"));
      yield* joinCall(out.origin, String(dial.body.stream_url));
      const placed = yield* Queue.take(out.toModel);
      assert.strictEqual(placed.type, "session.start");
      const session = placed.session as {
        instructions: string;
        input: Array<{ content: Array<{ text: string }> }>;
      };
      assert.notInclude(session.instructions, "PIN");
      assert.include(session.input[0]!.content[0]!.text, "Deploy failed.");
      assert.include(toolNames(placed), "hang_up");
      assert.notInclude(toolNames(placed), "check_pin");
      // The voice passes the notice on; the backend model is told how to send the answer back.
      const briefing = yield* Queue.take(out.toModel);
      assert.deepInclude(briefing.item, { type: "message", role: "developer" });
      assert.include(JSON.stringify(briefing.item), `replyTo ${notice.ref}`);
    }).pipe(Effect.scoped),
  );

  it.live("hangs up when the voice model refuses the session or ends it", () =>
    Effect.gen(function* () {
      const refused = yield* harness({ refuseSession: true });
      yield* postWebhook(refused.origin, incoming(OWNER));
      const answer = yield* Queue.take(refused.telnyxRequests);
      yield* joinCall(refused.origin, String(answer.body.stream_url));
      assert.include(
        (yield* Queue.take(refused.telnyxRequests)).url,
        "/calls/call-1/actions/hangup",
      );

      const h = yield* harness();
      yield* verifiedCall(h);
      yield* h.speakAsModel({ type: "session.closed", reason: "expired" });
      assert.include((yield* Queue.take(h.telnyxRequests)).url, "/calls/call-1/actions/hangup");
    }).pipe(Effect.scoped),
  );

  it.live("says goodbye after a third wrong PIN before it hangs up", () =>
    Effect.gen(function* () {
      const h = yield* harness();
      yield* postWebhook(h.origin, incoming(OWNER));
      const answer = yield* Queue.take(h.telnyxRequests);
      const { toPhone } = yield* joinCall(h.origin, String(answer.body.stream_url));
      yield* Queue.take(h.toModel);
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* h.speakAsModel(toolCall("check_pin", { digits: "0000" }));
        const { output, reconfigured } = yield* toolResult(h.toModel);
        assert.strictEqual(output.ok, false);
        assert.isNull(reconfigured);
      }
      // The call stays up while the goodbye is said, and ends once the words stop.
      assert.strictEqual(yield* Queue.size(toPhone), 0);
      yield* h.speakAsModel({ type: "session.output_transcript.delta", delta: "Goodbye." });
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "mark",
        mark: { name: "hang-up" },
      });
    }).pipe(Effect.scoped),
  );
});
