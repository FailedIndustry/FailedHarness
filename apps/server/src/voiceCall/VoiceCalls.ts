// @effect-diagnostics nodeBuiltinImport:off - constant-time PIN comparison needs node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  VoiceCallError,
  type VoiceCallRequirement,
  type VoiceCallSettings,
  type VoiceCallStatus,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isCoordinatorReport } from "../project/CoordinatorReportReactor.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as SpeechSynthesis from "../speech/SpeechSynthesis.ts";
import {
  CALL_SAMPLE_RATE,
  decodeMuLaw,
  encodeMuLaw,
  makeUtteranceDetector,
  spokenDigits,
  toTranscriptionPcm,
} from "./callAudio.ts";
import {
  makeTelnyxClient,
  TelnyxMediaFrame,
  TelnyxWebhook,
  verifyTelnyxSignature,
} from "./telnyx.ts";

export const VOICE_CALL_WEBHOOK_PATH = "/api/voice-calls/telnyx/webhook";
export const VOICE_CALL_MEDIA_PATH = "/api/voice-calls/telnyx/media";

const MAX_PIN_ATTEMPTS = 3;
const REPLY_TIMEOUT_MS = 5 * 60_000;
// A long reply is for reading; the voice stops where a listener would lose the thread.
const MAX_SPOKEN_SENTENCES = 8;
const GOODBYE = /^\s*(?:good ?bye|bye|hang up|that'?s all)\b/i;

type Headers = Readonly<Record<string, string | undefined>>;

interface CallSession {
  readonly token: string;
  readonly streamUrl: string;
  readonly direction: "inbound" | "outbound";
  callControlId: string | null;
  verified: boolean;
  pinAttempts: number;
  dtmf: string;
  /** What to say once the caller can hear it. */
  readonly pending: Array<string>;
  speakTo: ((text: string) => Effect.Effect<void>) | null;
  hangup: Effect.Effect<void>;
}

export class VoiceCalls extends Context.Service<
  VoiceCalls,
  {
    /** Phones the owner with what their coordinator says after hearing back from its threads. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Acts on a signed Call Control webhook and returns the HTTP status to answer with. */
    readonly webhook: (input: {
      readonly body: string;
      readonly headers: Headers;
    }) => Effect.Effect<number>;
    /** The call a media socket upgrade belongs to, when Telnyx signed it for that call's URL. */
    readonly acceptMedia: (input: {
      readonly token: string | undefined;
      readonly headers: Headers;
    }) => Effect.Effect<string | null>;
    readonly runMedia: (
      token: string,
      socket: Socket.Socket,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** The webhook URL to give Telnyx and what calls still need before they work. */
    readonly status: Effect.Effect<VoiceCallStatus>;
    /** Phones the owner now, so they can check the setup or start talking to the coordinator. */
    readonly callMe: Effect.Effect<void, VoiceCallError>;
  }
>()("t3/voiceCall/VoiceCalls") {}

const decodeWebhook = Schema.decodeUnknownOption(Schema.fromJsonString(TelnyxWebhook));
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(TelnyxMediaFrame));

const sameSecret = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const endpoint = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const coordinators = yield* ProjectCoordinator.ProjectCoordinator;
  const speech = yield* SpeechService.SpeechService;
  const voice = yield* SpeechSynthesis.SpeechSynthesis;
  const sessions = new Map<string, CallSession>();

  const config = settingsService.getSettings.pipe(Effect.map((settings) => settings.voiceCalls));
  const telnyx = (settings: VoiceCallSettings) =>
    requireSettingsSecret(resolver, settings.telnyxApiKey).pipe(
      Effect.map((apiKey) => makeTelnyxClient(http, apiKey)),
    );

  const publicOrigin = Effect.fn("VoiceCalls.publicOrigin")(function* (
    settings: VoiceCallSettings,
  ) {
    if (settings.publicUrl !== "") return settings.publicUrl.replace(/\/+$/, "");
    const hostname = (yield* endpoint.inspectConnector)?.hostname;
    return hostname ? `https://${hostname}` : null;
  });

  const openSession = Effect.fn("VoiceCalls.openSession")(function* (
    settings: VoiceCallSettings,
    direction: CallSession["direction"],
    pending: ReadonlyArray<string>,
  ) {
    const origin = yield* publicOrigin(settings);
    if (origin === null) {
      yield* Effect.logWarning("voice call has no public address; set one or link T3 Connect");
      return null;
    }
    const token = (yield* random.uuidV4()).replaceAll("-", "");
    const session: CallSession = {
      token,
      streamUrl: `${origin.replace(/^http/, "ws")}${VOICE_CALL_MEDIA_PATH}?call=${token}`,
      direction,
      callControlId: null,
      // The server placed an outgoing call to the owner's own number.
      verified: direction === "outbound",
      pinAttempts: 0,
      dtmf: "",
      pending: [...pending],
      speakTo: null,
      hangup: Effect.void,
    };
    sessions.set(token, session);
    return { session, origin };
  });

  const clientState = (token: string) => Buffer.from(token).toString("base64");
  const tokenOf = (state: string | null | undefined) =>
    state ? Buffer.from(state, "base64").toString("utf8") : undefined;

  /** The coordinator's last words in a run, which a call speaks. */
  const replyOf = Effect.fn("VoiceCalls.replyOf")(function* (threadId: ThreadId, runId: RunId) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [runId],
      messageRoles: ["assistant"],
    });
    return messages.findLast((message) => message.text.trim() !== "")?.text ?? null;
  });

  const askCoordinator = Effect.fn("VoiceCalls.askCoordinator")(function* (
    projectId: ProjectId,
    text: string,
  ) {
    const { threadId } = yield* coordinators.open({ projectId });
    const id = `voice-call:${yield* random.uuidV4()}`;
    const sent = yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text,
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: "server",
    });
    const waited = yield* threads.waitForThread({
      projectId,
      threadId,
      runId: sent.run.id,
      timeoutMs: REPLY_TIMEOUT_MS,
    });
    if (waited.timedOut) return "It is still working. I'll call you when it reports back.";
    return (yield* replyOf(threadId, sent.run.id)) ?? "It finished without saying anything.";
  });

  const webhook: VoiceCalls["Service"]["webhook"] = Effect.fn("VoiceCalls.webhook")(
    function* ({ body, headers }) {
      const settings = yield* config;
      if (!settings.enabled || settings.telnyxPublicKey === "") return 404;
      const signed = verifyTelnyxSignature({
        publicKey: settings.telnyxPublicKey,
        signature: headers["telnyx-signature-ed25519"],
        timestamp: headers["telnyx-timestamp"],
        signed: body,
        nowSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1000),
      });
      if (!signed) return 401;
      const event = decodeWebhook(body);
      if (event._tag === "None") return 200;
      const { event_type: type, payload } = event.value.data;
      const client = yield* telnyx(settings);
      if (type === "call.initiated" && payload.direction === "incoming") {
        // Caller ID can be spoofed, so a PIN is required too; without one, nobody is answered.
        const pin = yield* requireSettingsSecret(resolver, settings.pin);
        if (payload.from !== settings.ownerNumber || pin === "" || settings.projectId === null) {
          yield* client.hangup(payload.call_control_id);
          return 200;
        }
        const opened = yield* openSession(settings, "inbound", ["Say or key in your PIN."]);
        if (opened === null) {
          yield* client.hangup(payload.call_control_id);
          return 200;
        }
        yield* client.answer(
          payload.call_control_id,
          opened.session.streamUrl,
          clientState(opened.session.token),
        );
        return 200;
      }
      if (type === "call.hangup") {
        const token = tokenOf(payload.client_state);
        if (token !== undefined) sessions.delete(token);
      }
      return 200;
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("voice call webhook failed", { cause }).pipe(Effect.as(200)),
        ),
      ),
  );

  const acceptMedia: VoiceCalls["Service"]["acceptMedia"] = Effect.fn("VoiceCalls.acceptMedia")(
    function* ({ token, headers }) {
      const session = token === undefined ? undefined : sessions.get(token);
      if (session === undefined) return null;
      const settings = yield* config;
      const signed = verifyTelnyxSignature({
        publicKey: settings.telnyxPublicKey,
        signature: headers["telnyx-signature-ed25519"],
        timestamp: headers["telnyx-timestamp"],
        signed: session.streamUrl,
        nowSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1000),
      });
      return signed ? session.token : null;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
  );

  const runMedia: VoiceCalls["Service"]["runMedia"] = Effect.fn("VoiceCalls.runMedia")(
    function* (token, socket) {
      const session = sessions.get(token);
      if (session === undefined) return;
      const settings = yield* config;
      const writer = yield* socket.writer;
      const send = (frame: unknown) => writer.write(JSON.stringify(frame)).pipe(Effect.ignore);
      const speaking = { fiber: null as Fiber.Fiber<void> | null };

      const speakNow = (text: string) =>
        voice.speak(text, { sampleRate: CALL_SAMPLE_RATE, speaker: settings.speaker }).pipe(
          Stream.take(MAX_SPOKEN_SENTENCES),
          Stream.runForEach((samples) =>
            send({
              event: "media",
              media: { payload: Buffer.from(encodeMuLaw(samples)).toString("base64") },
            }),
          ),
          Effect.catchCause((cause) => Effect.logWarning("speaking on a call failed", { cause })),
        );
      // One voice at a time, in order; the caller talking over it cuts it off.
      const voiceQueue = yield* Queue.unbounded<string>();
      yield* Effect.forkScoped(
        Effect.forever(
          Queue.take(voiceQueue).pipe(
            Effect.flatMap((text) =>
              Effect.forkChild(speakNow(text)).pipe(
                Effect.tap((fiber) => Effect.sync(() => (speaking.fiber = fiber))),
                Effect.flatMap(Fiber.await),
                Effect.ensuring(Effect.sync(() => (speaking.fiber = null))),
              ),
            ),
          ),
        ),
      );
      const say = (text: string) => Queue.offer(voiceQueue, text).pipe(Effect.asVoid);
      const bargeIn = Effect.gen(function* () {
        if (speaking.fiber === null) return;
        yield* Queue.clear(voiceQueue);
        yield* Fiber.interrupt(speaking.fiber);
        yield* send({ event: "clear" });
      });
      const hangup = Effect.gen(function* () {
        if (session.callControlId === null) return;
        const client = yield* telnyx(settings);
        yield* client.hangup(session.callControlId);
      }).pipe(Effect.ignore);
      session.speakTo = say;
      session.hangup = hangup;

      const checkPin = Effect.fn("VoiceCalls.checkPin")(function* (digits: string) {
        const pin = yield* requireSettingsSecret(resolver, settings.pin).pipe(
          Effect.orElseSucceed(() => ""),
        );
        if (pin !== "" && sameSecret(digits, pin)) {
          session.verified = true;
          return yield* say("Coordinator here. Go ahead.");
        }
        session.pinAttempts += 1;
        if (session.pinAttempts >= MAX_PIN_ATTEMPTS) {
          yield* say("Goodbye.");
          return yield* hangup;
        }
        yield* say("That PIN did not match. Try again.");
      });

      const turns = yield* Queue.unbounded<Float32Array>();
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            const samples = yield* Queue.take(turns);
            const transcript = (yield* speech
              .transcribe(toTranscriptionPcm(samples), DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("transcribing a call failed", { cause }).pipe(
                    Effect.andThen(say("I could not make that out.")),
                    Effect.as(""),
                  ),
                ),
              )).trim();
            if (transcript === "") return;
            if (!session.verified) return yield* checkPin(spokenDigits(transcript));
            if (GOODBYE.test(transcript)) {
              yield* say("Bye.");
              return yield* hangup;
            }
            if (settings.projectId === null) return yield* say("No project is set for calls.");
            yield* say("On it.");
            const reply = yield* askCoordinator(settings.projectId, transcript).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("asking the coordinator from a call failed", { cause }).pipe(
                  Effect.as("The coordinator could not take that. Try again in a moment."),
                ),
              ),
            );
            yield* say(reply);
          }),
        ),
      );

      const detect = makeUtteranceDetector();
      const receive = Effect.fn("VoiceCalls.receive")(function* (data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const frame = decodeFrame(data);
        if (frame._tag === "None") return;
        const value = frame.value;
        switch (value.event) {
          case "start": {
            const first = session.callControlId === null;
            session.callControlId = value.start.call_control_id;
            if (first) for (const text of session.pending.splice(0)) yield* say(text);
            return;
          }
          case "media": {
            if (value.media.track !== undefined && value.media.track !== "inbound") return;
            for (const event of detect(decodeMuLaw(Buffer.from(value.media.payload, "base64")))) {
              if (event.type === "speech-started") yield* bargeIn;
              else yield* Queue.offer(turns, event.samples);
            }
            return;
          }
          case "dtmf": {
            if (session.verified) return;
            if (value.dtmf.digit === "#") {
              const digits = session.dtmf;
              session.dtmf = "";
              return yield* checkPin(digits);
            }
            session.dtmf += value.dtmf.digit;
            return;
          }
          case "stop":
            return yield* Effect.interrupt;
          default:
            return;
        }
      });

      const reader = yield* socket.reader;
      yield* Effect.forever(
        reader.pull.pipe(
          Effect.flatMap((frames) => Effect.forEach(frames, receive, { discard: true })),
        ),
      ).pipe(
        Effect.catchCause((cause) => Effect.logDebug("voice call socket closed", { cause })),
        Effect.ensuring(
          Effect.sync(() => {
            session.speakTo = null;
          }),
        ),
      );
    },
    (effect) =>
      effect.pipe(Effect.catchCause((cause) => Effect.logWarning("voice call failed", { cause }))),
  );

  // A report the coordinator answered goes to the owner: on the call they are on, or a new one.
  const deliverReport = Effect.fn("VoiceCalls.deliverReport")(function* (
    coordinatorThreadId: ThreadId,
    runId: RunId,
    userMessageId: MessageId,
  ) {
    if (!isCoordinatorReport(userMessageId)) return;
    const settings = yield* config;
    if (!settings.enabled || settings.projectId === null) return;
    const coordinator = yield* projections.findThread(coordinatorThreadId);
    if (coordinator?.coordinator !== true || coordinator.projectId !== settings.projectId) return;
    const reply = yield* replyOf(coordinatorThreadId, runId);
    if (reply === null) return;
    const live = [...sessions.values()].find((session) => session.verified);
    if (live?.speakTo) return yield* live.speakTo(reply);
    if (live !== undefined) return void live.pending.push(reply);
    const wake = (yield* projections.getMessagesById(coordinatorThreadId, [userMessageId])).get(
      userMessageId,
    );
    const needsOwner = wake?.notification?.outcome !== "completed";
    if (settings.callMe === "off" || (settings.callMe === "needs-you" && !needsOwner)) return;
    if (settings.ownerNumber === "" || settings.telnyxNumber === "") return;
    yield* dialOwner(settings, [reply, "Anything else?"]);
  });

  const dialOwner = Effect.fn("VoiceCalls.dialOwner")(function* (
    settings: VoiceCallSettings,
    pending: ReadonlyArray<string>,
  ) {
    const opened = yield* openSession(settings, "outbound", pending);
    if (opened === null) return false;
    const client = yield* telnyx(settings);
    yield* client
      .dial({
        connectionId: settings.telnyxConnectionId,
        from: settings.telnyxNumber,
        to: settings.ownerNumber,
        streamUrl: opened.session.streamUrl,
        webhookUrl: `${opened.origin}${VOICE_CALL_WEBHOOK_PATH}`,
        clientState: clientState(opened.session.token),
      })
      .pipe(Effect.tapError(() => Effect.sync(() => sessions.delete(opened.session.token))));
    return true;
  });

  const status: VoiceCalls["Service"]["status"] = Effect.gen(function* () {
    const settings = yield* config.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return { webhookUrl: null, missing: [] };
    const origin = yield* publicOrigin(settings);
    const speechReady = yield* speech.status.pipe(
      Effect.map((value) => value.supported && value.state !== "missing-model"),
      Effect.orElseSucceed(() => false),
    );
    const checks: ReadonlyArray<readonly [VoiceCallRequirement, boolean]> = [
      ["public-address", origin !== null],
      ["telnyx-api-key", settings.telnyxApiKey !== ""],
      ["telnyx-public-key", settings.telnyxPublicKey !== ""],
      ["telnyx-connection", settings.telnyxConnectionId !== ""],
      ["telnyx-number", settings.telnyxNumber !== ""],
      ["owner-number", settings.ownerNumber !== ""],
      ["pin", settings.pin !== ""],
      ["project", settings.projectId !== null],
      ["speech-model", speechReady],
    ];
    return {
      webhookUrl: origin === null ? null : `${origin}${VOICE_CALL_WEBHOOK_PATH}`,
      missing: checks.flatMap(([requirement, met]) => (met ? [] : [requirement])),
    };
  }).pipe(Effect.withSpan("VoiceCalls.status"));

  const callMe: VoiceCalls["Service"]["callMe"] = Effect.gen(function* () {
    const settings = yield* config;
    const { missing } = yield* status;
    // A PIN guards only incoming calls; this call goes to the owner's own number.
    const blocking = missing.filter((requirement) => requirement !== "pin");
    if (!settings.enabled)
      return yield* new VoiceCallError({ message: "Turn on phone calls first." });
    if (blocking.length > 0)
      return yield* new VoiceCallError({
        message: `Phone calls still need: ${blocking.join(", ")}.`,
      });
    const placed = yield* dialOwner(settings, [
      "This is your T3 Code line. Calls are working.",
      "Go ahead, or say goodbye to hang up.",
    ]);
    if (!placed)
      return yield* new VoiceCallError({
        message: "This server has no public address for Telnyx.",
      });
  }).pipe(
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new VoiceCallError({ message: "Could not read the phone call settings." })),
      TelnyxRequestError: (error) => Effect.fail(new VoiceCallError({ message: error.message })),
      SettingsSecretUnresolvedError: (error) =>
        Effect.fail(new VoiceCallError({ message: error.message })),
    }),
    Effect.withSpan("VoiceCalls.callMe"),
  );

  const start: VoiceCalls["Service"]["start"] = Effect.fn("VoiceCalls.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? deliverReport(event.threadId, event.payload.id, event.payload.userMessageId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("calling the owner about a report failed", { cause }),
              ),
            )
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("voice call event stream failed", { cause }),
        ),
      ),
    );
  });

  return VoiceCalls.of({ start, webhook, acceptMedia, runMedia, status, callMe });
});

export const layer = Layer.effect(VoiceCalls, make);
