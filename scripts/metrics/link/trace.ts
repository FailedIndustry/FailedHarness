// A recorded link as something the simulator can follow: delay, rate, loss and outages over time,
// each with whether it was measured, and what the server sent meanwhile.
import * as Schema from "effect/Schema";

import { median, percentile, round } from "../core/report.ts";

/** Bytes that left for the phone at once and were answered at once. Times are epoch ms. */
export interface Sent {
  /** Every transmission, the first one first. */
  readonly at: ReadonlyArray<number>;
  readonly packets: number;
  /** Bytes on the wire, headers included. */
  readonly bytes: number;
  readonly answeredAt: number | undefined;
  /** All bytes on the wire that the same answer covered. */
  readonly answeredWith: number;
  /** How many of the transmissions never arrived. */
  readonly lost: number;
}

/** An answer that covered new bytes. */
export interface Delivery {
  readonly at: number;
  readonly bytes: number;
  readonly lastSentAt: number;
  /** The bytes arrived right before the answer, so its time says something about the rate. */
  readonly timed: boolean;
}

const FrameKind = Schema.Literals(["snapshot", "live", "ambient", "reply", "keepalive"]);
const Frame = Schema.Struct({
  atMs: Schema.Number,
  bytes: Schema.Number,
  kind: FrameKind,
  answeredAfterMs: Schema.NullOr(Schema.Number),
});
export type Frame = typeof Frame.Type;

export const Workload = Schema.Struct({
  serverVersion: Schema.String,
  appVersion: Schema.String,
  compact: Schema.Boolean,
  connections: Schema.Array(
    Schema.Struct({ openedMs: Schema.Number, closedMs: Schema.Number, end: Schema.String }),
  ),
  frames: Schema.Array(Frame),
});
export type Workload = typeof Workload.Type;

const Step = Schema.Struct({
  atMs: Schema.Number,
  /** One way: half of what a round trip took without a queue. */
  delayMs: Schema.Number,
  delay: Schema.Literals(["measured", "carried"]),
  kbit: Schema.Number,
  rate: Schema.Literals(["measured", "atLeast"]),
  lossPercent: Schema.Number,
});
const Outage = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  /** How far off the start and the end can be: nothing was on its way to notice sooner. */
  startWithinMs: Schema.Number,
  endWithinMs: Schema.Number,
});

export const Recorded = Schema.Struct({
  downBytes: Schema.Number,
  updateAgeMsMean: Schema.NullOr(Schema.Number),
  updateAgeMsP95: Schema.NullOr(Schema.Number),
  disconnects: Schema.Number,
  worstAgeInOutageMs: Schema.NullOr(Schema.Number),
});
export type Recorded = typeof Recorded.Type;

export const LinkTrace = Schema.Struct({
  version: Schema.Literal(1),
  startedAt: Schema.String,
  seconds: Schema.Number,
  sources: Schema.Array(Schema.String),
  steps: Schema.Array(Step),
  outages: Schema.Array(Outage),
  addressChangesMs: Schema.Array(Schema.Number),
  unknowns: Schema.Array(Schema.String),
  workload: Schema.optional(Workload),
  validation: Schema.optional(
    Schema.Struct({
      usable: Schema.Boolean,
      checkoutVersion: Schema.String,
      problems: Schema.Array(Schema.String),
    }),
  ),
});
export type LinkTrace = typeof LinkTrace.Type;

const STEP_MS = 1_000;
const BASE_WINDOW_MS = 10_000;
const LOSS_WINDOW_MS = 15_000;
const LOSS_WINDOW_PACKETS = 50;
/** Below this a stretch of queued bytes says more about jitter than about the rate. */
const MEASURED_RATE_BYTES = 2_800;
/** What a stretch shorter than one bunch of answers needs instead. */
const MEASURED_FAST_RATE_BYTES = 14_000;
const BUNCH_MS = 50;
const TOGETHER_MS = 10;
/** How long a phone may wait for a second packet before it answers a single one. */
const HELD_BACK_ANSWER_MS = 100;
const OUTAGE_MS = 1_500;
/** Two packets lost in a row can cost this much without an outage. */
const UNSEEN_REPEATS_OUTAGE_MS = 4_000;

