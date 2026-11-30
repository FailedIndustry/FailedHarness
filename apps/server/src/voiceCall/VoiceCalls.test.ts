// @effect-diagnostics nodeBuiltinImport:off - the test signs as Telnyx does, with Ed25519.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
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
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as SpeechSynthesis from "../speech/SpeechSynthesis.ts";
import { encodeMuLaw } from "./callAudio.ts";
import * as VoiceCallHttp from "./http.ts";
import { verifyTelnyxSignature } from "./telnyx.ts";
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

const settings = {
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
    speaker: 0,
  },
} as unknown as ServerSettings;

const silence = (ms: number) => new Float32Array(ms * 8);
const tone = (ms: number) => Float32Array.from({ length: ms * 8 }, (_, i) => 0.3 * Math.sin(i / 3));
const mediaFrames = (samples: Float32Array) => {
  const frames: Array<string> = [];
  for (let start = 0; start < samples.length; start += 160) {
    const payload = Buffer.from(encodeMuLaw(samples.subarray(start, start + 160))).toString(
      "base64",
    );
    frames.push(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
  }
  return frames;
};

const harness = Effect.fn("test.voiceCalls.harness")(function* (speechReady = true) {
  const telnyxRequests = yield* Queue.unbounded<{ url: string; body: Record<string, unknown> }>();
  const spoken = yield* Queue.unbounded<string>();
  const sent = yield* Queue.unbounded<string>();
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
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
  const dependencies = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.mock(ServerSettingsModule.ServerSettingsService)({
      getSettings: Effect.succeed(settings),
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
      getThreadRecords: () =>
        Effect.succeed({
          messages: [{ text: "Started Invoice export from main. Nothing needs you." }],
        } as never),
      getMessagesById: (_threadId, ids) =>
        Effect.succeed(
          new Map(
            ids.map((id) => [id, { id, notification: { outcome: "updated" } }] as const),
          ) as never,
        ),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      sendToThread: (input) =>
        Queue.offer(sent, input.text).pipe(
          Effect.as({ run: { id: RunId.make("run-1") } } as never),
        ),
      waitForThread: () => Effect.succeed({ timedOut: false } as never),
    }),
    Layer.mock(ProjectCoordinator.ProjectCoordinator)({
      open: () => Effect.succeed({ threadId: COORDINATOR, created: false }),
    }),
    Layer.mock(SpeechService.SpeechService)({
      transcribe: () => Effect.succeed("Add a CSV export to the invoices table."),
      status: Effect.succeed(
        (speechReady
          ? { supported: true, state: "ready" }
          : { supported: false, reason: "No model." }) as never,
      ),
    }),
    Layer.mock(SpeechSynthesis.SpeechSynthesis)({
      speak: (text) =>
        Stream.fromEffect(Queue.offer(spoken, text).pipe(Effect.as(new Float32Array(160)))),
    }),
    Layer.succeed(ServerActivation.ServerActivation, Effect.void),
  );
  const context = yield* Layer.build(
    HttpRouter.serve(VoiceCallHttp.routesLayer, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(VoiceCalls.layer.pipe(Layer.provide(dependencies))),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(context, HttpServer.HttpServer).address as NetAddress.InetAddress;
  const origin = `http://127.0.0.1:${address.port}`;
  const calls = Context.get(context, VoiceCalls.VoiceCalls);
  yield* calls.start();
  return { origin, telnyxRequests, spoken, sent, domainEvents, calls };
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
  it.live("answers only the owner, then takes a PIN and relays their words verbatim", () =>
    Effect.gen(function* () {
      const { origin, telnyxRequests, spoken, sent } = yield* harness();

      assert.strictEqual(
        yield* postWebhook(origin, incoming(OWNER), { "telnyx-timestamp": "1" }),
        401,
      );
      yield* postWebhook(origin, incoming("+15550111"));
      const refused = yield* Queue.take(telnyxRequests);
      assert.include(refused.url, "/calls/call-1/actions/hangup");

      yield* postWebhook(origin, incoming(OWNER));
      const answer = yield* Queue.take(telnyxRequests);
      assert.include(answer.url, "/calls/call-1/actions/answer");
      assert.deepInclude(answer.body, {
        stream_track: "inbound_track",
        stream_bidirectional_mode: "rtp",
        stream_bidirectional_codec: "PCMU",
      });
      const streamUrl = String(answer.body.stream_url);
      assert.match(streamUrl, /^wss:\/\/host\.example\/api\/voice-calls\/telnyx\/media\?call=/);

      // Telnyx signs the socket over the exact stream_url it was given.
      const local = streamUrl.replace("wss://host.example", origin.replace("http", "ws"));
      const unsigned = yield* realHttp(HttpClientRequest.get(local.replace("ws", "http")));
      assert.strictEqual(unsigned.status, 403);
      const socket = new WebSocket(local, { headers: sign(streamUrl, yield* nowSeconds) } as never);
      const media = yield* Deferred.make<void>();
      socket.addEventListener("message", ({ data }) => {
        if (String(data).includes('"media"')) Deferred.doneUnsafe(media, Effect.void);
      });
      yield* Effect.promise(
        () => new Promise((resolve) => socket.addEventListener("open", resolve, { once: true })),
      );
      socket.send(JSON.stringify({ event: "start", start: { call_control_id: "call-1" } }));
      assert.strictEqual(yield* Queue.take(spoken), "Say or key in your PIN.");
      yield* Deferred.await(media);

      for (const digit of ["4", "7", "1", "9", "#"])
        socket.send(JSON.stringify({ event: "dtmf", dtmf: { digit } }));
      assert.strictEqual(yield* Queue.take(spoken), "Coordinator here. Go ahead.");

      for (const frame of mediaFrames(tone(400))) socket.send(frame);
      for (const frame of mediaFrames(silence(1_000))) socket.send(frame);
      assert.strictEqual(yield* Queue.take(sent), "Add a CSV export to the invoices table.");
      assert.strictEqual(yield* Queue.take(spoken), "On it.");
      assert.strictEqual(
        yield* Queue.take(spoken),
        "Started Invoice export from main. Nothing needs you.",
      );
      socket.close();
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
      const unready = yield* harness(false);
      assert.deepStrictEqual(yield* unready.calls.status, {
        webhookUrl: `https://host.example${VoiceCalls.VOICE_CALL_WEBHOOK_PATH}`,
        missing: ["speech-model"],
      });
      assert.include((yield* Effect.flip(unready.calls.callMe)).message, "speech-model");

      const { telnyxRequests, calls } = yield* harness();
      yield* calls.callMe;
      const dial = yield* Queue.take(telnyxRequests);
      assert.isTrue(dial.url.endsWith("/v2/calls"));
      assert.deepInclude(dial.body, { from: LINE, to: OWNER });
    }).pipe(Effect.scoped),
  );
});
