// @effect-diagnostics nodeBuiltinImport:off - constant-time PIN comparison needs node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import * as Realtime from "./realtime.ts";
import {
  makeTelnyxClient,
  TelnyxMediaFrame,
  TelnyxWebhook,
  verifyTelnyxSignature,
} from "./telnyx.ts";

export const VOICE_CALL_WEBHOOK_PATH = "/api/voice-calls/telnyx/webhook";
export const VOICE_CALL_MEDIA_PATH = "/api/voice-calls/telnyx/media";

const MAX_PIN_ATTEMPTS = 3;
const STATUS_THREADS = 8;
const READ_THREAD_CHARS = 1_200;

const PIN_INSTRUCTIONS = `You answer the owner's T3 Code phone line. Ask for their PIN. When they say digits, call check_pin with only the digits. Talk about nothing else until check_pin succeeds.`;

const LINE_INSTRUCTIONS = `You are the owner's T3 Code phone line. They may be driving: answer in one or two short sentences, with no lists, links or code.
You do not do the work. For any new work, change of plan, or question that needs research or judgement, call send_to_coordinator with the owner's request in their own words, tell them it is on its way, and carry on; the coordinator's answer arrives later as a system message, which you pass on in a sentence or two.
For where things stand, call get_status. For what one thread last said, call read_thread.
System messages also bring reports from the coordinator about threads that finished, failed or need the owner. Tell the owner the gist briefly.
When the owner is done, say a short goodbye and call hang_up.`;

const PIN_TOOLS: ReadonlyArray<Realtime.RealtimeTool> = [
  {
    name: "check_pin",
    description: "Check the PIN the caller said. Pass only its digits.",
    parameters: {
      type: "object",
      properties: { digits: { type: "string" } },
      required: ["digits"],
      additionalProperties: false,
    },
  },
];