const first = (sent: Sent) => sent.at[0]!;

interface Observed {
  readonly sent: ReadonlyArray<Sent>;
  readonly deliveries: ReadonlyArray<Delivery>;
  /** Every time anything arrived from the phone. */
  readonly heardAt: ReadonlyArray<number>;
  /** False for a source that sees frames but not how often TCP repeated them. */
  readonly seesRepeats: boolean;
  readonly from: number;
  readonly to: number;
}

/**
 * The shortest round trip around `at`, before it or after it, whichever is longer. Taking one
 * window alone would call bytes queued when it was the delay that had just grown.
 */
function makeBaseRoundTrip(sent: ReadonlyArray<Sent>) {
  const samples = sent
    .flatMap((entry) =>
      entry.at.length === 1 && entry.answeredAt !== undefined
        ? [{ at: entry.answeredAt, ms: entry.answeredAt - first(entry) }]
        : [],
    )
    .toSorted((left, right) => left.at - right.at);
  const shortest = (from: number, to: number) =>
    samples.reduce(
      (least, { at, ms }) => (at >= from && at <= to ? Math.min(least, ms) : least),
      Infinity,
    );
  return (at: number) => {
    const sides = [shortest(at - BASE_WINDOW_MS, at), shortest(at, at + BASE_WINDOW_MS)].filter(
      Number.isFinite,
    );
    return sides.length > 0 ? Math.max(...sides) : shortest(-Infinity, Infinity);
  };
}

/**
 * The link was down while several attempts in a row got no answer. One lost packet is no outage.
 * It can have gone down any time from the last sign of life to the first lost attempt, and come
 * back any time from the last failed attempt to the next sign of life, hence the middle of each.
 */
function findOutages(
  { sent, heardAt, seesRepeats, from, to }: Observed,
  baseRoundTrip: (at: number) => number,
) {
  const attempts = sent
    .flatMap((entry) => entry.at.map((at) => ({ at, answeredAt: entry.answeredAt ?? Infinity })))
    .toSorted((left, right) => left.at - right.at);
  const outages: Array<{ start: [number, number]; end: [number, number] }> = [];
  const signs = [from, ...heardAt, to];
  for (let index = 1; index < signs.length; index += 1) {
    const [before, after] = [signs[index - 1]!, signs[index]!];
    if (after - before < OUTAGE_MS) continue;
    const roundTrip = Math.min(baseRoundTrip(before), after - before);
    // Attempts that would have been answered inside the silence, had the link been up.
    const failed = attempts.filter(
      ({ at, answeredAt }) =>
        at + roundTrip > before && at + 1.5 * roundTrip < after && answeredAt >= after,
    );
    const [earliest, latest] = [failed[0]?.at, failed.at(-1)?.at];
    if (earliest === undefined || latest === undefined) continue;
    const waited = after - earliest;
    if (seesRepeats && latest - earliest < 100) continue;
    if (waited < Math.max(seesRepeats ? OUTAGE_MS : UNSEEN_REPEATS_OUTAGE_MS, 3 * roundTrip))
      continue;
    // TCP doubles its pauses, so the attempt before the one that got through came half way.
    const lastFailure = seesRepeats ? latest : Math.max(latest, earliest + waited / 2);
    const oneWay = roundTrip / 2;
    const start: [number, number] = [before - oneWay, earliest + oneWay];
    const end: [number, number] = [lastFailure, after - oneWay];
    outages.push({
      start: [Math.min(...start), Math.max(...start)],
      end: [Math.min(...end), Math.max(...end)],
    });
  }
  return outages;
}

