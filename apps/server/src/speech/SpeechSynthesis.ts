// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import type Sherpa from "sherpa-onnx-node";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { speakableSentences } from "./speakableText.ts";

/**
 * The voice replies are spoken in. Its training data is CC BY 4.0, unlike several Piper voices
 * whose datasets forbid commercial use. Release assets can be replaced, so the digest is pinned.
 */
const SPEECH_VOICE = {
  id: "vits-piper-en_US-libritts_r-medium",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-libritts_r-medium.tar.bz2",
  size: 82_038_311,
  sha256: "10dc268f3e371696d721486123e2705a9fc1faa113491979fde4d88dba1f1b1c",
  model: "en_US-libritts_r-medium.onnx",
} as const;

export class SpeechSynthesisError extends Schema.TaggedError<SpeechSynthesisError>()(
  "SpeechSynthesisError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export class SpeechSynthesis extends Context.Service<
  SpeechSynthesis,
  {
    /** Downloads the voice when it is missing and loads it, so the first reply is not late. */
    readonly prepare: Effect.Effect<void, SpeechSynthesisError>;
    /** A reply as mono samples in [-1, 1] at `sampleRate`, one chunk per sentence as it is ready. */
    readonly speak: (
      text: string,
      options: { readonly sampleRate: number; readonly speaker?: number | undefined },
    ) => Stream.Stream<Float32Array, SpeechSynthesisError>;
  }
>()("t3/speech/SpeechSynthesis") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const processes = yield* ProcessRunner.ProcessRunner;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "speech", "voices");
  const voiceDirectory = path.join(directory, SPEECH_VOICE.id);
  const readyMarker = path.join(voiceDirectory, ".verified");
  const loaded = yield* Ref.make(
    Option.none<{
      readonly sherpa: typeof Sherpa;
      readonly tts: Awaited<ReturnType<typeof Sherpa.OfflineTts.createAsync>>;
    }>(),
  );
  const loading = yield* Semaphore.make(1);

  const fail = (reason: string) => (cause: unknown) => new SpeechSynthesisError({ reason, cause });

  const download = Effect.fn("SpeechSynthesis.download")(function* () {
    yield* fs.makeDirectory(directory, { recursive: true });
    const staging = path.join(directory, `.staging-${yield* random.uuidV4()}`);
    const archive = `${staging}.tar.bz2`;
    yield* Effect.gen(function* () {
      const response = yield* http.execute(HttpClientRequest.get(SPEECH_VOICE.url));
      if (response.status !== 200)
        return yield* new SpeechSynthesisError({
          reason: `The voice download answered ${response.status}.`,
        });
      const digest = NodeCrypto.createHash("sha256");
      let size = 0;
      yield* response.stream.pipe(
        Stream.tap((chunk) => {
          size += chunk.byteLength;
          digest.update(chunk);
          return size > SPEECH_VOICE.size
            ? Effect.fail(new SpeechSynthesisError({ reason: "The voice download is too large." }))
            : Effect.void;
        }),
        Stream.run(fs.sink(archive, { mode: 0o600 })),
      );
      if (size !== SPEECH_VOICE.size || digest.digest("hex") !== SPEECH_VOICE.sha256)
        return yield* new SpeechSynthesisError({ reason: "The voice download failed its check." });
      yield* fs.makeDirectory(staging, { recursive: true });
      // macOS, Windows 10+ and Linux ship a bzip2-capable tar; Node has no bzip2 decoder.
      const result = yield* processes.run({
        command: "tar",
        args: ["-xjf", archive, "-C", staging],
        timeout: "2 minutes",
      });
      if (result.code !== 0)
        return yield* new SpeechSynthesisError({
          reason: `Unpacking the voice failed: ${result.stderr.trim() || `tar exited ${result.code}`}`,
        });
      yield* fs.remove(voiceDirectory, { recursive: true, force: true });
      yield* fs.rename(path.join(staging, SPEECH_VOICE.id), voiceDirectory);
      yield* fs.writeFileString(readyMarker, SPEECH_VOICE.sha256, { mode: 0o600 });
    }).pipe(
      Effect.ensuring(
        Effect.all([
          fs.remove(archive, { force: true }),
          fs.remove(staging, { recursive: true, force: true }),
        ]).pipe(Effect.ignore),
      ),
    );
  });

  const isInstalled = fs.readFileString(readyMarker).pipe(
    Effect.map((digest) => digest.trim() === SPEECH_VOICE.sha256),
    Effect.orElseSucceed(() => false),
  );

  const voice = loading
    .withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(loaded);
        if (Option.isSome(current)) return current.value;
        if (!(yield* isInstalled)) yield* download();
        const sherpa = yield* Effect.tryPromise({
          // Loaded on first use: its native addon must not keep the server from starting.
          try: async () => (await import("sherpa-onnx-node")).default,
          catch: fail("Spoken replies are not available on this platform."),
        });
        const tts = yield* Effect.tryPromise({
          try: () =>
            sherpa.OfflineTts.createAsync({
              model: {
                vits: {
                  model: path.join(voiceDirectory, SPEECH_VOICE.model),
                  tokens: path.join(voiceDirectory, "tokens.txt"),
                  dataDir: path.join(voiceDirectory, "espeak-ng-data"),
                },
                numThreads: 2,
                provider: "cpu",
              },
            }),
          catch: fail("The voice could not be loaded."),
        });
        const value = { sherpa, tts };
        yield* Ref.set(loaded, Option.some(value));
        return value;
      }),
    )
    .pipe(
      Effect.mapError((error) =>
        error._tag === "SpeechSynthesisError"
          ? error
          : new SpeechSynthesisError({ reason: "The voice could not be installed.", cause: error }),
      ),
    );

  const speak: SpeechSynthesis["Service"]["speak"] = (text, { sampleRate, speaker = 0 }) =>
    Stream.unwrap(
      Effect.map(voice, ({ sherpa, tts }) =>
        Stream.fromIterable(speakableSentences(text)).pipe(
          Stream.mapEffect((sentence) =>
            Effect.tryPromise({
              try: async () => {
                const sid = Math.min(Math.max(0, Math.trunc(speaker)), tts.numSpeakers - 1);
                const audio = await tts.generateAsync({ text: sentence, sid, speed: 1 });
                return audio.sampleRate === sampleRate
                  ? audio.samples
                  : new sherpa.LinearResampler(audio.sampleRate, sampleRate).flush(audio.samples);
              },
              catch: fail("The voice could not speak a reply."),
            }),
          ),
        ),
      ),
    );

  return SpeechSynthesis.of({ prepare: Effect.asVoid(voice), speak });
});

export const layer = Layer.effect(SpeechSynthesis, make);
