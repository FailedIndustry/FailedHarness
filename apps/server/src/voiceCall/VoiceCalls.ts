// @effect-diagnostics nodeBuiltinImport:off - constant-time PIN comparison needs node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  type OwnerNotifyChannel,
  type OwnerNotifyUrgency,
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCoordinator from "../project/ProjectCoordinator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  holdsCompletion,
  latestRun as readLatestRun,
  type LatestRun,
  stateOf,
} from "../project/threadState.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Live from "./live.ts";
import * as QuickAnswers from "./QuickAnswers.ts";
import {
  makeTelnyxClient,
  TelnyxCallPayload,
  TelnyxDeliveryPayload,
  TelnyxMediaFrame,
  TelnyxMessagePayload,
  TelnyxWebhook,
  verifyTelnyxSignature,
} from "./telnyx.ts";

/** Call Control and the Messaging Profile both post here; one URL serves calls and texts. */
export const VOICE_CALL_WEBHOOK_PATH = "/api/voice-calls/telnyx/webhook";
export const VOICE_CALL_MEDIA_PATH = "/api/voice-calls/telnyx/media";

const MAX_PIN_ATTEMPTS = 3;
const READ_THREAD_CHARS = 1_200;
// Telnyx joins up to ten segments into one text; longer is refused.
const MAX_TEXT_CHARS = 1_200;
const MAX_OPEN_NOTICES = 20;
// A confused or looping coordinator must not be able to ring or text the owner without end.
const REACH_WINDOW_MS = 60 * 60_000;
const REACH_LIMIT = { call: 3, text: 10 } as const;
const MAX_CALL_MS = 30 * 60_000;
// How long a goodbye may take to begin, how long without a word ends it, and the most it gets.
const GOODBYE_START_MS = 3_000;
const GOODBYE_QUIET_MS = 1_500;
const GOODBYE_GRACE_MS = 30_000;
const OPENING_CHARS = 4_000;
// An update this short is said as it arrives. A longer one is summed up from this much of it.
const SAY_NOW_CHARS = 500;
const SYNOPSIS_CHARS = 400;
// No 0/O or 1/I, so a ref typed back on a phone reads one way.
const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// `delivery_unconfirmed` is left out: the carrier gave no receipt, and the text may have arrived.
const UNDELIVERED = new Set(["sending_failed", "delivery_failed"]);

const VOICE_ROLE = `You are the owner's T3 Code phone line, over all their coding projects. They may be driving: speak plainly and briefly, one or two short sentences at a time, with no lists, links or code.`;

const VOICE_PIN_GATE = `This caller has not yet proved they are the owner. Ask for their PIN. They can say it, or key it in and press pound. When they say digits, delegate to the backend to check them. Until the backend says the PIN is right, talk about nothing else and delegate nothing else.`;

// The three policy headings are the ones GPT-Live is trained to read; keep their names.
const VOICE_POLICIES = `Backchannel policy: Use few backchannels. Stay quiet while the owner is speaking.

Interruption policy: When the owner interrupts, stop speaking right away, even in the middle of a sentence, and listen until they finish. Respond to what they said last. Do not resume an answer they replaced.

Delegation policy:
Backend tools:
- Questions: a fast assistant that answers from every project's threads, files and pull requests, usually within seconds.
- Handing over: sends the owner's words to a coordinator or to one thread, as new work, a decision or a change of plan.
- Threads: reads what a thread is waiting on, answers its question, or stops it.
- Updates: reads one waiting update.
- Texting the owner something that reads badly aloud, such as a link or a long summary.
- Ending the call.

Delegate to the backend when:
- The owner asks anything about their projects or work: where things stand, a thread, a file, a pull request, any lookup. You know none of it yourself.
- The owner hands over work or a decision, or wants a thread redirected, answered or stopped.
- The owner corrects or adds to something already handed over.
- The owner wants to hear an update, or wants something texted to them.
- The owner is done: say a short goodbye and delegate ending the call. Only the backend can end it.

Do not delegate when:
- The owner greets you, or asks you to repeat something you already said.
- You need a brief clarification, such as which project or thread they mean.

Delegate to the backend before giving any answer that depends on it. Do not guess while waiting; a few words such as "checking" are enough. Say what the backend returns as soon as it arrives, in a sentence or two. Never say that work is handed over, a thread stopped or a text sent until the backend says so.

Updates: replies to handed-over work, the rest of a slow answer and notices from the coordinators reach you while the call goes on. The owner comes first: never cut in with one, and answer what they just said before anything else. Then tell them. A short update you are given whole: say what it answers and what it says, in a sentence or two, without asking whether they want to hear it. A long one you are given the start of: say what it answers and its gist, say there is more, and offer to read the rest or text it. Never read out a notice's code. Delegate to read a long update in full when the owner asks for it.`;

/** Fixed for the whole call, so an incoming call's covers both sides of the PIN. */
const voiceInstructions = (verified: boolean) =>
  [VOICE_ROLE, ...(verified ? [] : [VOICE_PIN_GATE]), VOICE_POLICIES].join("\n\n");

const PIN_BACKEND_INSTRUCTIONS = `You work behind the owner's T3 Code phone line. A voice assistant is asking the caller for their PIN and hands you what they said. Call check_pin with only the digits, then return whether the PIN was right and what the tool says to do next. If the caller said no digits, return that the PIN is still needed. Do nothing else.`;

const LINE_BACKEND_INSTRUCTIONS = `You work behind the owner's T3 Code phone line. A voice assistant talks with the owner and hands you whatever needs a tool. You see their conversation as a transcript, which can contain mistakes, unfinished phrases and later corrections: go by the latest. Use the tools, then return what the voice assistant should say, in a sentence or two of plain speech: the facts, what happened, or the next question for the owner. No lists, links or code. If you cannot tell what the owner wants, return a short question for them instead of guessing.
Every question goes to ask: where things stand, what is going on with a thread or project, what a file or pull request says, any lookup. Return its answer. If it is still working, return what it has so far and that the rest will follow. If it says the question needs real work, return that, so the owner can be offered a handover.
You and ask do not do the work. send_message is only for handing over work or a decision: new work, a change of plan, or something that needs a coordinator's judgement. Call it with the owner's words and return that it is on its way. With no project it goes to the top coordinator, which routes it; "tell GlutWorks to …" goes to that project's coordinator, with project set. To redirect one thread, send_message to it; to stop it, stop_thread. Replies arrive later as updates. Report something as sent, stopped or answered only after its tool says so.
Replies, the rest of an answer and notices from the coordinators arrive as updates. The voice assistant tells the owner a short one as it arrives, and you are told what it said. A long one waits in a queue after the owner hears its gist. take_update reads one queued update in full and takes it off the queue. Call it when the owner asks for the rest of an update. Return what it says, saying what it answers, then what is still waiting.
To answer a thread's question, read_thread shows what it asks; answer with answer_question. Approvals need the app.
When a tool says a name could mean several projects or threads, return a question asking the owner which one.
Send anything that reads badly aloud, such as a link or a long summary, with text_me.
When the owner is done, call hang_up. The voice assistant has already said goodbye, so return nothing more to say.`;