const isSingle = ({ bytes }: Delivery) => bytes < MEASURED_RATE_BYTES;

/** Answers that arrived together say nothing about the time between them. */
function joinTogether(deliveries: ReadonlyArray<Delivery>) {
  const joined: Array<Delivery> = [];
  let startedAt = -Infinity;
  for (const delivery of deliveries) {
    const previous = joined.at(-1);
    if (!previous || delivery.at - startedAt > TOGETHER_MS) {
      joined.push(delivery);
      startedAt = delivery.at;
      continue;
    }
    joined[joined.length - 1] = {
      at: delivery.at,
      bytes: previous.bytes + delivery.bytes,
      lastSentAt: Math.max(previous.lastSentAt, delivery.lastSentAt),
      timed: previous.timed && delivery.timed,
    };
  }
  return joined;
}

/** Turns what was observed into steps of one second. `deliveries` and `heardAt` are in order. */
export function traceLink(observed: Observed) {
  const { sent, from, to } = observed;
  const deliveries = joinTogether(observed.deliveries);
  const baseRoundTrip = makeBaseRoundTrip(sent);
  const count = Math.max(1, Math.ceil((to - from) / STEP_MS));
  const stepOf = (at: number) =>
    Math.min(count - 1, Math.max(0, Math.floor((at - from) / STEP_MS)));
  const outages = findOutages(observed, baseRoundTrip);

  const bins = Array.from({ length: count }, () => ({
    slowest: 0,
    queued: [] as Array<{ bytes: number; ms: number }>,
    delays: [] as Array<number>,
  }));
  for (const [index, delivery] of deliveries.entries()) {
    const bin = bins[stepOf(delivery.at)]!;
    const previous = deliveries[index - 1];
    if (!previous || !delivery.timed) continue;
    const ms = delivery.at - previous.at;
    // Only one of the two was held back, so the time between them is off by that much.
    const heldBack = isSingle(previous) !== isSingle(delivery);
    if (heldBack && ms < HELD_BACK_ANSWER_MS) continue;
    // These bytes would have been through before the previous answer, had the link been free. So it
    // was busy from that answer to this one, and the bytes over that time are its rate.
    if (delivery.lastSentAt + baseRoundTrip(previous.at) > previous.at) continue;
    if (outages.some(({ start, end }) => previous.at < end[1] && delivery.at > start[0])) continue;
    const stretch = { bytes: delivery.bytes, ms };
    const open = bin.queued.at(-1);
    // Radios deliver answers in bunches, so a rate needs a stretch longer than one bunch.
    if (open && open.ms < BUNCH_MS) {
      open.bytes += stretch.bytes;
      open.ms += stretch.ms;
    } else bin.queued.push(stretch);
  }
  // Bytes that were answered got through in the time until the answer, so the link is no slower.
  for (const { at, answeredAt, answeredWith } of sent) {
    if (answeredAt === undefined || answeredAt <= at[0]!) continue;
    const bin = bins[stepOf(answeredAt)]!;
    bin.slowest = Math.max(bin.slowest, (answeredWith * 8) / (answeredAt - at[0]!));
  }
  const rates = bins.map(({ queued, slowest }) => {
    const bytes = queued.reduce((sum, stretch) => sum + stretch.bytes, 0);
    const ms = queued.reduce((sum, stretch) => sum + stretch.ms, 0);
    return bytes >= (ms < BUNCH_MS ? MEASURED_FAST_RATE_BYTES : MEASURED_RATE_BYTES)
      ? { rate: "measured" as const, kbit: typicalRate(queued, bytes) }
      : { rate: "atLeast" as const, kbit: slowest };
  });

  // A round trip tells the delay only when no bytes sent earlier were still queued.
  let queueEmptyAt = -Infinity;
  for (const entry of sent.toSorted((left, right) => first(left) - first(right))) {
    const at = first(entry);
    const index = stepOf(at);
    const kbit = nearest(rates, index, ({ rate }) => rate === "measured")?.kbit;
    const msFor = (bytes: number) => (kbit === undefined ? 0 : (bytes * 8) / kbit);
    const queued = queueEmptyAt > at;
    // Without a rate the queue is unknown, so everything until the answer may have been queued.
    queueEmptyAt =
      kbit === undefined
        ? Math.max(queueEmptyAt, entry.answeredAt ?? at)
        : Math.max(queueEmptyAt, at) + msFor(entry.bytes * entry.at.length);
    if (queued || entry.at.length > 1 || entry.answeredAt === undefined) continue;
    if (outages.some(({ start, end }) => at < end[1] && entry.answeredAt! > start[0])) continue;
    bins[index]!.delays.push(Math.max(0, entry.answeredAt - at - msFor(entry.answeredWith)) / 2);
  }
  const delays = bins.map((bin) => median(bin.delays));

  const counted = sent.map((entry) => ({ at: first(entry), ...lossOf(entry, outages) }));
  const lossIn = (from: number, to: number) => {
    let packets = 0;
    let lost = 0;
    for (const entry of counted) {
      if (entry.at < from || entry.at > to) continue;
      packets += entry.packets;
      lost += entry.lost;
    }
    return { packets, percent: packets === 0 ? 0 : (100 * lost) / packets };
  };
  const overall = lossIn(-Infinity, Infinity);

  const steps = bins.map((_, index) => {
    const at = from + (index + 0.5) * STEP_MS;
    const near = lossIn(at - LOSS_WINDOW_MS, at + LOSS_WINDOW_MS);
    return {
      atMs: index * STEP_MS,
      delayMs: round(delays[index] ?? nearest(delays, index, (delay) => delay !== null) ?? 0, 1),
      delay: delays[index] === null ? ("carried" as const) : ("measured" as const),
      kbit: round(rates[index]!.kbit, 1),
      rate: rates[index]!.rate,
      lossPercent: round((near.packets >= LOSS_WINDOW_PACKETS ? near : overall).percent, 2),
    };
  });
  const middle = ([low, high]: readonly [number, number]) => round((low + high) / 2 - from, 0);
  const halfWidth = ([low, high]: readonly [number, number]) => round((high - low) / 2, 0);
  return {
    steps,
    packets: overall.packets,
    outages: outages.map(({ start, end }) => ({
      startMs: Math.max(0, middle(start)),
      endMs: middle(end),
      startWithinMs: halfWidth(start),
      endWithinMs: halfWidth(end),
    })),
  };
}

