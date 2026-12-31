import { assert, describe, it } from "@effect/vitest";

import { readCapture } from "./pcap.ts";
import {
  compareToRecording,
  cutWorkload,
  observeFrames,
  playableSteps,
  readTimeline,
  traceLink,
} from "./trace.ts";

const PORT = 443;
const START = 1_800_000_000_000;
const PAYLOAD = 1_448;
const HEADERS = 52;

interface Setting {
  readonly oneWayMs: number;
  readonly kbit: number;
  readonly outage?: readonly [fromMs: number, toMs: number];
  /** Drops every n-th data packet once. */
  readonly loseEvery?: number;
}

/** A capture at the server of one connection over a link with exactly these settings. */
function capture({ oneWayMs, kbit, outage, loseEvery }: Setting, bursts: boolean) {
  const packets: Array<{ at: number; bytes: Buffer }> = [];
  const packet = (
    at: number,
    down: boolean,
    seq: number,
    ack: number,
    size: number,
    echo: number,
  ) => {
    const bytes = Buffer.alloc(16 + 14 + HEADERS);
    const time = START + at;
    bytes.writeUInt32LE(Math.floor(time / 1_000), 0);
    bytes.writeUInt32LE(Math.round((time % 1_000) * 1_000), 4);
    bytes.writeUInt32LE(14 + HEADERS, 8);
    bytes.writeUInt32LE(14 + HEADERS + size, 12);
    const ip = bytes.subarray(30);
    ip[0] = 0x45;
    ip.writeUInt16BE(HEADERS + size, 2);
    ip[9] = 6;
    ip.writeUInt32BE(down ? 1 : 2, 12);
    ip.writeUInt32BE(down ? 2 : 1, 16);
    const tcp = ip.subarray(20);
    tcp.writeUInt16BE(down ? PORT : 50_000, 0);
    tcp.writeUInt16BE(down ? 50_000 : PORT, 2);
    // Close to the wrap, as a long connection gets.
    tcp.writeUInt32BE((0xffff_f000 + seq) >>> 0, 4);
    tcp.writeUInt32BE((0xffff_f000 + ack) >>> 0, 8);
    tcp[12] = 8 << 4;
    tcp[13] = 0x10;
    tcp.set([1, 1, 8, 10], 20);
    tcp.writeUInt32BE(Math.round(at), 24);
    tcp.writeUInt32BE(echo, 28);
    packets.push({ at, bytes });
  };
  const isUp = (at: number) => outage === undefined || at < outage[0] || at >= outage[1];

  const sends = Array.from({ length: 80 }, (_, index) => ({ at: index * 500, size: 200 }));
  if (bursts) {
    for (let at = 3_100; at < 40_000; at += 6_000) {
      sends.push(...Array.from({ length: 20 }, () => ({ at, size: PAYLOAD })));
    }
  }
  sends.sort((left, right) => left.at - right.at);
  let seq = 0;
  const arriving: Array<{ sentAt: number; start: number; end: number }> = [];
  for (const [index, { at, size }] of sends.entries()) {
    let sentAt = at;
    let lost = loseEvery !== undefined && index % loseEvery === loseEvery - 1;
    // Repeats with doubling pauses until one gets through, as TCP does.
    for (let pause = 2 * oneWayMs + 300; ; pause *= 2) {
      packet(sentAt, true, seq, 0, size, 0);
      if (!lost && isUp(sentAt)) break;
      lost = false;
      sentAt += pause;
    }
    arriving.push({ sentAt, start: seq, end: seq + size });
    seq += size;
  }
  let freeAt = 0;
  let answered = 0;
  const received = new Map<number, number>();
  for (const { sentAt, start, end } of arriving.toSorted((a, b) => a.sentAt - b.sentAt)) {
    freeAt = Math.max(freeAt, sentAt) + ((end - start + HEADERS) * 8) / kbit;
    received.set(start, end);
    for (let next = received.get(answered); next !== undefined; next = received.get(answered)) {
      answered = next;
    }
    packet(freeAt + 2 * oneWayMs, false, 0, answered, 0, Math.round(sentAt));
  }
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0);
  header.writeUInt32LE(1, 20);
  return Buffer.concat([
    header,
    ...packets.toSorted((left, right) => left.at - right.at).map(({ bytes }) => bytes),
  ]);
}

const recover = (setting: Setting, bursts = true) => {
  const to = START + 40_000;
  const phone = readCapture([capture(setting, bursts)], { port: PORT, from: START, to });
  return traceLink({ ...phone, from: START, to });
};