const PIN_TOOLS: ReadonlyArray<Live.BackendTool> = [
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

const threadName = { type: "string", description: "The thread's title, or part of it." };
const projectName = {
  type: "string",
  description: "The project's name, or part of it. Omit to look across every project.",
};
const oneThread = {
  type: "object",
  properties: { thread: threadName, project: projectName },
  required: ["thread"],
  additionalProperties: false,
};

const LINE_TOOLS: ReadonlyArray<Live.BackendTool> = [
  {
    name: "ask",
    description:
      "The default for anything the owner asks: status, what is going on with a thread or project, what a file or pull request says, any lookup. A fast assistant answers from every project's threads and files, usually within seconds. It never starts work.",
    parameters: {
      type: "object",
      properties: { question: { type: "string", description: "The owner's question." } },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "read_thread",
    description:
      "What one thread is waiting on, such as a question to answer with answer_question, and its last message.",
    parameters: oneThread,
  },
  {
    name: "send_message",
    description:
      "Hand work or a decision to a coordinator, or send the owner's words to one thread. Not for questions: use ask. Returns at once; the reply arrives later.",
    parameters: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "A thread's title, or part of it. Omit for a coordinator.",
        },
        project: {
          type: "string",
          description:
            "The project's name, or part of it. With no thread, its coordinator. Omit both for the top coordinator. Omit both for anything about T3 Code itself, such as this phone line, its texts, status reports or coordinators, even when it names a project or its threads.",
        },
        text: { type: "string", description: "The owner's words." },
        replyTo: {
          type: "string",
          description:
            "The ref of a notice the owner is answering. Sends to whoever sent the notice.",
        },
        mode: {
          type: "string",
          enum: ["queue", "steer", "interrupt"],
          description:
            "queue (default): after its current work. steer: into its running turn. interrupt: stop that turn and do this instead.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "answer_question",
    description: "Answer the question a thread waits on: one answer per part, in order.",
    parameters: {
      type: "object",
      properties: {
        thread: threadName,
        project: projectName,
        answers: { type: "array", items: { type: "string" } },
      },
      required: ["thread", "answers"],
      additionalProperties: false,
    },
  },
  {
    name: "stop_thread",
    description: "Stop a thread's running turn.",
    parameters: oneThread,
  },
  {
    name: "take_update",
    description:
      "Read one waiting update and take it off the queue, to tell the owner now. Omit id for the oldest.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The update's id, such as U2." } },
      additionalProperties: false,
    },
  },
  {
    name: "text_me",
    description: "Text the owner something that reads badly aloud: a link, a PR URL, a summary.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "hang_up",
    description: "End the call. It ends once the voice assistant has said its goodbye.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
];

// What a call opens with, most pressing first; idle and stopped threads are not news.
const RECAP_STATES = [
  ["waiting for the owner", "Waiting for the owner"],
  ["failed", "Failed"],
  ["done", "Finished"],
  ["working", "Still working"],
] as const;
const RECAP_THREADS = 4;
const PIN_BACKEND: Live.Backend = { instructions: PIN_BACKEND_INSTRUCTIONS, tools: PIN_TOOLS };
const LINE_BACKEND: Live.Backend = { instructions: LINE_BACKEND_INSTRUCTIONS, tools: LINE_TOOLS };

const SEND_MODES = { queue: "queue", steer: "steer", interrupt: "restart" } as const;
const URGENCY_CHANNEL = { urgent: "call", normal: "text", low: "app" } as const;
const CHANNEL_RANK = { app: 0, text: 1, call: 2 } as const;

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** A few of the request's words, so a late reply says what it answers. */
const shortRequest = (text: string) => {
  const words = text.trim().split(/\s+/);
  return words.length <= 8 ? words.join(" ") : `${words.slice(0, 8).join(" ")}…`;
};

const minutesOf = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours * 60 + minutes;
};

/** Whether `now`, in minutes since the host's midnight, is in quiet hours, which may span midnight. */
const inQuietHours = (settings: VoiceCallSettings, now: number) => {
  if (settings.quietHoursStart === "" || settings.quietHoursEnd === "") return false;
  const start = minutesOf(settings.quietHoursStart);
  const end = minutesOf(settings.quietHoursEnd);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
};

/** The channel an urgency asks for, lowered by quiet hours and then by the owner's ceiling. */
export const channelFor = (
  urgency: OwnerNotifyUrgency,
  settings: VoiceCallSettings,
  now: number,
): "call" | "text" | "app" => {
  const wanted = URGENCY_CHANNEL[urgency];
  const allowed = wanted === "call" && inQuietHours(settings, now) ? "text" : wanted;
  return CHANNEL_RANK[allowed] <= CHANNEL_RANK[settings.notifyCeiling]
    ? allowed
    : settings.notifyCeiling;
};

type Headers = Readonly<Record<string, string | undefined>>;

interface CallSession {
  readonly token: string;
  readonly streamUrl: string;
  readonly direction: "inbound" | "outbound";
  callControlId: string | null;
  verified: boolean;
  answered: boolean;
  pinAttempts: number;
  dtmf: string;
  /** Why the server placed this call, said as soon as the owner picks up. */
  readonly pending: Array<string>;
  /** What the backend model needs to act on the owner's answer to that. */
  readonly briefing: Array<string>;
  /** What waits for the owner to hear, oldest first. Each is read when the owner wants it. */
  readonly updates: Array<CallUpdate>;
  updatesQueued: number;
  /** Texted too when this outgoing call reaches voicemail, or instead when it reaches nobody. */
  fallbackText: string | null;
  /** Has the voice model pass an update on; null while no model is listening. */
  announce: ((update: CallUpdate) => Effect.Effect<void>) | null;
}

/** Why the server rings the owner: what the voice says, and what the backend model is told. */
interface CallReason {
  readonly say: ReadonlyArray<string>;
  readonly briefing: ReadonlyArray<string>;
}

/**
 * Something for the owner that arrived during a call. It never cuts in. A short one is said in the
 * voice's next turn; a long one is summed up, and waits to be read in full or texted.
 */
interface CallUpdate {
  readonly id: string;
  readonly title: string;
  /** What the owner should hear, and what is texted when the call ends first. */
  readonly text: string;
  /** What is said aloud, when the text carries something that is not, such as a notice's code. */
  readonly said?: string;
  /** How it should be passed on. */
  readonly next: string;
}

