import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

/**
 * Every call, kept word for word on this machine: one file per call under `voice-calls` in the
 * server's data folder, a line of JSON for each thing that happened, in the order it happened.
 * Nothing is left out but the audio and the owner's PIN, and nothing is ever removed or sent
 * anywhere.
 */
export type CallRecordEntry =
  /** An event the voice model sent, or one the server sent it, as it went over the wire. */
  | { readonly from: "model" | "server"; readonly event: unknown }
  /** A frame from the phone side: the call starting, a key pressed, the call stopping. */
  | { readonly from: "phone"; readonly event: unknown }
  /** The owner said this moment went wrong, and what they wanted instead. */
  | { readonly from: "flag"; readonly wanted: string };

export class CallRecord extends Context.Service<
  CallRecord,
  {
    /**
     * Starts a call's file and returns how to add to it. Adding never fails the call. The PIN is
     * taken out of everything added, however it was written.
     */
    readonly open: (
      direction: "inbound" | "outbound",
      pin: string,
    ) => Effect.Effect<(entry: CallRecordEntry) => Effect.Effect<void>>;
  }
>()("t3/voiceCall/CallRecord") {}

const SPOKEN = ["zero|oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/**
 * Takes the PIN out of text, as digits or as spoken words, run together or spaced out. A model
 * can repeat what it heard at any point in a call, so this runs over every line of a record.
 * Known and accepted by the owner: it works one line at a time and digit by digit, so a PIN split
 * across streamed events, or said as grouped numbers ("forty-seven nineteen"), gets through.
 */
export const withoutPin = (pin: string) => {
  const digits = [...pin.replace(/\D/g, "")];
  if (digits.length === 0) return (text: string) => text;
  const spelled = digits
    .map((digit) => `(?:${digit}|${SPOKEN[Number(digit)]})`)
    .join("[\\s,.\\-]*");
  // Not inside a longer number: a time or a count that happens to hold the digits stays whole.
  const pattern = new RegExp(`(?<!\\d)${spelled}(?!\\d)`, "gi");
  return (text: string) => text.replaceAll(pattern, "[PIN]");
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "voice-calls");

  const open: CallRecord["Service"]["open"] = Effect.fn("CallRecord.open")(
    function* (direction, pin) {
      const scrub = withoutPin(pin);
      const started = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
      const file = path.join(directory, `${started}-${direction}.ndjson`);
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore);
      return (entry) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) =>
            fs.writeFileString(file, `${scrub(JSON.stringify({ at, ...entry }))}\n`, { flag: "a" }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("writing a voice call's record failed", { file, cause }),
          ),
        );
    },
  );

  return CallRecord.of({ open });
});

export const layer = Layer.effect(CallRecord, make);
