// @effect-diagnostics nodeBuiltinImport:off - the test signs as Telnyx does, with Ed25519.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerSettings,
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
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as VoiceCallHttp from "./http.ts";
import * as Realtime from "./realtime.ts";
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
const COORDINATOR = ThreadId.make("coordinator");
const REPORT = MessageId.make("message:coordinator-request:coordinator:request-1");
const REPLY = "Started Invoice export from main. Nothing needs you.";
const FAKE_MODEL_PATH = "/fake-openai-realtime";

type Json = { readonly [key: string]: unknown };

const settings = (openaiKey: string) =>
  ({
    cloudSpeechCredentials: { openai: openaiKey, xai: "", openrouter: "" },
    voiceCalls: {
      enabled: true,
      projectId: PROJECT,
      telnyxApiKey: "telnyx-key",
      telnyxPublicKey: PUBLIC_KEY,
      telnyxConnectionId: "connection-1",
      telnyxNumber: LINE,
      ownerNumber: OWNER,
      pin: "4719",
      callMe: "needs-you",
      publicUrl: "https://host.example",
      voice: "marin",
    },
  }) as unknown as ServerSettings;

const harness = Effect.fn("test.voiceCalls.harness")(function* (openaiKey = "sk-test") {
  const telnyxRequests = yield* Queue.unbounded<{ url: string; body: Json }>();
  const sent = yield* Queue.unbounded<{ text: string; messageId: MessageId }>();
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const toModel = yield* Queue.unbounded<Json>();
  const modelWriter = yield* Deferred.make<Socket.Writer>();
  const fakeModelUrl = yield* Deferred.make<string>();

  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      yield* Queue.offer(telnyxRequests, {
        url: request.url,
        body: JSON.parse(new TextDecoder().decode(bytes)),
      });
      return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
    }),
  );
  // Stands in for OpenAI Realtime: records what the bridge sends and lets the test speak as it.
  const fakeModel = HttpRouter.add(
    "GET",
    FAKE_MODEL_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Deferred.succeed(modelWriter, yield* socket.writer);
          const reader = yield* socket.reader;
          return yield* Effect.forever(
            reader.pull.pipe(
              Effect.flatMap((frames) =>
                Effect.forEach(frames, (frame) => Queue.offer(toModel, JSON.parse(String(frame)))),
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
      getSettings: Effect.succeed(settings(openaiKey)),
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
      findThread: () =>
        Effect.succeed({ id: COORDINATOR, coordinator: true, projectId: PROJECT } as never),
      getThreadRecords: () => Effect.succeed({ messages: [{ text: REPLY }] } as never),
      getMessagesById: (_threadId, ids) =>
        Effect.succeed(
          new Map(
            ids.map((id) => [id, { id, notification: { outcome: "updated" } }] as const),
          ) as never,
        ),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      sendToThread: (input) =>
        Queue.offer(sent, { text: input.text, messageId: input.messageId }).pipe(
          Effect.as({ run: { id: RunId.make("run-1") } } as never),
        ),
    }),
    Layer.mock(ProjectCoordinator.ProjectCoordinator)({
      open: () => Effect.succeed({ threadId: COORDINATOR, created: false }),
    }),
    Layer.succeed(
      Realtime.RealtimeConnector,
      Realtime.RealtimeConnector.of({
        connect: () =>
          Socket.makeWebSocket(Deferred.await(fakeModelUrl)).pipe(
            Effect.provide(NodeSocket.layerWebSocketConstructor),
          ),
      }),
    ),
    Layer.succeed(ServerActivation.ServerActivation, Effect.void),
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
    telnyxRequests,
    sent,
    domainEvents,
    toModel,
    calls,
    speakAsModel: (event: Json) =>
      Deferred.await(modelWriter).pipe(
        Effect.flatMap((writer) => writer.write(JSON.stringify(event))),
        Effect.orDie,
      ),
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

const toolCall = (name: string, args: Json) => ({
  type: "response.function_call_arguments.done",
  call_id: `call-${name}`,
  name,
  arguments: JSON.stringify(args),
});

const toolNames = (event: Json) =>
  (event.session as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);

/** The output the bridge returned for a tool call, and any session change made before it. */
const toolResult = Effect.fn("test.voiceCalls.toolResult")(function* (queue: Queue.Queue<Json>) {
  let event = yield* Queue.take(queue);
  const reconfigured = event.type === "session.update" ? event : null;
  if (reconfigured) event = yield* Queue.take(queue);
  assert.strictEqual(event.type, "conversation.item.create");
  const item = event.item as { type: string; output: string };
  assert.strictEqual(item.type, "function_call_output");
  assert.strictEqual((yield* Queue.take(queue)).type, "response.create");
  return { output: JSON.parse(item.output) as Json, reconfigured };
});

/** A note the bridge handed the model to pass on, followed by a request to speak. */
const spokenNote = Effect.fn("test.voiceCalls.spokenNote")(function* (queue: Queue.Queue<Json>) {
  const note = yield* Queue.take(queue);
  assert.strictEqual(note.type, "conversation.item.create");
  assert.strictEqual((yield* Queue.take(queue)).type, "response.create");
  return (note.item as { content: Array<{ text: string }> }).content[0]!.text;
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

describe("VoiceCalls", () => {
  it.live("bridges the owner's call to the voice model behind a PIN, with T3 tools", () =>
    Effect.gen(function* () {
      const { origin, telnyxRequests, sent, domainEvents, toModel, speakAsModel } =
        yield* harness();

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
      const local = streamUrl.replace("wss://host.example", origin.replace("http", "ws"));
      assert.strictEqual(
        (yield* realHttp(HttpClientRequest.get(local.replace("ws", "http")))).status,
        403,
      );

      const phone = new WebSocket(local, { headers: sign(streamUrl, yield* nowSeconds) } as never);
      const toPhone = yield* Queue.unbounded<Json>();
      phone.addEventListener("message", ({ data }) => {
        Queue.offerUnsafe(toPhone, JSON.parse(String(data)));
      });
      yield* Effect.promise(
        () => new Promise((resolve) => phone.addEventListener("open", resolve, { once: true })),
      );
      phone.send(JSON.stringify({ event: "start", start: { call_control_id: "call-1" } }));

      // Until the PIN is right the model has only check_pin, and the server refuses the rest.
      const locked = yield* Queue.take(toModel);
      assert.strictEqual(locked.type, "session.update");
      assert.deepStrictEqual(toolNames(locked), ["check_pin"]);
      assert.deepInclude(
        (locked.session as { audio: { input: { format: Json } } }).audio.input.format,
        { type: "audio/pcmu" },
      );
      assert.include(yield* spokenNote(toModel), "PIN");
      yield* speakAsModel(toolCall("get_status", {}));
      assert.include(String((yield* toolResult(toModel)).output.error), "PIN");

      yield* speakAsModel(toolCall("check_pin", { digits: "4 7 1 9" }));
      const unlocked = yield* toolResult(toModel);
      assert.strictEqual(unlocked.output.ok, true);
      assert.includeMembers(toolNames(unlocked.reconfigured!), [
        "get_status",
        "read_thread",
        "send_to_coordinator",
        "hang_up",
      ]);

      // Audio passes through untouched both ways; the caller talking clears queued playback.
      phone.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: "f39/" } }));
      assert.deepStrictEqual(yield* Queue.take(toModel), {
        type: "input_audio_buffer.append",
        audio: "f39/",
      });
      yield* speakAsModel({ type: "response.output_audio.delta", delta: "AAAA" });
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "media",
        media: { payload: "AAAA" },
      });
      yield* speakAsModel({ type: "input_audio_buffer.speech_started" });
      assert.deepStrictEqual(yield* Queue.take(toPhone), { event: "clear" });

      // Work goes to the coordinator without waiting; its answer is spoken when it lands.
      yield* speakAsModel(toolCall("send_to_coordinator", { request: "Add a CSV export." }));
      assert.deepStrictEqual((yield* toolResult(toModel)).output, { sent: true });
      const request = yield* Queue.take(sent);
      assert.strictEqual(request.text, "Add a CSV export.");
      yield* Queue.offer(domainEvents, {
        id: "event-1",
        threadId: COORDINATOR,
        occurredAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
        type: "run.updated",
        payload: { id: RunId.make("run-1"), status: "completed", userMessageId: request.messageId },
      } as never);
      assert.include(yield* spokenNote(toModel), REPLY);

      // Hanging up waits for Telnyx to finish playing the goodbye.
      yield* speakAsModel(toolCall("hang_up", {}));
      yield* toolResult(toModel);
      yield* speakAsModel({ type: "response.done" });
      assert.deepStrictEqual(yield* Queue.take(toPhone), {
        event: "mark",
        mark: { name: "hang-up" },
      });
      phone.send(JSON.stringify({ event: "mark", mark: { name: "hang-up" } }));
      assert.include((yield* Queue.take(telnyxRequests)).url, "/calls/call-1/actions/hangup");
      phone.close();
    }).pipe(Effect.scoped),
  );

  it.live("phones the owner when the coordinator relays something that needs them", () =>
    Effect.gen(function* () {
      const { telnyxRequests, domainEvents } = yield* harness();
      yield* Queue.offer(domainEvents, {
        id: "event-1",
        threadId: COORDINATOR,
        occurredAt: DateTime.makeUnsafe("2026-11-30T00:00:00.000Z"),
        type: "run.updated",
        payload: { id: RunId.make("run-2"), status: "completed", userMessageId: REPORT },
      } as never);
      const dial = yield* Queue.take(telnyxRequests);
      assert.isTrue(dial.url.endsWith("/v2/calls"));
      assert.deepInclude(dial.body, {
        connection_id: "connection-1",
        from: LINE,
        to: OWNER,
        webhook_url: `https://host.example${VoiceCalls.VOICE_CALL_WEBHOOK_PATH}`,
      });
    }).pipe(Effect.scoped),
  );

  it.live("reports what setup still needs and places a test call to the owner", () =>
    Effect.gen(function* () {
      const unready = yield* harness("");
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
    }).pipe(Effect.scoped),
  );
});