const waitingList = (updates: ReadonlyArray<CallUpdate>) =>
  updates.map((update) => `[${update.id}] ${update.title}`).join("; ");

/** Who the owner's words go to: a thread by name or id, or a coordinator. */
type Recipient =
  | { readonly kind: "thread"; readonly name: string; readonly project: string | undefined }
  | { readonly kind: "thread-id"; readonly threadId: ThreadId }
  | { readonly kind: "coordinator"; readonly project: string | undefined };

/** A message the owner sent by call or text, whose run's ending they hear back about. */
interface AwaitedReply {
  readonly request: string;
  readonly threadTitle: string | null;
  readonly via: CallSession | "text";
}

export class VoiceCalls extends Context.Service<
  VoiceCalls,
  {
    /** Passes on replies to what the owner asked by phone, and says when the coordinator fails. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Acts on a signed Call Control or Messaging webhook and returns the HTTP status to answer with. */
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
    /**
     * Reaches the owner by the channel `urgency` asks for, within their ceiling and quiet hours:
     * on the call they are on, by a call that falls back to a text, by a text, or not at all.
     */
    readonly notifyOwner: (input: {
      readonly message: string;
      readonly urgency: OwnerNotifyUrgency;
      /** The thread the owner's reply goes back to; without one, the top coordinator. */
      readonly senderThreadId?: ThreadId | undefined;
    }) => Effect.Effect<
      {
        readonly channel: OwnerNotifyChannel;
        readonly ref: string;
        /** Why it went by a quieter channel than asked, when an hourly limit was reached. */
        readonly downgraded?: string;
      },
      VoiceCallError
    >;
  }
>()("t3/voiceCall/VoiceCalls") {}

const decodeWebhook = Schema.decodeUnknownOption(Schema.fromJsonString(TelnyxWebhook));
const decodeCall = Schema.decodeUnknownOption(TelnyxCallPayload);
const decodeText = Schema.decodeUnknownOption(TelnyxMessagePayload);
const decodeDelivery = Schema.decodeUnknownOption(TelnyxDeliveryPayload);
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(TelnyxMediaFrame));
const decodeToolArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeLiveEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Live.LiveServerEvent));

const sameSecret = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

