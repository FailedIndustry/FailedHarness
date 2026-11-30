/** Phone audio is G.711 μ-law at 8 kHz; transcription takes 16 kHz float samples. */
export const CALL_SAMPLE_RATE = 8_000;
const FRAME_SAMPLES = 160; // 20 ms

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32_635;

const DECODE_TABLE = Float32Array.from({ length: 256 }, (_, byte) => {
  const value = ~byte & 0xff;
  const exponent = (value >> 4) & 0x07;
  const magnitude = (((value & 0x0f) << 3) + MULAW_BIAS) << exponent;
  return ((value & 0x80 ? MULAW_BIAS - magnitude : magnitude - MULAW_BIAS) / 32_768) as number;
});

export function decodeMuLaw(bytes: Uint8Array): Float32Array {
  const samples = new Float32Array(bytes.length);
  for (let index = 0; index < bytes.length; index += 1)
    samples[index] = DECODE_TABLE[bytes[index]!]!;
  return samples;
}

export function encodeMuLaw(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    let sample = Math.round(Math.max(-1, Math.min(1, samples[index]!)) * 32_767);
    const sign = sample < 0 ? 0x80 : 0;
    sample = Math.min(Math.abs(sample), MULAW_CLIP) + MULAW_BIAS;
    let exponent = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    bytes[index] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return bytes;
}

/** 8 kHz to the 16 kHz little-endian float bytes transcription reads. */
export function toTranscriptionPcm(samples: Float32Array): Uint8Array {
  const output = new Float32Array(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const current = samples[index]!;
    const next = samples[index + 1] ?? current;
    output[index * 2] = current;
    output[index * 2 + 1] = (current + next) / 2;
  }
  return new Uint8Array(output.buffer);
}

export type UtteranceEvent =
  | { readonly type: "speech-started" }
  | { readonly type: "utterance"; readonly samples: Float32Array };

/**
 * Splits a caller's audio into utterances at pauses. Energy against a tracked noise floor is
 * enough on a phone line, where the handset already suppresses echo and much road noise.
 */
export function makeUtteranceDetector(options?: {
  readonly endSilenceMs?: number;
  readonly maxUtteranceMs?: number;
}) {
  const endFrames = Math.round((options?.endSilenceMs ?? 800) / 20);
  const maxFrames = Math.round((options?.maxUtteranceMs ?? 30_000) / 20);
  const startFrames = 3;
  const prerollFrames = 15;
  let pending = new Float32Array(0);
  let noiseFloor = 0.005;
  let recent: Array<Float32Array> = [];
  let utterance: Array<Float32Array> | null = null;
  let voicedRun = 0;
  let silentRun = 0;

  const frameLevel = (frame: Float32Array) => {
    let sum = 0;
    for (const sample of frame) sum += sample * sample;
    return Math.sqrt(sum / frame.length);
  };

  const finish = (): UtteranceEvent => {
    const frames = utterance!.slice(0, utterance!.length - Math.min(silentRun, endFrames));
    utterance = null;
    voicedRun = silentRun = 0;
    const samples = new Float32Array(frames.length * FRAME_SAMPLES);
    frames.forEach((frame, index) => samples.set(frame, index * FRAME_SAMPLES));
    return { type: "utterance", samples };
  };

  return (input: Float32Array): ReadonlyArray<UtteranceEvent> => {
    const events: Array<UtteranceEvent> = [];
    const joined = new Float32Array(pending.length + input.length);
    joined.set(pending);
    joined.set(input, pending.length);
    let offset = 0;
    for (; offset + FRAME_SAMPLES <= joined.length; offset += FRAME_SAMPLES) {
      const frame = joined.slice(offset, offset + FRAME_SAMPLES);
      const level = frameLevel(frame);
      const voiced = level > Math.max(0.02, noiseFloor * 3);
      // The floor follows quiet frames quickly and loud ones slowly, so speech does not raise it.
      noiseFloor += (level - noiseFloor) * (level < noiseFloor ? 0.2 : voiced ? 0 : 0.02);
      if (utterance === null) {
        recent.push(frame);
        if (recent.length > prerollFrames) recent = recent.slice(-prerollFrames);
        voicedRun = voiced ? voicedRun + 1 : 0;
        if (voicedRun >= startFrames) {
          utterance = recent;
          recent = [];
          silentRun = 0;
          events.push({ type: "speech-started" });
        }
        continue;
      }
      utterance.push(frame);
      silentRun = voiced ? 0 : silentRun + 1;
      if (silentRun >= endFrames || utterance.length >= maxFrames) events.push(finish());
    }
    pending = joined.slice(offset);
    return events;
  };
}

const NUMBER_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  to: "2",
  too: "2",
  three: "3",
  four: "4",
  for: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/** The digits a caller said, whether transcription wrote them as numerals or words. */
export function spokenDigits(transcript: string): string {
  return transcript
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((word) => (/^\d+$/.test(word) ? word : (NUMBER_WORDS[word] ?? "")))
    .join("");
}