const LINE_TOOLS: ReadonlyArray<Realtime.RealtimeTool> = [
  {
    name: "get_status",
    description:
      "The project's active threads and whether each is working, done, failed, or waiting for the owner.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_thread",
    description: "What a thread last said. Name it by its title, or part of it.",
    parameters: {
      type: "object",
      properties: { thread: { type: "string" } },
      required: ["thread"],
      additionalProperties: false,
    },
  },
  {
    name: "send_to_coordinator",
    description:
      "Hand the owner's request to the project's coordinator, which starts or redirects work. Returns at once; its answer arrives later.",
    parameters: {
      type: "object",
      properties: { request: { type: "string", description: "The owner's words." } },
      required: ["request"],
      additionalProperties: false,
    },
  },
  {
    name: "hang_up",
    description: "End the call after your goodbye has been said.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
];

type Headers = Readonly<Record<string, string | undefined>>;

interface CallSession {
  readonly token: string;
  readonly streamUrl: string;
  readonly direction: "inbound" | "outbound";
  callControlId: string | null;
  verified: boolean;
  pinAttempts: number;
  dtmf: string;
  /** Reports to pass on once the caller can hear them. */
  readonly pending: Array<string>;
  /** Coordinator runs this call asked for, by the message that started them. */
  readonly awaiting: Map<MessageId, string>;
  /** Tells the voice model something it should pass on; null while no model is connected. */
  notify: ((text: string) => Effect.Effect<void>) | null;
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
const decodeToolArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeRealtimeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Realtime.RealtimeServerEvent),
);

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
  const connector = yield* Realtime.RealtimeConnector;
  const sessions = new Map<string, CallSession>();

  const config = settingsService.getSettings.pipe(Effect.map((settings) => settings.voiceCalls));
  // The same OpenAI key cloud transcription uses, so the owner enters it once.
  const openaiKey = settingsService.getSettings.pipe(
    Effect.flatMap((settings) =>
      requireSettingsSecret(resolver, settings.cloudSpeechCredentials.openai),
    ),
  );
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
      awaiting: new Map(),
      notify: null,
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

  const latestRun = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        latestRunLimit: 1,
        runtimeRequestStatuses: ["pending"],
      })
      .pipe(
        Effect.map(({ runs, runtimeRequests }) => ({
          run: runs.toSorted((a, b) => b.ordinal - a.ordinal)[0],
          requests: runtimeRequests,
        })),
      );

  const activeThreads = Effect.fn("VoiceCalls.activeThreads")(function* (projectId: ProjectId) {
    const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
    return listed
      .filter((thread) => thread.coordinator !== true && thread.settledAt === null)
      .toSorted(
        (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
      );
  });

  const getStatus = Effect.fn("VoiceCalls.getStatus")(function* (projectId: ProjectId) {
    const active = yield* activeThreads(projectId);
    const shown = active.slice(0, STATUS_THREADS);
    const states = yield* Effect.forEach(shown, (thread) =>
      latestRun(thread.id).pipe(
        Effect.map(({ run, requests }) => ({
          title: thread.title,
          state: requests.some((request) => request.kind === "user_input")
            ? "has a question for the owner"
            : requests.length > 0
              ? "waiting for the owner's approval"
              : run === undefined
                ? "idle"
                : run.status === "completed"
                  ? "done"
                  : run.status === "failed"
                    ? "failed"
                    : run.status === "interrupted" || run.status === "cancelled"
                      ? "stopped"
                      : "working",
        })),
      ),
    );
    return { threads: states, notShown: active.length - shown.length };
  });

  const readThread = Effect.fn("VoiceCalls.readThread")(function* (
    projectId: ProjectId,
    name: string,
  ) {
    const wanted = name.trim().toLowerCase();
    const thread = (yield* activeThreads(projectId)).find((candidate) =>
      candidate.title.toLowerCase().includes(wanted),
    );
    if (thread === undefined) return { error: `No active thread is called "${name}".` };
    const { run } = yield* latestRun(thread.id);
    const reply = run === undefined ? null : yield* replyOf(thread.id, run.id);
    return {
      title: thread.title,
      lastReply:
        reply === null ? "It has not said anything yet." : reply.slice(0, READ_THREAD_CHARS),
    };
  });

  const sendToCoordinator = Effect.fn("VoiceCalls.sendToCoordinator")(function* (
    session: CallSession,
    projectId: ProjectId,
    request: string,
  ) {
    const { threadId } = yield* coordinators.open({ projectId });
    const id = `voice-call:${yield* random.uuidV4()}`;
    const messageId = MessageId.make(id);
    session.awaiting.set(messageId, request);
    yield* threads
      .sendToThread({
        projectId,
        commandId: CommandId.make(id),
        threadId,
        messageId,
        text: request,
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.tapError(() => Effect.sync(() => session.awaiting.delete(messageId))));
    return { sent: true };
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
        const opened = yield* openSession(settings, "inbound", []);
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
      const phoneWriter = yield* socket.writer;
      const toPhone = (frame: unknown) =>
        phoneWriter.write(JSON.stringify(frame)).pipe(Effect.ignore);
      const hangup = Effect.gen(function* () {
        if (session.callControlId === null) return;
        const client = yield* telnyx(settings);
        yield* client.hangup(session.callControlId);
      }).pipe(Effect.ignore);

      const apiKey = yield* openaiKey.pipe(Effect.orElseSucceed(() => ""));
      if (apiKey === "") {
        yield* Effect.logWarning("voice call has no OpenAI key; hanging up");
        return yield* hangup;
      }
      const model = yield* connector.connect(apiKey);
      const modelWriter = yield* model.writer;
      const toModel = (event: unknown) =>
        modelWriter.write(JSON.stringify(event)).pipe(Effect.ignore);
      const tell = (text: string) =>
        toModel(Realtime.systemNote(text)).pipe(Effect.andThen(toModel(Realtime.createResponse)));
      // Built when sent: the tools and instructions change once the PIN is right.
      const configure = Effect.suspend(() =>
        toModel(
          Realtime.sessionUpdate({
            instructions: session.verified ? LINE_INSTRUCTIONS : PIN_INSTRUCTIONS,
            voice: settings.voice,
            tools: session.verified ? LINE_TOOLS : PIN_TOOLS,
          }),
        ),
      );
      let hangUpAfterSpeaking = false;

      const checkPin = Effect.fn("VoiceCalls.checkPin")(function* (digits: string) {
        const pin = yield* requireSettingsSecret(resolver, settings.pin).pipe(
          Effect.orElseSucceed(() => ""),
        );
        if (pin !== "" && sameSecret(digits.replace(/\D/g, ""), pin)) {
          session.verified = true;
          yield* configure;
          return { ok: true, next: "Tell the owner they are through and ask what they need." };
        }
        session.pinAttempts += 1;
        if (session.pinAttempts >= MAX_PIN_ATTEMPTS) {
          hangUpAfterSpeaking = true;
          return { ok: false, next: "Say goodbye. The call ends now." };
        }
        return { ok: false, next: "Ask them to try the PIN again." };
      });

      const runTool = Effect.fn("VoiceCalls.runTool")(function* (name: string, args: string) {
        const input = Option.getOrElse(
          decodeToolArguments(args || "{}"),
          (): Readonly<Record<string, unknown>> => ({}),
        );
        if (name === "check_pin") return yield* checkPin(String(input.digits ?? ""));
        // The model only has these tools after the PIN, but the server decides, not the model.
        if (!session.verified) return { error: "The PIN has not been checked yet." };
        if (name === "hang_up") {
          hangUpAfterSpeaking = true;
          return { ok: true };
        }
        if (settings.projectId === null) return { error: "No project is set for calls." };
        if (name === "get_status") return yield* getStatus(settings.projectId);
        if (name === "read_thread")
          return yield* readThread(settings.projectId, String(input.thread ?? ""));
        if (name === "send_to_coordinator")
          return yield* sendToCoordinator(session, settings.projectId, String(input.request ?? ""));
        return { error: `There is no ${name} tool.` };
      });

      const fromModel = Effect.fn("VoiceCalls.fromModel")(function* (data: string | Uint8Array) {
        const event = decodeRealtimeEvent(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        );
        if (event._tag === "None") return;
        const value = event.value;
        switch (value.type) {
          case "response.output_audio.delta":
            return yield* toPhone({ event: "media", media: { payload: value.delta } });
          case "input_audio_buffer.speech_started":
            // The model stops its own reply; Telnyx must also drop the audio it has queued.
            return yield* toPhone({ event: "clear" });
          case "response.function_call_arguments.done": {
            const output = yield* runTool(value.name, value.arguments).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("a voice call tool failed", { cause }).pipe(
                  Effect.as({ error: "That did not work. Try again in a moment." }),
                ),
              ),
            );
            yield* toModel(Realtime.toolOutput(value.call_id, output));
            return yield* toModel(Realtime.createResponse);
          }
          case "response.done":
            // A mark comes back once Telnyx has played everything queued before it.
            if (hangUpAfterSpeaking) yield* toPhone({ event: "mark", mark: { name: "hang-up" } });
            return;
          case "error":
            return yield* Effect.logWarning("voice model error", { message: value.error.message });
        }
      });

      const fromPhone = Effect.fn("VoiceCalls.fromPhone")(function* (data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const frame = decodeFrame(data);
        if (frame._tag === "None") return;
        const value = frame.value;
        switch (value.event) {
          case "start": {
            const first = session.callControlId === null;
            session.callControlId = value.start.call_control_id;
            if (!first) return;
            yield* configure;
            const reports = session.pending.splice(0);
            return yield* tell(
              session.direction === "outbound"
                ? `You called the owner. Pass this on briefly, then ask if there is anything else: ${reports.join(" ")}`
                : "The owner just called. Greet them and ask for their PIN.",
            );
          }
          case "media":
            if (value.media.track !== undefined && value.media.track !== "inbound") return;
            return yield* toModel(Realtime.appendAudio(value.media.payload));
          case "dtmf": {
            if (session.verified) return;
            if (value.dtmf.digit !== "#") {
              session.dtmf += value.dtmf.digit;
              return;
            }
            const result = yield* checkPin(session.dtmf);
            session.dtmf = "";
            return yield* tell(`The caller keyed in a PIN. ${result.next}`);
          }
          case "mark":
            if (value.mark.name === "hang-up") yield* hangup;
            return;
          case "stop":
            return yield* Effect.interrupt;
          default:
            return;
        }
      });

      session.notify = tell;
      const pump = Effect.fn("VoiceCalls.pump")(function* (
        source: Socket.Socket,
        handle: (data: string | Uint8Array) => Effect.Effect<void>,
      ) {
        const reader = yield* source.reader;
        return yield* Effect.forever(
          reader.pull.pipe(
            Effect.flatMap((frames) => Effect.forEach(frames, handle, { discard: true })),
          ),
        );
      });
      yield* Effect.raceFirst(pump(socket, fromPhone), pump(model, fromModel)).pipe(
        Effect.catchCause((cause) => Effect.logDebug("voice call ended", { cause })),
        Effect.ensuring(Effect.sync(() => (session.notify = null))),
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
    if (live?.notify)
      return yield* live.notify(`Report from the coordinator, pass on the gist: ${reply}`);
    if (live !== undefined) return void live.pending.push(reply);
    const wake = (yield* projections.getMessagesById(coordinatorThreadId, [userMessageId])).get(
      userMessageId,
    );
    const needsOwner = wake?.notification?.outcome !== "completed";
    if (settings.callMe === "off" || (settings.callMe === "needs-you" && !needsOwner)) return;
    if (settings.ownerNumber === "" || settings.telnyxNumber === "") return;
    yield* dialOwner(settings, [reply, "Anything else?"]);
  });

  // The coordinator answered something a call sent it; the caller hears it if still on the line.
  const deliverAnswer = Effect.fn("VoiceCalls.deliverAnswer")(function* (
    coordinatorThreadId: ThreadId,
    runId: RunId,
    userMessageId: MessageId,
    failed: boolean,
  ) {
    const session = [...sessions.values()].find((candidate) =>
      candidate.awaiting.has(userMessageId),
    );
    if (session === undefined) return;
    const request = session.awaiting.get(userMessageId)!;
    session.awaiting.delete(userMessageId);
    const reply = failed ? null : yield* replyOf(coordinatorThreadId, runId);
    const note = failed
      ? `The coordinator failed on "${request}". Tell the owner.`
      : `The coordinator answered "${request}". Pass on the gist: ${reply ?? "it finished without a reply."}`;
    if (session.notify) yield* session.notify(note);
    else session.pending.push(note);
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
    const hasOpenaiKey = yield* openaiKey.pipe(
      Effect.map((key) => key !== ""),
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
      ["openai-api-key", hasOpenaiKey],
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
      "This is a test call the owner asked for from Settings, to check that calls work.",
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
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type !== "run.updated") return Effect.void;
        const { id, status, userMessageId } = event.payload;
        if (status !== "completed" && status !== "failed") return Effect.void;
        return Effect.all([
          deliverAnswer(event.threadId, id, userMessageId, status === "failed"),
          status === "completed" ? deliverReport(event.threadId, id, userMessageId) : Effect.void,
        ]).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("passing coordinator news to the owner failed", { cause }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("voice call event stream failed", { cause }),
        ),
      ),
    );
  });

  return VoiceCalls.of({ start, webhook, acceptMedia, runMedia, status, callMe });
});

export const layer = Layer.effect(VoiceCalls, make);