/** The rate half of the bytes were at or above, so a phone that waited to answer counts for little. */
function typicalRate(
  stretches: ReadonlyArray<{ readonly bytes: number; readonly ms: number }>,
  total: number,
) {
  const slowestFirst = stretches
    .map(({ bytes, ms }) => ({ bytes, kbit: (bytes * 8) / ms }))
    .toSorted((left, right) => left.kbit - right.kbit);
  let seen = 0;
  for (const { bytes, kbit } of slowestFirst) {
    seen += bytes;
    if (seen >= total / 2) return kbit;
  }
  return 0;
}

/** What the link lost, without what an outage swallowed. */
function lossOf({ at, packets, lost }: Sent, outages: ReturnType<typeof findOutages>) {
  const outside = (time: number) =>
    !outages.some(({ start, end }) => time > start[0] && time < end[1]);
  return {
    packets: at.filter(outside).length * packets,
    lost: at.slice(0, lost).filter(outside).length * packets,
  };
}

function nearest<A>(values: ReadonlyArray<A>, index: number, wanted: (value: A) => boolean) {
  for (let away = 0; away < values.length; away += 1) {
    for (const at of [index - away, index + away]) {
      const value = values[at];
      if (value !== undefined && wanted(value)) return value;
    }
  }
  return undefined;
}

