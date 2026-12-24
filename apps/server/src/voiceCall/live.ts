import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

/**
 * The full-duplex voice model: it listens while it speaks and takes turns on its own. It has no
 * tools; what needs one it hands to the backend model, which calls them.
 */
const LIVE_MODEL = "gpt-live-1.1";
/** Picks the tool for what the voice model hands over. Small, because the caller is waiting. */
const BACKEND_MODEL = "gpt-6-luna";
export const LIVE_URL = "wss://api.openai.com/v1/live/sessions";
/** Phone calls carry G.711 μ-law, which passes through both ways without conversion. */
const PHONE_AUDIO = { type: "audio/pcmu", rate: 8000 };

/** Opens a GPT-Live session for one call. Tests point it at a local server. */
export class LiveConnector extends Context.Service<
  LiveConnector,
  {
    readonly connect: (apiKey: string) => Effect.Effect<Socket.Socket, never, Scope.Scope>;
  }
>()("t3/voiceCall/live/LiveConnector") {}

const layerAt = (url: string) =>
  Layer.effect(
    LiveConnector,
    Effect.gen(function* () {
      const constructor = yield* Socket.WebSocketConstructor;
      return LiveConnector.of({
        connect: Effect.fn("LiveConnector.connect")((apiKey: string) =>
          Socket.makeWebSocket(url, {
            openTimeout: "10 seconds",
            headers: { Authorization: `Bearer ${apiKey}` },
          }).pipe(Effect.provideService(Socket.WebSocketConstructor, constructor)),
        ),
      });
    }),
  );

export const layer = layerAt(LIVE_URL).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

export interface BackendTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** What the backend model works from. It can change during a call; the voice model's side cannot. */
export interface Backend {
  readonly instructions: string;
  readonly tools: ReadonlyArray<BackendTool>;
  /** The one tool it may call. Without it, it chooses among them all, web search included. */
  readonly only?: string;
}

const backendSettings = (backend: Backend) => ({
  instructions: backend.instructions,
  // OpenAI runs web search itself. It refuses to add the tool to a session already running, so
  // it is always listed, and a backend held to one tool cannot reach it.
  tools: [...backend.tools.map((tool) => ({ type: "function", ...tool })), { type: "web_search" }],
  tool_choice: backend.only === undefined ? "auto" : { type: "function", name: backend.only },
});

/** Must be the first message; nothing else is accepted until `session.started` comes back. */
export const sessionStart = (input: {
  readonly instructions: string;
  /** What the voice model should say first, before the caller speaks. */
  readonly opening: string;
  readonly voice: string;
  readonly backend: Backend;
}) => ({
  type: "session.start",
  session: {
    model: LIVE_MODEL,
    // The owner stops to think in the middle of a long request. At the default the voice took
    // those pauses for the end of their turn and answered over them. Fixed for the session.
    speech_eagerness: "low",
    instructions: input.instructions,
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: input.opening }],
      },
    ],
    audio: { format: PHONE_AUDIO, output: { voice: input.voice } },
    delegation: {
      type: "responses",
      responses: {
        model: BACKEND_MODEL,
        ...backendSettings(input.backend),
        // Lookups that do not depend on each other run together, so the owner waits for the
        // slowest one, not for their sum.
        parallel_tool_calls: true,
      },
    },
  },
});

export const backendUpdate = (backend: Backend) => ({
  type: "session.update",
  session: { delegation: { type: "responses", responses: backendSettings(backend) } },
});

export const appendAudio = (payload: string) => ({
  type: "session.input_audio.append",
  audio: payload,
});

export const toolOutput = (callId: string, output: unknown) => ({
  type: "response.item.create",
  item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
});

/**
 * Something the backend model should know that nobody said on the call. It reads it the next time
 * the voice model hands it something.
 */
export const backendNote = (text: string) => ({
  type: "response.item.create",
  item: { type: "message", role: "developer", content: [{ type: "input_text", text }] },
});

/**
 * Has the backend model carry on. Sent once for each of its responses that made tool calls, after
 * the response has ended and every call in it has its output.
 */
export const continueBackend = { type: "response.create" };

// Each append holds at most 500 tokens; longer is refused, so it is cut well short of that.
const APPEND_CHARS = 1_200;
const append = (type: string) => (text: string) => ({
  type,
  delegation_id: null,
  content: text.length <= APPEND_CHARS ? text : `${text.slice(0, APPEND_CHARS - 1).trimEnd()}…`,
});

/** Something for the voice model to say in its own words, in its own turn. */
export const say = append("session.commentary.append");
/** Something for the voice model to know and not say, such as what is running. */
export const note = append("session.thinking.append");
/** An order for the voice model. Unlike `say`, it may cut into what the model is saying. */
export const instruct = append("session.instructions.append");

export const close = { type: "session.close" };

/** Server events the bridge acts on; the rest are ignored. */
export const LiveServerEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session.started") }),
  Schema.Struct({
    type: Schema.Literal("session.output_audio.delta"),
    delta: Schema.String,
  }),
  // Words the voice said, words the owner said, and the backend model starting on a request:
  // together they say who has the floor.
  Schema.Struct({
    type: Schema.Literals([
      "session.output_transcript.delta",
      "session.input_transcript.delta",
      "session.delegation.created",
    ]),
  }),
  // The backend model's own stream. A response's end is when every tool call in it is known.
  Schema.Struct({
    type: Schema.Literal("response.event"),
    event: Schema.Struct({
      type: Schema.Literals([
        "response.created",
        "response.completed",
        "response.incomplete",
        "response.failed",
      ]),
    }),
  }),
  // A finished item is the only event that names a tool call.
  Schema.Struct({
    type: Schema.Literal("response.event"),
    event: Schema.Struct({
      type: Schema.Literal("response.output_item.done"),
      item: Schema.Struct({
        type: Schema.Literal("function_call"),
        call_id: Schema.String,
        name: Schema.String,
        arguments: Schema.String,
      }),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.closed"),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    error: Schema.Struct({
      code: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.optional(Schema.String),
    }),
  }),
]);
export type LiveServerEvent = typeof LiveServerEvent.Type;