describe("a trace from a capture", () => {
  it.each([
    { oneWayMs: 200, kbit: 400 },
    { oneWayMs: 60, kbit: 400 },
    { oneWayMs: 60, kbit: 3_000 },
  ])("follows a link of $oneWayMs ms and $kbit kbit/s", (setting) => {
    const { steps, outages } = recover(setting);
    const rates = steps.filter(({ rate }) => rate === "measured").map(({ kbit }) => kbit);
    const delays = steps.filter(({ delay }) => delay === "measured").map(({ delayMs }) => delayMs);
    assert.isAtLeast(rates.length, 4);
    for (const rate of rates) assert.approximately(rate, setting.kbit, 0.05 * setting.kbit);
    for (const delay of delays) assert.approximately(delay, setting.oneWayMs, 5);
    assert.deepStrictEqual(outages, []);
  });

  it("only claims a lower bound for the rate while little is sent", () => {
    const { steps } = recover({ oneWayMs: 200, kbit: 400 }, false);
    assert.isTrue(steps.every(({ rate, kbit }) => rate === "atLeast" && kbit < 400));
  });

  it.each([{ outage: [12_000, 20_000] as const }, { outage: [26_000, 29_000] as const }])(
    "puts the ends of the outage $outage inside the range it gives",
    ({ outage }) => {
      const { outages } = recover({ oneWayMs: 100, kbit: 1_000, outage });
      assert.lengthOf(outages, 1);
      const [found] = outages;
      assert.isAtMost(Math.abs(found!.startMs - outage[0]), found!.startWithinMs + 500);
      assert.isAtMost(Math.abs(found!.endMs - outage[1]), found!.endWithinMs + 1);
    },
  );

  it("counts repeated packets as loss, and not as an outage", () => {
    const { steps, outages } = recover({ oneWayMs: 50, kbit: 2_000, loseEvery: 25 });
    assert.deepStrictEqual(outages, []);
    assert.approximately(steps[20]!.lossPercent, 4, 1.5);
  });
});

describe("a trace from a server timeline", () => {
  const lines = [
    { connection: "a", openedAt: START, device: "phone", serverVersion: "1.0.0", compact: true },
    ["a", 0, 9_000, "snapshot", 900],
    ["a", 1_000, 200, "live", 400],
    ["a", 2_000, 50, "reply", null],
    ["a", 3_000, 200, "live", 8_400],
    ["a", 12_000, 200, "live", 400],
    { connection: "a", closedAt: START + 14_000, end: "client" },
  ];
  const workload = cutWorkload(
    readTimeline(lines.map((line) => JSON.stringify(line)).join("\n")),
    START,
    START + 13_000,
  )!;

  it("keeps what was sent and finds the silence, but no rate it could not see", () => {
    const observed = observeFrames(workload, START);
    const link = traceLink({ ...observed, from: START, to: START + 13_000 });
    assert.strictEqual(workload.frames.length, 5);
    assert.strictEqual(link.outages.length, 1);
    assert.approximately(link.outages[0]!.endMs, 9_000, link.outages[0]!.endWithinMs);
    assert.isTrue(link.steps.every(({ rate }) => rate === "atLeast"));
    const trace = {
      version: 1 as const,
      startedAt: "",
      seconds: 13,
      sources: ["timeline"],
      addressChangesMs: [],
      unknowns: [],
      ...link,
    };
    assert.isUndefined(playableSteps(trace, undefined));
    assert.isTrue(playableSteps(trace, 500)!.steps.every(({ kbit }) => kbit === 500));
  });

  it.each([
    ["the same numbers", {}, 0],
    ["a few percent off", { downBytes: 110_000, updateAgeMsP95: 1_300 }, 0],
    ["updates that arrive much sooner", { updateAgeMsMean: 150 }, 1],
    ["an outage that took longer to end", { worstAgeInOutageMs: 20_000 }, 0],
    ["disconnects the recording never had", { disconnects: 3 }, 1],
  ])("judges a replay with %s", (_, change, problems) => {
    const recorded = {
      downBytes: 100_000,
      updateAgeMsMean: 400,
      updateAgeMsP95: 1_000,
      disconnects: 0,
      worstAgeInOutageMs: 9_000,
    };
    const verdict = compareToRecording(recorded, [{ ...recorded, ...change }]);
    assert.lengthOf(verdict.problems, problems);
  });
});
