// oxlint-disable effecttsgo/node-builtin-import -- Effect has no Ed25519 verification.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

const TELNYX_API = "https://api.telnyx.com/v2";
/** Telnyx's own replay window for signed webhooks and media sockets. */
const SIGNATURE_TOLERANCE_SECONDS = 300;
// Ed25519 SubjectPublicKeyInfo prefix; Telnyx publishes only the 32 raw key bytes.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Telnyx signs a webhook over `timestamp|body`, and a media socket over `timestamp|stream_url`,
 * with the account's Ed25519 key.
 */
export function verifyTelnyxSignature(input: {
  readonly publicKey: string;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  readonly signed: string;
  readonly nowSeconds: number;
}): boolean {
  const { signature, timestamp } = input;
  if (signature === undefined || timestamp === undefined || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(input.nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const key = Buffer.from(input.publicKey, "base64");
  const signatureBytes = Buffer.from(signature, "base64");
  if (key.length !== 32 || signatureBytes.length !== 64) return false;
  try {
    return NodeCrypto.verify(
      null,
      Buffer.from(`${timestamp}|${input.signed}`),
      NodeCrypto.createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, key]),
        format: "der",
        type: "spki",
      }),
      signatureBytes,
    );
  } catch {
    return false;
  }
}

export const TelnyxCallPayload = Schema.Struct({
  call_control_id: Schema.String,
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  direction: Schema.optional(Schema.String),
  client_state: Schema.optional(Schema.NullOr(Schema.String)),
  /** On `call.machine.detection.ended`: human, machine or not_sure. */
  result: Schema.optional(Schema.String),
  /** On `call.hangup`: why the call ended and which side ended it. */
  hangup_cause: Schema.optional(Schema.String),
  hangup_source: Schema.optional(Schema.String),
});

/** A `message.received` text; Messaging gives the sender as an object, unlike Call Control. */
export const TelnyxMessagePayload = Schema.Struct({
  id: Schema.optional(Schema.String),
  from: Schema.Struct({ phone_number: Schema.String }),
  text: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * A `message.finalized` delivery report for a text this server sent. Telnyx accepts a text with
 * a 2xx and only says here whether the carrier took it.
 */
export const TelnyxDeliveryPayload = Schema.Struct({
  id: Schema.optional(Schema.String),
  text: Schema.optional(Schema.NullOr(Schema.String)),
  to: Schema.Array(Schema.Struct({ status: Schema.optional(Schema.String) })),
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
        title: Schema.optional(Schema.String),
      }),
    ),
  ),
});

/** The envelope Call Control and Messaging webhooks share; the payload depends on the event. */
export const TelnyxWebhook = Schema.Struct({
  data: Schema.Struct({
    event_type: Schema.String,
    payload: Schema.Unknown,
  }),
});
export type TelnyxWebhook = typeof TelnyxWebhook.Type;

/** Frames Telnyx sends on a media socket. Others (connected, error) carry nothing needed. */
export const TelnyxMediaFrame = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("start"),
    start: Schema.Struct({ call_control_id: Schema.String }),
  }),
  Schema.Struct({
    event: Schema.Literal("media"),
    media: Schema.Struct({ payload: Schema.String, track: Schema.optional(Schema.String) }),
  }),
  Schema.Struct({
    event: Schema.Literal("dtmf"),
    dtmf: Schema.Struct({ digit: Schema.String }),
  }),
  Schema.Struct({ event: Schema.Literal("stop") }),
  Schema.Struct({
    event: Schema.Literal("mark"),
    mark: Schema.Struct({ name: Schema.String }),
  }),
  Schema.Struct({
    event: Schema.Literals(["connected", "error"]),
  }),
]);
export type TelnyxMediaFrame = typeof TelnyxMediaFrame.Type;

export class TelnyxRequestError extends Schema.TaggedError<TelnyxRequestError>()(
  "TelnyxRequestError",
  {
    action: Schema.String,
    status: Schema.optional(Schema.Number),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (${this.status})`;
    return `Telnyx ${this.action} failed${status}.${this.detail === undefined ? "" : ` ${this.detail}`}`;
  }
}

// Telnyx explains a refusal (an unverified number, a low account level) only in the error body.
const telnyxErrorDetail = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null || !("errors" in body)) return undefined;
  const [first] = Array.isArray(body.errors) ? body.errors : [];
  const detail: unknown = first?.detail ?? first?.title;
  return typeof detail === "string" && detail !== "" ? detail : undefined;
};

/** Two-way PCMU audio over the media socket; Telnyx keeps the call's own codec end to end. */
const bidirectionalStream = (streamUrl: string) => ({
  stream_url: streamUrl,
  stream_track: "inbound_track",
  stream_bidirectional_mode: "rtp",
  stream_bidirectional_codec: "PCMU",
});

export const makeTelnyxClient = (http: HttpClient.HttpClient, apiKey: string) => {
  const post = (action: string, path: string, body: Record<string, unknown>) =>
    HttpClientRequest.post(`${TELNYX_API}${path}`).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
      Effect.mapError((cause) => new TelnyxRequestError({ action, cause })),
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? Effect.void
          : response.json.pipe(
              Effect.map(telnyxErrorDetail),
              Effect.orElseSucceed(() => undefined),
              Effect.flatMap((detail) =>
                Effect.fail(new TelnyxRequestError({ action, status: response.status, detail })),
              ),
            ),
      ),
    );
  const action = (name: string, callControlId: string, body: Record<string, unknown> = {}) =>
    post(name, `/calls/${encodeURIComponent(callControlId)}/actions/${name}`, body);
  return {
    answer: (callControlId: string, streamUrl: string, clientState: string) =>
      action("answer", callControlId, {
        ...bidirectionalStream(streamUrl),
        client_state: clientState,
      }),
    hangup: (callControlId: string) => action("hangup", callControlId),
    dial: (input: {
      readonly connectionId: string;
      readonly from: string;
      readonly to: string;
      readonly streamUrl: string;
      readonly webhookUrl: string;
      readonly clientState: string;
      /** Report voicemail with `call.machine.detection.ended`, so a notice can go by text instead. */
      readonly detectMachine?: boolean;
    }) =>
      post("dial", "/calls", {
        connection_id: input.connectionId,
        from: input.from,
        to: input.to,
        webhook_url: input.webhookUrl,
        client_state: input.clientState,
        ...(input.detectMachine ? { answering_machine_detection: "detect" } : {}),
        ...bidirectionalStream(input.streamUrl),
      }),
    /** An SMS from a number that belongs to a Messaging Profile. */
    text: (input: { readonly from: string; readonly to: string; readonly text: string }) =>
      post("text", "/messages", { from: input.from, to: input.to, text: input.text }),
  };
};