const toVoiceCallError = (error: { readonly message: string }) =>
  new VoiceCallError({ message: error.message });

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
  const projects = yield* ProjectService.ProjectService;
  const connector = yield* Live.LiveConnector;
  const quick = yield* QuickAnswers.QuickAnswers;
  const sessions = new Map<string, CallSession>();
  /** By `threadId:runId`, the run a message the owner sent went into. */
  const awaiting = new Map<string, AwaitedReply>();
  /** Notices that reached the owner and have no reply yet, oldest first. */
  const notices: Array<{
    readonly ref: string;
    readonly message: string;
    readonly from: ThreadId | undefined;
  }> = [];
  /** When the server rang or texted the owner on its own, within the last hour. */
  const reached = { call: [] as Array<number>, text: [] as Array<number> };

  const newRef = random
    .randomBytes(4)
    .pipe(
      Effect.map((bytes) =>
        [...bytes].map((byte) => REF_ALPHABET[byte % REF_ALPHABET.length]).join(""),
      ),
    );
  /** Claims one of the hour's calls or texts, or says the limit is reached. */
  const takeReach = Effect.fn("VoiceCalls.takeReach")(function* (channel: "call" | "text") {
    const now = yield* Clock.currentTimeMillis;
    const times = reached[channel];
    while (times.length > 0 && times[0]! <= now - REACH_WINDOW_MS) times.shift();
    if (times.length >= REACH_LIMIT[channel]) return false;
    times.push(now);
    return true;
  });
  const overLimit = (channel: "call" | "text") =>
    `The owner was already ${channel === "call" ? "called" : "texted"} ${REACH_LIMIT[channel]} times in the last hour, so this went ${channel === "call" ? "by text" : "to the app only"}.`;

  const remember = (ref: string, message: string, from: ThreadId | undefined) => {
    notices.push({ ref, message, from });
    if (notices.length > MAX_OPEN_NOTICES) notices.shift();
  };
  /**
   * Pairs the owner's reply with the notice it answers: the one whose ref it names, else the
   * latest. It goes to whoever sent the notice, which gets both and decides what it means; words
   * that answer no notice go to the top coordinator.
   */
  const pairReply = (
    reply: string,
    ref?: string,
  ): { readonly text: string; readonly to: Recipient } => {
    const top = { kind: "coordinator", project: undefined } as const;
    const mentions = (notice: { readonly ref: string }) =>
      new RegExp(`\\b${notice.ref}\\b`, "i").test(reply);
    const notice =
      ref === undefined
        ? (notices.findLast(mentions) ?? notices.at(-1))
        : notices.find((candidate) => candidate.ref === ref.trim().toUpperCase());
    if (notice === undefined) return { text: reply, to: top };
    notices.splice(notices.indexOf(notice), 1);
    const words = reply.replace(new RegExp(`\\[?\\b${notice.ref}\\b\\]?:?`, "i"), "").trim();
    return {
      text: `Owner replied to ${notice.ref} "${notice.message}": ${words}`,
      to: notice.from === undefined ? top : { kind: "thread-id", threadId: notice.from },
    };
  };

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
    reason: CallReason,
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
      answered: direction === "inbound",
      pinAttempts: 0,
      dtmf: "",
      pending: [...reason.say],
      briefing: [...reason.briefing],
      updates: [],
      updatesQueued: 0,
      fallbackText: null,
      announce: null,
    };
    sessions.set(token, session);
    return { session, origin };
  });

  const closeSession = (session: CallSession) => {
    sessions.delete(session.token);
    for (const [key, reply] of awaiting) if (reply.via === session) awaiting.delete(key);
  };

  const clientState = (token: string) => Buffer.from(token).toString("base64");
  const tokenOf = (state: string | null | undefined) =>
    state ? Buffer.from(state, "base64").toString("utf8") : undefined;

  const liveCall = () =>
    [...sessions.values()].find((session) => session.verified && session.announce !== null);

  /** Queues an update on a call the owner is on. False when the call is over. */
  const queueUpdate = (session: CallSession, update: Omit<CallUpdate, "id">) =>
    Effect.suspend(() => {
      if (session.announce === null) return Effect.succeed(false);
      session.updatesQueued += 1;
      const queued = { id: `U${session.updatesQueued}`, ...update };
      session.updates.push(queued);
      return session.announce(queued).pipe(Effect.as(true));
    });

  const sendText = Effect.fn("VoiceCalls.sendText")(function* (
    settings: VoiceCallSettings,
    text: string,
  ) {
    if (settings.telnyxNumber === "" || settings.ownerNumber === "")
      return yield* new VoiceCallError({ message: "Texts need the Telnyx number and yours." });
    const client = yield* telnyx(settings);
    yield* client.text({
      from: settings.telnyxNumber,
      to: settings.ownerNumber,
      text: clip(text, MAX_TEXT_CHARS),
    });
  });

  /** A thread's last words in a run. */
  const replyOf = Effect.fn("VoiceCalls.replyOf")(function* (threadId: ThreadId, runId: RunId) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [runId],
      messageRoles: ["assistant"],
    });
    return messages.findLast((message) => message.text.trim() !== "")?.text ?? null;
  });

  /** Why a run failed, as its error says it, such as a missing workspace folder. */
  const failureOf = Effect.fn("VoiceCalls.failureOf")(function* (threadId: ThreadId, runId: RunId) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["error"],
    });
    const last = turnItems.toSorted((a, b) => a.ordinal - b.ordinal).at(-1);
    return last?.type === "error" ? last.failure.message : "It recorded no reason.";
  });

  const latestRun = (threadId: ThreadId) => readLatestRun(projections, threadId);

  const findThread = (name: string, project: string) =>
    coordinators
      .findThread({ name, project: project.trim() === "" ? undefined : project })
      .pipe(Effect.result);

  /** What a waiting thread asks the owner, as the app shows it. */
  const waitingOn = Effect.fn("VoiceCalls.waitingOn")(function* (
    threadId: ThreadId,
    requests: LatestRun["requests"],
  ) {
    const request = requests[0];
    if (request === undefined) return null;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [request.id],
    });
    for (const item of turnItems) {
      if (item.type === "user_input_request")
        return `A question: ${item.questions.map((question) => question.question).join(" ")}`;
      if (item.type === "approval_request")
        return `An approval, in the app only: ${item.prompt ?? item.title ?? item.requestKind}${item.reason ? `, because ${item.reason}` : ""}`;
    }
    return `A ${request.kind} request.`;
  });

  const activityOf = Effect.fn("VoiceCalls.activityOf")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemStatuses: ["running"],
    });
    const item = turnItems.toSorted((a, b) => b.ordinal - a.ordinal)[0];
    if (item === undefined) return null;
    return item.title ?? (item.type === "command_execution" ? item.input : item.type);
  });

  const readThread = Effect.fn("VoiceCalls.readThread")(function* (name: string, project: string) {
    const found = yield* findThread(name, project);
    if (found._tag === "Failure") return { error: found.failure.message };
    const thread = found.success;
    const latest = yield* latestRun(thread.id);
    const { run } = latest;
    const state = stateOf(latest, holdsCompletion(yield* threads.getThreadShell(thread.id)));
    const reply = run === undefined ? null : yield* replyOf(thread.id, run.id);
    const now = yield* Clock.currentTimeMillis;
    return {
      title: thread.title,
      state,
      minutesSinceChange: Math.max(
        0,
        Math.round((now - DateTime.toEpochMillis(thread.updatedAt)) / 60_000),
      ),
      ...(state === "waiting for the owner"
        ? { waitingOn: yield* waitingOn(thread.id, latest.requests) }
        : {}),
      ...(state === "working" && run !== undefined
        ? { doing: yield* activityOf(thread.id, run.id) }
        : {}),
      ...(state === "failed" && run !== undefined
        ? { failure: yield* failureOf(thread.id, run.id) }
        : {}),
      lastMessage:
        reply === null ? "It has not said anything yet." : clip(reply, READ_THREAD_CHARS),
    };
  });

  /** Where the owner's work stands, for the voice model to sum up when a call starts. */
  const recap = coordinators.status.pipe(
    Effect.map(({ projects }) => {
      const all = projects.flatMap(({ project, threads: listed }) =>
        listed.map((thread) => ({ state: thread.state, name: `"${thread.title}" in ${project}` })),
      );
      return RECAP_STATES.flatMap(([state, label]) => {
        const names = all.filter((thread) => thread.state === state).map((thread) => thread.name);
        if (names.length === 0) return [];
        const more = names.length - RECAP_THREADS;
        return [
          `${label}: ${names.slice(0, RECAP_THREADS).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
        ];
      }).join(" ");
    }),
    // The owner still gets through when the status cannot be read.
    Effect.catchCause((cause) =>
      Effect.logWarning("reading the status for a call's recap failed", { cause }).pipe(
        Effect.as(""),
      ),
    ),
    Effect.withSpan("VoiceCalls.recap"),
  );

  /** Sends to a thread as the app's composer would: the owner's words, or the server's own. */
  const sendToThread = Effect.fn("VoiceCalls.sendToThread")(function* (input: {
    readonly to: Exclude<Recipient, { readonly kind: "coordinator" }>;
    readonly text: string;
    readonly mode: (typeof SEND_MODES)[keyof typeof SEND_MODES];
    readonly id: string;
    readonly createdBy: "user" | "system";
  }) {
    const found =
      input.to.kind === "thread"
        ? yield* findThread(input.to.name, input.to.project ?? "")
        : yield* threads
            .getThreadShell(input.to.threadId)
            .pipe(
              Effect.map((shell) =>
                shell === null
                  ? Result.fail({ message: "That thread no longer exists." })
                  : Result.succeed(shell),
              ),
            );
    if (found._tag === "Failure") return yield* Effect.fail(found.failure);
    const thread = found.success;
    const sent = yield* threads.sendToThread({
      projectId: thread.projectId,
      commandId: CommandId.make(input.id),
      threadId: thread.id,
      messageId: MessageId.make(input.id),
      text: input.text,
      attachments: [],
      mode: input.mode,
      createdBy: input.createdBy,
      creationSource: "server",
    });
    return {
      threadId: thread.id,
      runId: sent.run.id,
      title: thread.coordinator === true ? null : thread.title,
      delivery: sent.delivery,
    };
  });

  /** Sends the owner's words as the owner; the reply comes back by `via`. */
  const sendMessage = Effect.fn("VoiceCalls.sendMessage")(function* (input: {
    readonly to: Recipient;
    readonly text: string;
    readonly mode: keyof typeof SEND_MODES;
    readonly via: AwaitedReply["via"];
    /** Makes a retried delivery, such as a text Telnyx sends twice, one message. */
    readonly id?: string;
  }) {
    const id = input.id ?? `voice-call:${yield* random.uuidV4()}`;
    const mode = SEND_MODES[input.mode];
    const to = input.to;
    const delivered =
      to.kind === "coordinator"
        ? coordinators
            .message({
              project: to.project,
              text: input.text,
              mode,
              createdBy: "user",
              creationSource: "server",
              id,
            })
            .pipe(
              Effect.map((result) => ({
                threadId: result.threadId,
                runId: result.run.id,
                title: to.project === undefined ? null : `${result.project} coordinator`,
                delivery: result.delivery,
              })),
            )
        : sendToThread({ to, text: input.text, mode, id, createdBy: "user" });
    const sent = yield* delivered.pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      // A mode this thread or its provider cannot take is the caller's to hear, not a crash.
      Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
    );
    if (!sent.ok) return { error: sent.error };
    awaiting.set(`${sent.result.threadId}:${sent.result.runId}`, {
      request: input.text,
      threadTitle: sent.result.title,
      via: input.via,
    });
    return { messageId: MessageId.make(id), delivery: sent.result.delivery };
  });

  const answerQuestion = Effect.fn("VoiceCalls.answerQuestion")(function* (
    name: string,
    project: string,
    answers: ReadonlyArray<string>,
  ) {
    const found = yield* findThread(name, project);
    if (found._tag === "Failure") return { error: found.failure.message };
    const thread = found.success;
    const { requests } = yield* latestRun(thread.id);
    const request = requests.find((candidate) => candidate.kind === "user_input");
    if (request === undefined) return { error: `"${thread.title}" has no question waiting.` };
    const { turnItems } = yield* projections.getThreadRecords(thread.id, ["turnItems"], {
      turnItemRequestIds: [request.id],
    });
    const item = turnItems.find((candidate) => candidate.type === "user_input_request");
    if (item?.type !== "user_input_request") return { error: "That question can't be read." };
    if (answers.length < item.questions.length)
      return {
        error: `It asks ${item.questions.length} things: ${item.questions.map((question) => question.question).join(" ")}`,
      };
    const byQuestion = Object.fromEntries(
      item.questions.map((question, index) => {
        const spoken = answers[index]!.trim();
        const option = question.options.find(
          (candidate) => candidate.label.toLowerCase() === spoken.toLowerCase(),
        );
        return [question.id, option?.value ?? option?.label ?? spoken];
      }),
    );
    yield* threads.dispatch({
      type: "runtime-request.respond",
      threadId: thread.id,
      commandId: CommandId.make(`voice-call:${yield* random.uuidV4()}`),
      requestId: request.id,
      answers: byQuestion,
    });
    return { answered: true };
  });

  const stopThread = Effect.fn("VoiceCalls.stopThread")(function* (name: string, project: string) {
    const found = yield* findThread(name, project);
    if (found._tag === "Failure") return { error: found.failure.message };
    const thread = found.success;
    const result = yield* threads.interruptThread({
      projectId: thread.projectId,
      commandId: CommandId.make(`voice-call:${yield* random.uuidV4()}`),
      threadId: thread.id,
      reason: "The owner stopped it by phone.",
    });
    return result.type === "interrupt_requested"
      ? { stopping: true }
      : { error: `"${thread.title}" is not running.` };
  });

  const dialOwner = Effect.fn("VoiceCalls.dialOwner")(function* (
    settings: VoiceCallSettings,
    reason: CallReason,
    fallbackText: string | null = null,
  ) {
    const opened = yield* openSession(settings, "outbound", reason);
    if (opened === null) return false;
    opened.session.fallbackText = fallbackText;
    const client = yield* telnyx(settings);
    yield* client
      .dial({
        connectionId: settings.telnyxConnectionId,
        from: settings.telnyxNumber,
        to: settings.ownerNumber,
        streamUrl: opened.session.streamUrl,
        webhookUrl: `${opened.origin}${VOICE_CALL_WEBHOOK_PATH}`,
        clientState: clientState(opened.session.token),
        detectMachine: fallbackText !== null,
      })
      .pipe(Effect.tapError(() => Effect.sync(() => closeSession(opened.session))));
    return true;
  });

  /** A call that reached voicemail or nobody leaves its notice as a text, once. */
  const textFallback = Effect.fn("VoiceCalls.textFallback")(function* (
    settings: VoiceCallSettings,
    session: CallSession,
  ) {
    const text = session.fallbackText;
    session.fallbackText = null;
    if (text !== null && (yield* takeReach("text"))) yield* sendText(settings, text);
  });

  const receiveText = Effect.fn("VoiceCalls.receiveText")(function* (
    settings: VoiceCallSettings,
    payload: unknown,
  ) {
    const message = decodeText(payload);
    if (message._tag === "None") return;
    // A text cannot carry a PIN, so it is only ever words for a coordinator, never an approval.
    if (message.value.from.phone_number !== settings.ownerNumber) return;
    const text = message.value.text?.trim() ?? "";
    if (text === "") return;
    const paired = pairReply(text);
    const sent = yield* sendMessage({
      to: paired.to,
      text: paired.text,
      mode: "queue",
      via: "text",
      ...(message.value.id === undefined ? {} : { id: `voice-text:${message.value.id}` }),
    });
    if ("error" in sent) yield* sendText(settings, `Could not pass that on: ${sent.error}`);
  });

  /**
   * A text the carrier refused goes back to whoever sent it, so nobody takes it as read. The
   * notice is forgotten too, or the owner's next reply would be paired with words they never saw.
   */
  const reportUndelivered = Effect.fn("VoiceCalls.reportUndelivered")(function* (payload: unknown) {
    const report = decodeDelivery(payload);
    if (report._tag === "None") return;
    if (!report.value.to.some((recipient) => UNDELIVERED.has(recipient.status ?? ""))) return;
    const text = report.value.text ?? "";
    const error = report.value.errors?.[0];
    const reason =
      error === undefined
        ? ""
        : ` Telnyx says: ${[error.title, error.code].filter((part) => part !== undefined).join(", code ")}.`;
    yield* Effect.logWarning("a text to the owner was not delivered", { reason });
    const notice = notices.find((candidate) => text.startsWith(`[${candidate.ref}]`));
    if (notice !== undefined) notices.splice(notices.indexOf(notice), 1);
    const what =
      notice === undefined
        ? `The text to the owner "${shortRequest(text)}"`
        : `The text to the owner for notice ${notice.ref} "${notice.message}"`;
    const message = {
      text: `${what} was not delivered, so they have not seen it.${reason} Another text is likely to fail the same way.`,
      mode: SEND_MODES.queue,
      id: `voice-text-undelivered:${report.value.id ?? (yield* random.uuidV4())}`,
    };
    yield* notice?.from === undefined
      ? coordinators.message({
          ...message,
          project: undefined,
          createdBy: "system",
          creationSource: "server",
        })
      : sendToThread({
          ...message,
          to: { kind: "thread-id", threadId: notice.from },
          createdBy: "system",
        });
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
      const { event_type: type, payload: rawPayload } = event.value.data;
      if (type === "message.received") {
        yield* receiveText(settings, rawPayload);
        return 200;
      }
      if (type === "message.finalized") {
        yield* reportUndelivered(rawPayload);
        return 200;
      }
      const call = decodeCall(rawPayload);
      if (call._tag === "None") return 200;
      const payload = call.value;
      if (type === "call.initiated" && payload.direction === "incoming") {
        const client = yield* telnyx(settings);
        // Caller ID can be spoofed, so a PIN is required too; without one, nobody is answered.
        const pin = yield* requireSettingsSecret(resolver, settings.pin);
        if (payload.from !== settings.ownerNumber || pin === "") {
          yield* client.hangup(payload.call_control_id);
          return 200;
        }
        const opened = yield* openSession(settings, "inbound", { say: [], briefing: [] });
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
      const token = tokenOf(payload.client_state);
      const session = token === undefined ? undefined : sessions.get(token);
      if (session === undefined) return 200;
      if (type === "call.answered") session.answered = true;
      // Telnyx sometimes hears the owner as a machine, so the call goes on and the text goes too.
      if (type === "call.machine.detection.ended" && payload.result === "machine")
        yield* textFallback(settings, session);
      if (type === "call.hangup") {
        // The only record of why a call dropped: the media socket just stops.
        yield* Effect.logInfo("voice call hung up", {
          cause: payload.hangup_cause,
          source: payload.hangup_source,
        });
        yield* Effect.annotateCurrentSpan({
          "voice_call.hangup_cause": payload.hangup_cause ?? "unknown",
          "voice_call.hangup_source": payload.hangup_source ?? "unknown",
        });
        closeSession(session);
        if (!session.answered) yield* textFallback(settings, session);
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
      const scope = yield* Effect.scope;
      /** Until the model accepts the session it refuses everything else, audio included. */
      let started = false;
      let toolsRunning = 0;
      /** While the call is ending, when to stop waiting for the goodbye. */
      let goodbyeBy: number | null = null;
      // The model takes its own turns: what it is told to say, it says once the owner is not.
      const tell = (text: string) => toModel(Live.say(text));
      // The model never says when it has finished speaking, so a goodbye is over once its words
      // stop arriving. The mark comes back when Telnyx has played what it was sent before it.
      const hangUpAfterSpeaking = Effect.gen(function* () {
        if (goodbyeBy !== null) return;
        const asked = yield* Clock.currentTimeMillis;
        goodbyeBy = asked + GOODBYE_START_MS;
        yield* Effect.gen(function* () {
          while (true) {
            const now = yield* Clock.currentTimeMillis;
            const until = Math.min(goodbyeBy ?? now, asked + GOODBYE_GRACE_MS);
            if (until <= now) break;
            yield* Effect.sleep(until - now);
          }
          yield* toPhone({ event: "mark", mark: { name: "hang-up" } });
          // A mark that never comes back must not leave the call up.
          yield* Effect.sleep(GOODBYE_GRACE_MS);
          yield* hangup;
        }).pipe(Effect.forkIn(scope));
      });

      const checkPin = Effect.fn("VoiceCalls.checkPin")(function* (digits: string) {
        const pin = yield* requireSettingsSecret(resolver, settings.pin).pipe(
          Effect.orElseSucceed(() => ""),
        );
        if (pin !== "" && sameSecret(digits.replace(/\D/g, ""), pin)) {
          session.verified = true;
          // The backend model gets the line's tools only now; the server refuses them until then.
          yield* toModel(Live.backendUpdate(LINE_BACKEND));
          yield* Effect.forkDetach(quick.warm);
          const standing = yield* recap;
          return {
            ok: true,
            next:
              standing === ""
                ? "Tell the owner they are through and ask what they need."
                : `Tell the owner they are through. Then say where things stand in one or two short sentences, what needs them first, and ask what they need. ${standing}`,
          };
        }
        session.pinAttempts += 1;
        if (session.pinAttempts >= MAX_PIN_ATTEMPTS) {
          yield* hangUpAfterSpeaking;
          return { ok: false, next: "Say goodbye. The call ends now." };
        }
        return { ok: false, next: "Ask them to try the PIN again." };
      });

      // A late answer is spoken if the owner is still on the line, else texted.
      const passOnLate = Effect.fn("VoiceCalls.passOnLate")(function* (
        question: string,
        late: QuickAnswers.LateAnswer,
      ) {
        const asked = `"${shortRequest(question)}"`;
        const update =
          "answer" in late
            ? {
                title: `The rest of the answer to ${asked}`,
                text: late.answer,
                next: "Pass on the answer, saying what it answers.",
              }
            : {
                title: `The answer to ${asked} failed`,
                text: `About ${asked}, it failed: ${late.failed}`,
                next: "Tell the owner and offer to hand the question to the coordinator.",
              };
        if (!(yield* queueUpdate(session, update))) yield* sendText(settings, update.text);
      });

      const takeUpdate = (id: string) => {
        const wanted = id.trim().toUpperCase();
        const index =
          wanted === "" ? 0 : session.updates.findIndex((update) => update.id === wanted);
        const update = session.updates[index];
        if (update === undefined)
          return session.updates.length === 0
            ? { error: "Nothing is waiting." }
            : { error: `There is no ${id}.`, waiting: waitingList(session.updates) };
        session.updates.splice(index, 1);
        return {
          title: update.title,
          update: update.text,
          next: update.next,
          stillWaiting: session.updates.length === 0 ? "nothing" : waitingList(session.updates),
        };
      };

      const askQuick = Effect.fn("VoiceCalls.askQuick")(function* (question: string) {
        if (question.trim() === "") return { error: "There is no question to ask." };
        const result = yield* quick.ask(question.trim());
        if (result.status === "failed") return { error: result.error };
        const note = result.note === undefined ? {} : { note: result.note };
        if (result.status === "answered") return { answer: result.answer, ...note };
        yield* Effect.forkDetach(
          result.landed.pipe(
            Effect.flatMap((late) => passOnLate(question, late)),
            Effect.catchCause((cause) =>
              Effect.logWarning("passing on a late quick answer failed", { cause }),
            ),
          ),
        );
        return {
          stillWorking: true,
          ...(result.partial === null ? {} : { soFar: result.partial }),
          ...note,
          next: "Say what it has so far, if anything, and that the full answer will follow.",
        };
      });

      const runTool = Effect.fn("VoiceCalls.runTool")(function* (name: string, args: string) {
        const input = Option.getOrElse(
          decodeToolArguments(args || "{}"),
          (): Readonly<Record<string, unknown>> => ({}),
        );
        const text = (key: string) => (typeof input[key] === "string" ? input[key] : "");
        if (name === "check_pin") return yield* checkPin(text("digits"));
        // The backend model only has these tools after the PIN, but the server decides, not it.
        if (!session.verified) return { error: "The PIN has not been checked yet." };
        if (name === "hang_up") {
          yield* hangUpAfterSpeaking;
          return { ok: true, next: "The call is ending. Return nothing more to say." };
        }
        if (name === "text_me") {
          if (text("text").trim() === "") return { error: "There is nothing to text." };
          yield* sendText(settings, text("text"));
          return { sent: true };
        }
        switch (name) {
          case "take_update":
            return takeUpdate(text("id"));
          case "ask":
            return yield* askQuick(text("question"));
          case "read_thread":
            return yield* readThread(text("thread"), text("project"));
          case "send_message": {
            const mode = text("mode");
            const replyTo = text("replyTo");
            const thread = text("to").trim();
            const project = text("project").trim() === "" ? undefined : text("project");
            const paired =
              replyTo === ""
                ? {
                    text: text("text"),
                    to:
                      thread === "" || thread.toLowerCase() === "coordinator"
                        ? ({ kind: "coordinator", project } as const)
                        : ({ kind: "thread", name: thread, project } as const),
                  }
                : pairReply(text("text"), replyTo);
            return yield* sendMessage({
              to: paired.to,
              text: paired.text,
              mode: mode === "steer" || mode === "interrupt" ? mode : "queue",
              via: session,
            });
          }
          case "answer_question":
            return yield* answerQuestion(
              text("thread"),
              text("project"),
              Array.isArray(input.answers) ? input.answers.map(String) : [],
            );
          case "stop_thread":
            return yield* stopThread(text("thread"), text("project"));
        }
        return { error: `There is no ${name} tool.` };
      });

      // A result the owner asked for should reach them, not a question about whether they want
      // it. The backend model is told too: it reads a long one in full, and sends on any answer.
      const announce = (update: CallUpdate) => {
        const said = update.said ?? update.text;
        if (said.length <= SAY_NOW_CHARS)
          return toModel(
            Live.backendNote(
              `The owner is being told this now. ${update.title}: ${update.text} ${update.next}`,
            ),
          ).pipe(
            Effect.andThen(
              // Its id comes back once the voice model has it; until then it stays queued.
              toModel(Live.say(`${update.title}: ${said}`, update.id)),
            ),
          );
        return toModel(
          Live.backendNote(
            `Updates waiting for the owner, by id: ${waitingList(session.updates)}.`,
          ),
        ).pipe(
          Effect.andThen(
            // The voice model says what it is given, so this holds no orders for it to repeat.
            tell(
              `${update.title}, which is long. It begins: ${clip(said, SYNOPSIS_CHARS)} There is more: the rest can be read out or sent as a text.`,
            ),
          ),
        );
      };

      const fromModel = Effect.fn("VoiceCalls.fromModel")(function* (data: string | Uint8Array) {
        const event = decodeLiveEvent(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        );
        if (event._tag === "None") return;
        const value = event.value;
        switch (value.type) {
          case "session.started":
            started = true;
            session.announce = announce;
            return yield* Effect.forEach(
              session.briefing.splice(0),
              (note) => toModel(Live.backendNote(note)),
              { discard: true },
            );
          // Audio arrives as fast as it plays, silence included, and the model stops itself when
          // the owner cuts in: Telnyx never holds speech that would need clearing.
          case "session.output_audio.delta":
            return yield* toPhone({ event: "media", media: { payload: value.delta } });
          case "session.commentary.appended": {
            // The voice model has a short update, so it no longer waits to be read or texted.
            const told = session.updates.findIndex((update) => update.id === value.client_event_id);
            if (told !== -1) session.updates.splice(told, 1);
            return;
          }
          case "session.output_transcript.delta":
            if (goodbyeBy !== null) goodbyeBy = (yield* Clock.currentTimeMillis) + GOODBYE_QUIET_MS;
            return;
          case "response.event": {
            const call = value.event.item;
            toolsRunning += 1;
            // Off the pump: while a tool runs, the call's audio must keep flowing both ways.
            yield* runTool(call.name, call.arguments).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("a voice call tool failed", { cause }).pipe(
                  Effect.as({ error: "That did not work. Try again in a moment." }),
                ),
              ),
              Effect.flatMap((output) => {
                toolsRunning -= 1;
                return toModel(Live.toolOutput(call.call_id, output));
              }),
              // The backend model waits to be told that every call it made has its output.
              Effect.andThen(
                Effect.suspend(() =>
                  toolsRunning === 0 ? toModel(Live.continueBackend) : Effect.void,
                ),
              ),
              Effect.forkIn(scope),
            );
            return;
          }
          case "session.closed":
            yield* Effect.logInfo("voice model ended the session", { reason: value.reason });
            return yield* hangup;
          case "error":
            yield* Effect.logWarning("voice model error", {
              code: value.error.code,
              message: value.error.message,
            });
            // Refused before it began, such as an account with no credit: nobody would answer.
            if (!started) yield* hangup;
            return;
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
            session.answered = true;
            if (!first) return;
            const reports = session.pending.splice(0);
            return yield* toModel(
              Live.sessionStart({
                instructions: voiceInstructions(session.verified),
                opening:
                  session.direction === "outbound"
                    ? `You called the owner, so no PIN is needed. Start speaking now: pass this on briefly, then ask if there is anything else: ${clip(reports.join(" "), OPENING_CHARS)} If voicemail answers or nobody replies, say it once and delegate ending the call.`
                    : "The owner just called. Start speaking now: greet them and ask for their PIN. Then listen.",
                voice: settings.voice,
                backend: session.verified ? LINE_BACKEND : PIN_BACKEND,
              }),
            );
          }
          case "media":
            if (!started) return;
            if (value.media.track !== undefined && value.media.track !== "inbound") return;
            return yield* toModel(Live.appendAudio(value.media.payload));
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
      // Asks for a goodbye at the limit, and hangs up regardless if none comes.
      const timeLimit = Effect.sleep(MAX_CALL_MS).pipe(
        Effect.andThen(
          toModel(
            Live.instruct("The call has reached its 30 minute limit. Say a short goodbye now."),
          ),
        ),
        Effect.andThen(hangUpAfterSpeaking),
        Effect.andThen(Effect.never),
      );
      // A voice model that goes away, or never answers, must not leave the owner on a dead line.
      const voice = pump(model, fromModel).pipe(
        Effect.catch((error) =>
          Effect.logWarning("voice model connection ended", { error }).pipe(Effect.andThen(hangup)),
        ),
      );
      yield* Effect.raceFirst(Effect.raceFirst(pump(socket, fromPhone), voice), timeLimit).pipe(
        Effect.catchCause((cause) => Effect.logDebug("voice call ended", { cause })),
        Effect.ensuring(toModel(Live.close)),
        Effect.ensuring(
          Effect.suspend(() => {
            session.announce = null;
            const unheard = session.updates.splice(0);
            if (unheard.length === 0) return Effect.void;
            return sendText(
              settings,
              `Not heard on the call:\n${unheard.map((update) => update.text).join("\n")}`,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("texting what the call left unheard failed", { cause }),
              ),
            );
          }),
        ),
      );
    },
    (effect) =>
      effect.pipe(Effect.catchCause((cause) => Effect.logWarning("voice call failed", { cause }))),
  );

  // The run a message the owner sent ended; they hear back the way they asked.
  const deliverReply = Effect.fn("VoiceCalls.deliverReply")(function* (
    threadId: ThreadId,
    runId: RunId,
    failed: boolean,
  ) {
    const key = `${threadId}:${runId}`;
    const awaited = awaiting.get(key);
    if (awaited === undefined) return false;
    awaiting.delete(key);
    const about = `About "${shortRequest(awaited.request)}"${awaited.threadTitle === null ? "" : ` (${awaited.threadTitle})`}`;
    const outcome = failed
      ? `it failed: ${yield* failureOf(threadId, runId)}`
      : ((yield* replyOf(threadId, runId)) ?? "it finished without a reply.");
    if (awaited.via === "text") {
      yield* sendText(yield* config, failed ? `${about}, ${outcome}` : outcome);
      return true;
    }
    const asked = `"${shortRequest(awaited.request)}"${awaited.threadTitle === null ? "" : ` (${awaited.threadTitle})`}`;
    const queued = yield* queueUpdate(
      awaited.via,
      failed
        ? {
            title: `${asked} failed`,
            text: `${about}, ${outcome}`,
            next: "Tell the owner it failed and why.",
          }
        : {
            title: `The reply to ${asked}`,
            text: outcome,
            next: "Pass on the gist, saying what it answers.",
          },
    );
    // The call ended between the request and its reply.
    if (!queued) yield* sendText(yield* config, failed ? `${about}, ${outcome}` : outcome);
    return true;
  });

  const notifyOwner: VoiceCalls["Service"]["notifyOwner"] = Effect.fn("VoiceCalls.notifyOwner")(
    function* ({ message, urgency, senderThreadId }) {
      const ref = yield* newRef;
      const settings = yield* config.pipe(Effect.mapError(toVoiceCallError));
      if (!settings.enabled) return { channel: "app" as const, ref };
      const reason = {
        say: [message],
        briefing: [
          `The owner was called about notice ${ref}: ${message} If they answer it, call send_message with replyTo ${ref}.`,
        ],
      };
      const texted = `[${ref}] ${message}`;
      // Whatever its urgency, a notice reaches an owner already on the line there.
      const live = liveCall();
      if (
        live !== undefined &&
        (yield* queueUpdate(live, {
          title: `Notice ${ref}: ${shortRequest(message)}`,
          text: texted,
          said: message,
          next: `Pass it on without reading out the code. If they answer it, call send_message with replyTo ${ref}.`,
        }))
      ) {
        remember(ref, message, senderThreadId);
        return { channel: "on-call" as const, ref };
      }
      const local = DateTime.toParts(
        DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal()),
      );
      const channel = channelFor(urgency, settings, local.hour * 60 + local.minute);
      if (channel === "app") return { channel, ref };
      const downgrades: Array<string> = [];
      const result = (sent: OwnerNotifyChannel) =>
        downgrades.length === 0
          ? { channel: sent, ref }
          : { channel: sent, ref, downgraded: downgrades.join(" ") };
      if (channel === "call") {
        if (yield* takeReach("call")) {
          const placed = yield* dialOwner(settings, reason, texted).pipe(
            Effect.catch((error) =>
              Effect.logWarning("calling the owner failed; texting instead", { error }).pipe(
                Effect.as(false),
              ),
            ),
          );
          if (placed) {
            remember(ref, message, senderThreadId);
            return result("call");
          }
        } else downgrades.push(overLimit("call"));
      }
      if (!(yield* takeReach("text"))) {
        downgrades.push(overLimit("text"));
        return result("app");
      }
      remember(ref, message, senderThreadId);
      yield* sendText(settings, texted);
      return result("text");
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          TelnyxRequestError: (error) => Effect.fail(toVoiceCallError(error)),
          SettingsSecretUnresolvedError: (error) => Effect.fail(toVoiceCallError(error)),
        }),
      ),
  );

  // A broken coordinator must not go quiet: the server itself tells the owner it failed.
  const reportCoordinatorFailure = Effect.fn("VoiceCalls.reportCoordinatorFailure")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const settings = yield* config;
    if (!settings.enabled) return;
    const thread = yield* projections.findThread(threadId);
    if (thread?.coordinator !== true) return;
    const project = yield* projects.getById(thread.projectId);
    const of = Option.match(project, { onNone: () => "", onSome: (shell) => ` of ${shell.title}` });
    yield* notifyOwner({
      message: `${thread.title}${of} failed: ${yield* failureOf(threadId, runId)}`,
      urgency: "normal",
    });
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
    const placed = yield* dialOwner(settings, {
      say: ["This is a test call the owner asked for from Settings, to check that calls work."],
      briefing: [],
    });
    if (!placed)
      return yield* new VoiceCallError({
        message: "This server has no public address for Telnyx.",
      });
  }).pipe(
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new VoiceCallError({ message: "Could not read the phone call settings." })),
      TelnyxRequestError: (error) => Effect.fail(toVoiceCallError(error)),
      SettingsSecretUnresolvedError: (error) => Effect.fail(toVoiceCallError(error)),
    }),
    Effect.withSpan("VoiceCalls.callMe"),
  );

  const start: VoiceCalls["Service"]["start"] = Effect.fn("VoiceCalls.start")(function* () {
    yield* quick.start();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type !== "run.updated") return Effect.void;
        const { id, status } = event.payload;
        if (status !== "completed" && status !== "failed") return Effect.void;
        return deliverReply(event.threadId, id, status === "failed").pipe(
          Effect.flatMap((delivered) =>
            delivered || status !== "failed"
              ? Effect.void
              : reportCoordinatorFailure(event.threadId, id),
          ),
          Effect.catchCause((cause) => Effect.logWarning("telling the owner failed", { cause })),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("voice call event stream failed", { cause }),
        ),
      ),
    );
  });

  return VoiceCalls.of({ start, webhook, acceptMedia, runMedia, status, callMe, notifyOwner });
});

export const layer = Layer.effect(VoiceCalls, make);