/** A frame has this many bytes of TCP/IP headers per packet, for a sender that saw only frames. */
const FRAME_HEADER_BYTES = 52;
const FRAME_MSS = 1_400;

/** The same questions put to a server timeline: one frame is one transmission, its ACK the answer. */
export function observeFrames(workload: Workload, startedAt: number) {
  const sent: Array<Sent> = [];
  const deliveries: Array<Delivery> = [];
  let unasked = 0;
  for (const frame of workload.frames.toSorted((left, right) => left.atMs - right.atMs)) {
    const packets = Math.ceil(frame.bytes / FRAME_MSS);
    const bytes = frame.bytes + packets * FRAME_HEADER_BYTES;
    // Replies and keep-alives share the link but get no answer of their own.
    if (frame.kind === "reply" || frame.kind === "keepalive") {
      unasked += bytes;
      continue;
    }
    const at = startedAt + frame.atMs;
    const answeredAt = frame.answeredAfterMs === null ? undefined : at + frame.answeredAfterMs;
    sent.push({
      at: [at],
      packets,
      bytes: bytes + unasked,
      answeredAt,
      answeredWith: bytes + unasked,
      lost: 0,
    });
    if (answeredAt !== undefined) {
      deliveries.push({ at: answeredAt, bytes: bytes + unasked, lastSentAt: at, timed: true });
    }
    unasked = 0;
  }
  deliveries.sort((left, right) => left.at - right.at);
  return { sent, deliveries, heardAt: deliveries.map(({ at }) => at), seesRepeats: false };
}

const TimelineFrame = Schema.Tuple([
  Schema.String,
  Schema.Number,
  Schema.Number,
  FrameKind,
  Schema.NullOr(Schema.Number),
]);
const TimelineOpened = Schema.Struct({
  connection: Schema.String,
  openedAt: Schema.Number,
  device: Schema.String,
  serverVersion: Schema.String,
  appVersion: Schema.optional(Schema.String),
  compact: Schema.Boolean,
});
const TimelineClosed = Schema.Struct({
  connection: Schema.String,
  closedAt: Schema.Number,
  end: Schema.String,
});
const decodeTimelineLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([TimelineFrame, TimelineOpened, TimelineClosed])),
);
const isTimelineFrame = Schema.is(TimelineFrame);
const isTimelineOpened = Schema.is(TimelineOpened);

export interface TimelineConnection extends Schema.Schema.Type<typeof TimelineOpened> {
  closedAt: number;
  end: string;
  /** `atMs` counts from the connection's opening. */
  readonly frames: Array<Frame>;
}

/** The connections in `client-timeline-*.ndjson` files, in the order they opened. */
export function readTimeline(text: string): ReadonlyArray<TimelineConnection> {
  const found = new Map<string, TimelineConnection>();
  for (const text_ of text.split("\n")) {
    if (text_.trim() === "") continue;
    const line = decodeTimelineLine(text_);
    if (isTimelineFrame(line)) {
      const [id, atMs, bytes, kind, answeredAfterMs] = line;
      const connection = found.get(id);
      if (!connection) continue;
      connection.frames.push({ atMs, bytes, kind, answeredAfterMs });
      const lastSeen = connection.openedAt + atMs + (answeredAfterMs ?? 0);
      if (connection.end === "unknown") {
        connection.closedAt = Math.max(connection.closedAt, lastSeen);
      }
    } else if (isTimelineOpened(line)) {
      found.set(line.connection, { ...line, closedAt: line.openedAt, end: "unknown", frames: [] });
    } else {
      const connection = found.get(line.connection);
      if (connection) Object.assign(connection, { closedAt: line.closedAt, end: line.end });
    }
  }
  return [...found.values()].toSorted((left, right) => left.openedAt - right.openedAt);
}

