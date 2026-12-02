import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

/** The full speech-to-speech model; it hears and speaks G.711 μ-law, which phone calls carry. */
const REALTIME_MODEL = "gpt-realtime-2.1";
const REALTIME_URL = `wss://api.openai.com/v1/realtime?model=${REALTIME_MODEL}`;

/** Opens a Realtime session for one call. Tests point it at a local server. */
export class RealtimeConnector extends Context.Service<
  RealtimeConnector,
  {
    readonly connect: (apiKey: string) => Effect.Effect<Socket.Socket, never, Scope.Scope>;
  }
>()("t3/voiceCall/realtime/RealtimeConnector") {}

const layerAt = (url: string) =>
  Layer.effect(
    RealtimeConnector,
    Effect.gen(function* () {
      const constructor = yield* Socket.WebSocketConstructor;
      return RealtimeConnector.of({
        connect: Effect.fn("RealtimeConnector.connect")((apiKey: string) =>
          Socket.makeWebSocket(url, {
            openTimeout: "10 seconds",
            headers: { Authorization: `Bearer ${apiKey}` },
          }).pipe(Effect.provideService(Socket.WebSocketConstructor, constructor)),
        ),
      });
    }),
  );

export const layer = layerAt(REALTIME_URL).pipe(
  Layer.provide(NodeSocket.layerWebSocketConstructor),
);

export interface RealtimeTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export const sessionUpdate = (input: {
  readonly instructions: string;
  readonly voice: string;
  readonly tools: ReadonlyArray<RealtimeTool>;
}) => ({
  type: "session.update",
  session: {
    type: "realtime",
    instructions: input.instructions,
    output_modalities: ["audio"],
    // Short replies matter more than depth on a call; the coordinator does the thinking.
    reasoning: { effort: "low" },
    audio: {
      input: {
        format: { type: "audio/pcmu" },
        turn_detection: { type: "semantic_vad", create_response: true, interrupt_response: true },
      },
      output: { format: { type: "audio/pcmu" }, voice: input.voice },
    },
    tools: input.tools.map((tool) => ({ type: "function", ...tool })),
    tool_choice: "auto",
  },
});

export const appendAudio = (payload: string) => ({
  type: "input_audio_buffer.append",
  audio: payload,
});

export const toolOutput = (callId: string, output: unknown) => ({
  type: "conversation.item.create",
  item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
});

/** Something the model should say or know that did not come from the caller, such as a report. */
export const systemNote = (text: string) => ({
  type: "conversation.item.create",
  item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
});

export const createResponse = { type: "response.create" };

/** Server events the bridge acts on; the rest are ignored. */
export const RealtimeServerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("response.output_audio.delta"),
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literals([
      "input_audio_buffer.speech_started",
      "input_audio_buffer.speech_stopped",
      "response.created",
      "response.done",
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("response.function_call_arguments.done"),
    call_id: Schema.String,
    name: Schema.String,
    arguments: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    error: Schema.Struct({ message: Schema.optional(Schema.String) }),
  }),
]);
export type RealtimeServerEvent = typeof RealtimeServerEvent.Type;
