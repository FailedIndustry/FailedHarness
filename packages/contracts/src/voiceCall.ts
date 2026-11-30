import * as Schema from "effect/Schema";

/** A setting or service phone calls still need, in the order the setup asks for them. */
export const VoiceCallRequirement = Schema.Literals([
  "public-address",
  "telnyx-api-key",
  "telnyx-public-key",
  "telnyx-connection",
  "telnyx-number",
  "owner-number",
  "pin",
  "project",
  "openai-api-key",
]);
export type VoiceCallRequirement = typeof VoiceCallRequirement.Type;

export const VoiceCallStatus = Schema.Struct({
  /** Where Telnyx sends call events: paste it into the Call Control application. */
  webhookUrl: Schema.NullOr(Schema.String),
  missing: Schema.Array(VoiceCallRequirement),
});
export type VoiceCallStatus = typeof VoiceCallStatus.Type;

export class VoiceCallError extends Schema.TaggedError<VoiceCallError>()("VoiceCallError", {
  message: Schema.String,
}) {}

/** How soon the owner must hear something: urgent calls, normal texts, low stays in the app. */
export const OwnerNotifyUrgency = Schema.Literals(["urgent", "normal", "low"]);
export type OwnerNotifyUrgency = typeof OwnerNotifyUrgency.Type;

/** Where a notice went. `on-call` is the call the owner is already on. */
export const OwnerNotifyChannel = Schema.Literals(["on-call", "call", "text", "app"]);
export type OwnerNotifyChannel = typeof OwnerNotifyChannel.Type;