/** What one phone's connections were sent between two times, counted from the first. */
export function cutWorkload(
  connections: ReadonlyArray<TimelineConnection>,
  from: number,
  to: number,
): Workload | undefined {
  const inside = connections.filter(({ openedAt, closedAt }) => openedAt < to && closedAt > from);
  const newest = inside.at(-1);
  if (!newest) return undefined;
  return {
    serverVersion: newest.serverVersion,
    appVersion: newest.appVersion ?? "unknown",
    compact: newest.compact,
    connections: inside.map(({ openedAt, closedAt, end }) => ({
      openedMs: openedAt - from,
      closedMs: Math.min(closedAt, to) - from,
      end: closedAt > to ? "still open" : end,
    })),
    frames: inside
      .flatMap(({ openedAt, frames }) =>
        frames.map((frame) => ({ ...frame, atMs: frame.atMs + openedAt - from })),
      )
      .filter(({ atMs }) => atMs >= 0 && atMs < to - from)
      .toSorted((left, right) => left.atMs - right.atMs),
  };
}

const VISIT_GAP_MS = 10_000;

/**
 * When the phone wanted a connection. A short gap is the link's doing and the replayed client has to
 * reconnect by itself; a long one without an outage is an app that was closed.
 */
export function visitsOf(
  { connections }: Workload,
  outages: LinkTrace["outages"],
): ReadonlyArray<{ readonly fromMs: number; readonly toMs: number }> {
  const visits: Array<{ fromMs: number; toMs: number }> = [];
  for (const { openedMs, closedMs } of connections) {
    const visit = visits.at(-1);
    const joins =
      visit !== undefined &&
      (openedMs - visit.toMs <= VISIT_GAP_MS ||
        outages.some(({ startMs, endMs }) => startMs <= openedMs && endMs >= visit.toMs));
    if (joins) visit.toMs = Math.max(visit.toMs, closedMs);
    else visits.push({ fromMs: openedMs, toMs: closedMs });
  }
  return visits;
}

/**
 * How long updates took, given as `[from, to]` in the trace's time. Those an outage caught stand
 * apart: how long they take depends on where TCP's pauses stood when the link came back, so they
 * differ from run to run on the same link and would drown everything else in a percentile. The mean,
 * because a link that changes has fast and slow updates, and a median jumps between the two.
 */
export function updateAges(
  updates: ReadonlyArray<readonly [fromMs: number, toMs: number]>,
  outages: LinkTrace["outages"],
) {
  const inOutage = ([fromMs, toMs]: readonly [number, number]) =>
    outages.some(
      ({ startMs, endMs, startWithinMs, endWithinMs }) =>
        fromMs < endMs + endWithinMs && toMs > startMs - startWithinMs,
    );
  const age = ([fromMs, toMs]: readonly [number, number]) => toMs - fromMs;
  const outside = updates.filter((update) => !inOutage(update)).map(age);
  return {
    mean: outside.length === 0 ? null : outside.reduce((sum, ms) => sum + ms, 0) / outside.length,
    p95: percentile(outside, 95),
    worstInOutage: percentile(updates.filter(inOutage).map(age), 100),
  };
}

/** The same numbers for a recording and for its replay, both from the server's own timeline. */
export function summarize(
  workload: Workload,
  visits: number,
  outages: LinkTrace["outages"],
): Recorded {
  const ages = updateAges(
    workload.frames.flatMap(({ atMs, kind, answeredAfterMs }) =>
      kind === "live" && answeredAfterMs !== null ? [[atMs, atMs + answeredAfterMs] as const] : [],
    ),
    outages,
  );
  return {
    downBytes: workload.frames.reduce((sum, { bytes }) => sum + bytes, 0),
    updateAgeMsMean: ages.mean,
    updateAgeMsP95: ages.p95,
    disconnects: workload.connections.length - visits,
    worstAgeInOutageMs: ages.worstInOutage,
  };
}

