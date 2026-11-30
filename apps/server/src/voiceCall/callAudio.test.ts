import { describe, expect, it } from "@effect/vitest";

import {
  decodeMuLaw,
  encodeMuLaw,
  makeUtteranceDetector,
  spokenDigits,
  toTranscriptionPcm,
} from "./callAudio.ts";

const tone = (ms: number, amplitude: number) =>
  Float32Array.from({ length: ms * 8 }, (_, index) => amplitude * Math.sin(index / 3));

describe("callAudio", () => {
  it("round-trips μ-law within its quantisation step", () => {
    const samples = Float32Array.from([0, 0.001, -0.25, 0.5, -0.999, 0.999]);
    const decoded = decodeMuLaw(encodeMuLaw(samples));
    samples.forEach((sample, index) => {
      expect(Math.abs(decoded[index]! - sample)).toBeLessThan(
        Math.max(0.002, Math.abs(sample) * 0.07),
      );
    });
    // G.711 silence is 0xFF.
    expect(encodeMuLaw(Float32Array.from([0]))[0]).toBe(0xff);
  });

  it("doubles the rate for transcription", () => {
    const pcm = new Float32Array(toTranscriptionPcm(Float32Array.from([0, 1])).buffer);
    expect(Array.from(pcm)).toEqual([0, 0.5, 1, 1]);
  });

  it("hears one utterance between pauses, across uneven packets", () => {
    const detect = makeUtteranceDetector({ endSilenceMs: 400 });
    const audio = [tone(300, 0.001), tone(600, 0.3), tone(600, 0.001)];
    const joined = new Float32Array(audio.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of audio) {
      joined.set(part, offset);
      offset += part.length;
    }
    const events = [];
    for (let start = 0; start < joined.length; start += 333)
      events.push(...detect(joined.subarray(start, start + 333)));
    expect(events.map((event) => event.type)).toEqual(["speech-started", "utterance"]);
    const [, utterance] = events;
    if (utterance?.type !== "utterance") return;
    // The spoken 600 ms plus a little lead-in, without the trailing pause.
    expect(utterance.samples.length / 8).toBeGreaterThanOrEqual(600);
    expect(utterance.samples.length / 8).toBeLessThan(1_000);
  });

  it("stays quiet on line noise", () => {
    const detect = makeUtteranceDetector();
    expect(detect(tone(3_000, 0.008))).toEqual([]);
  });

  it.each([
    ["4 7 1 9", "4719"],
    ["My PIN is four seven one nine.", "4719"],
    ["Uh, 47, 19", "4719"],
    ["hello there", ""],
  ])("reads the digits in %j", (transcript, digits) => {
    expect(spokenDigits(transcript)).toBe(digits);
  });
});