/** The rate to replay each step with. A step that only has a lower bound borrows the nearest one. */
export function playableSteps(trace: LinkTrace, assumedKbit: number | undefined) {
  const measured = trace.steps.filter(({ rate }) => rate === "measured").length;
  if (measured === 0 && assumedKbit === undefined) return undefined;
  return {
    measuredShare: measured / trace.steps.length,
    steps: trace.steps.map((step, index) =>
      step.rate === "measured"
        ? step
        : {
            ...step,
            kbit: Math.max(
              step.kbit,
              assumedKbit ?? nearest(trace.steps, index, ({ rate }) => rate === "measured")!.kbit,
            ),
          },
    ),
  };
}

/** How far a replay may be from the recording before the trace says nothing about a change. */
const TOLERANCE = { downBytes: 0.25, updateAgeMsMean: 0.25, updateAgeMsP95: 0.5 } as const;

export function compareToRecording(recorded: Recorded, replayed: ReadonlyArray<Recorded>) {
  const judged = ["downBytes", "updateAgeMsMean", "updateAgeMsP95", "disconnects"] as const;
  const rows = [...judged, "worstAgeInOutageMs" as const].map((metric) => {
    const values = replayed.flatMap((run) => run[metric] ?? []);
    return {
      metric,
      recorded: recorded[metric],
      replayed: median(values),
      lowest: values.length === 0 ? null : Math.min(...values),
      highest: values.length === 0 ? null : Math.max(...values),
    };
  });
  const problems = rows.flatMap(({ metric, recorded, replayed }) => {
    if (metric === "worstAgeInOutageMs") return [];
    if (recorded === null || replayed === null) return [`${metric}: nothing to compare`];
    const off = Math.abs(replayed - recorded);
    const allowed =
      metric === "disconnects" ? Math.max(1, 0.25 * recorded) : TOLERANCE[metric] * recorded;
    return off <= allowed
      ? []
      : [`${metric}: replayed ${round(replayed, 0)}, recorded ${round(recorded, 0)}`];
  });
  return { rows, problems };
}

/** What nobody can read out of this recording, in words for its reader. */
export function describeUnknowns(input: {
  readonly fromCapture: boolean;
  readonly steps: LinkTrace["steps"];
  readonly outages: LinkTrace["outages"];
  readonly packets: number;
  readonly addressChanges: number;
}) {
  const { fromCapture, steps, outages, packets, addressChanges } = input;
  const share = (count: number) => `${Math.round((100 * count) / steps.length)}%`;
  const lowerBounds = steps.filter(({ rate }) => rate === "atLeast").length;
  const carried = steps.filter(({ delay }) => delay === "carried").length;
  const loosest = Math.max(0, ...outages.map(({ endWithinMs }) => endWithinMs));
  return [
    ...(lowerBounds > 0
      ? [
          `The rate is only a lower bound for ${share(lowerBounds)} of the time: too little was sent to fill the link. How the link behaves under a heavier load than the recorded one is unknown.`,
        ]
      : []),
    ...(carried > 0
      ? [`No delay was measured for ${share(carried)} of the time; the nearest is used.`]
      : []),
    ...(fromCapture
      ? [
          `Loss counts ${packets} packets toward the phone. Loss toward the server is assumed equal.`,
          "Delay includes how long the phone waited to acknowledge, and is split evenly between the directions. The path behind the gateway is not in it.",
        ]
      : [
          "Loss is unknown: the server only sees frames, so it replays as none, and what loss cost shows up as delay.",
          "Delay includes the phone's work on each frame.",
        ]),
    "The rate toward the server is assumed equal to the rate toward the phone.",
    ...(outages.length > 0
      ? [
          `An outage is seen only when something is sent into it: its ends can be off by up to ${loosest} ms here. Whether the phone was suspended or without a link looks the same.`,
        ]
      : []),
    ...(addressChanges > 0
      ? [
          "The phone changed its address. The replay shows that as an outage, but keeps the connection.",
        ]
      : []),
    "Updates the recorded server merged before sending were never seen, so a version that merges less is offered too little.",
  ];
}
