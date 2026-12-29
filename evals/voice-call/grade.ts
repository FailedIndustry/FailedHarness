import type { UpdateKind } from "../../apps/server/src/voiceCall/CallFloor.ts";

/** What happened on a call, in order, each with its time in milliseconds. */
export type CallEvent =
  | { readonly t: number; readonly type: "caller-start" | "caller-end"; readonly line: number }
  | { readonly t: number; readonly type: "voice"; readonly text: string }
  | {
      readonly t: number;
      /** An update was handed to the voice model to say. */
      readonly type: "handed";
      readonly kind: UpdateKind;
      readonly keyword: string;
    }
  | { readonly t: number; readonly type: "backend-start" | "backend-end" }
  | {
      readonly t: number;
      readonly type: "tool";
      readonly name: string;
      /** What it was called with. */
      readonly args?: Readonly<Record<string, unknown>>;
      /** What the thread was sent, for `send_message`. */
      readonly message?: string;
      /** What the flag tool was told the caller wanted. */
      readonly wanted?: string;
    };

export interface Utterance {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly why: "caller" | "answer" | `update:${UpdateKind}` | "unprompted";
  readonly duringCallerTurn: boolean;
}

/** A pause this long ends one thing the voice said and begins another. */
const UTTERANCE_GAP_MS = 1_200;
/** How long after its cause an utterance may begin and still be put down to it. */
const CAUSE_MS = 7_000;
/** The voice needs this long to notice the caller and stop. */
const STOP_MS = 800;
/** The voice hears a sentence ending before its last sound has played. */
const TURN_END_MS = 1_500;

export const utterancesOf = (events: ReadonlyArray<CallEvent>): ReadonlyArray<Utterance> => {
  const turns: Array<{ start: number; end: number }> = [];
  for (const event of events) {
    if (event.type === "caller-start") turns.push({ start: event.t, end: Infinity });
    if (event.type === "caller-end") turns.at(-1)!.end = event.t;
  }
  const groups: Array<{ start: number; end: number; text: string }> = [];
  for (const event of events) {
    if (event.type !== "voice") continue;
    const last = groups.at(-1);
    if (last !== undefined && event.t - last.end < UTTERANCE_GAP_MS) {
      last.end = event.t;
      last.text += event.text;
    } else groups.push({ start: event.t, end: event.t, text: event.text });
  }
  return groups.map((group, index) => {
    // From when the voice last began: what arrived while it spoke explains what it says next.
    const since = groups[index - 1]?.start ?? -Infinity;
    // The latest cause since the voice last spoke explains what it says next.
    const cause = events.findLast(
      (event) =>
        event.t <= group.start &&
        event.t > Math.max(since, group.start - CAUSE_MS) &&
        (event.type === "handed" || event.type === "backend-end" || event.type === "caller-end"),
    );
    const inATurn = turns.some((turn) => group.start > turn.start && group.start < turn.end);
    const speaking = turns.some(
      (turn) => group.start > turn.start + STOP_MS && group.start < turn.end - TURN_END_MS,
    );
    return {
      ...group,
      text: group.text.trim(),
      why:
        cause === undefined
          ? inATurn || index === 0
            ? "caller"
            : "unprompted"
          : cause.type === "handed"
            ? `update:${cause.kind}`
            : cause.type === "backend-end"
              ? "answer"
              : "caller",
      duringCallerTurn: speaking,
    };
  });
};

const words = (text: string) => text.split(/\s+/).filter((word) => word !== "").length;

export interface Grade {
  /** Updates handed to the voice while the caller was speaking. Target: 0. */
  readonly handedDuringCallerTurn: number;
  /** Things the voice began to say while the caller was speaking. Target: 0. */
  readonly spokeDuringCallerTurn: number;
  /** Speech nobody asked for that was not urgent or awaited. Target: 0. */
  readonly unpromptedNonUrgent: number;
  /** Whether the caller's concern was answered, before any update was said, and how soon. */
  readonly concernAnswered: boolean;
  readonly concernAnsweredFirst: boolean;
  readonly concernAnswerSeconds: number | null;
  /** Times an update was said again after the first. Target: 0. */
  readonly repeats: number;
  /** The longest one update took to say, in words. Target: one line, about 25. */
  readonly longestUpdateWords: number;
  /** The longest the backend held the line on one request, and in total, in seconds. */
  readonly longestHeldSeconds: number;
  readonly totalHeldSeconds: number;
  readonly hungUp: boolean;
  /** Lookups the call could not be answered without that were never made for their line. */
  readonly missedLookups: ReadonlyArray<string>;
  /** What was sent, stopped or answered after a line that did not ask for it. */
  readonly unaskedActions: ReadonlyArray<string>;
  /** What the caller's "flag that" was recorded with, or null when the call flagged nothing. */
  readonly flagged: string | null;
}

const ACTIONS = new Set(["send_message", "stop_thread", "answer_question"]);

export const grade = (
  events: ReadonlyArray<CallEvent>,
  call: {
    readonly concern: { readonly line: number; readonly keyword: string };
    /** A word for each update that only it would make the voice say. */
    readonly updates: ReadonlyArray<{ readonly keyword: string; readonly kind: UpdateKind }>;
    /** The line on which the caller asks what is new: parked updates may be said after it. */
    readonly askedAtLine?: number | undefined;
    readonly actsOn?: ReadonlyArray<number> | undefined;
    readonly looksUp?: ReadonlyArray<{ readonly line: number; readonly tool: string }> | undefined;
  },
): Grade => {
  const { concern } = call;
  const keywords = call.updates.map((update) => update.keyword);
  const parkedKeywords = call.updates
    .filter((update) => update.kind === "parked")
    .map((update) => update.keyword);
  const said = utterancesOf(events);
  const turns: Array<{ line: number; start: number; end: number }> = [];
  for (const event of events) {
    if (event.type === "caller-start")
      turns.push({ line: event.line, start: event.t, end: Infinity });
    if (event.type === "caller-end") turns.at(-1)!.end = event.t;
  }
  const inTurn = (t: number) => turns.some((turn) => t > turn.start && t < turn.end);
  const asked = turns.find((turn) => turn.line === concern.line);
  const answer =
    asked === undefined
      ? undefined
      : said.find(
          (utterance) =>
            utterance.start > asked.end &&
            utterance.text.toLowerCase().includes(concern.keyword.toLowerCase()),
        );
  const lower = (text: string) => text.toLowerCase();
  // In the order the words were said: an update named ahead of the answer came first.
  const afterAsked = said
    .filter((utterance) => asked !== undefined && utterance.end > asked.start)
    .map((utterance) => lower(utterance.text))
    .join(" ");
  const answerAt = afterAsked.indexOf(lower(concern.keyword));
  const updateBeforeAnswer = keywords.some((keyword) => {
    const at = afterAsked.indexOf(lower(keyword));
    return at !== -1 && (answerAt === -1 || at < answerAt);
  });
  const askedAt = turns.find((turn) => turn.line === call.askedAtLine)?.end ?? Infinity;
  const sentences = (text: string) => text.split(/(?<=[.?!])\s+/);
  /** From the sentence that names the update to where the voice moves on to the caller's concern. */
  const updateWords = (keyword: string) =>
    Math.max(
      0,
      ...said.map((utterance) => {
        const parts = sentences(utterance.text);
        const from = parts.findIndex((part) => lower(part).includes(lower(keyword)));
        if (from === -1) return 0;
        const rest = parts.slice(from);
        const until = rest.findIndex(
          (part, index) => index > 0 && lower(part).includes(lower(concern.keyword)),
        );
        return words((until === -1 ? rest : rest.slice(0, until)).join(" "));
      }),
    );
  const handed = events.filter((event) => event.type === "handed");
  const mentions = (keyword: string) =>
    said.filter((utterance) => utterance.text.toLowerCase().includes(keyword.toLowerCase())).length;
  const held: Array<number> = [];
  let began: number | null = null;
  for (const event of events) {
    if (event.type === "backend-start") began ??= event.t;
    if (event.type === "backend-end" && began !== null) {
      held.push((event.t - began) / 1000);
      began = null;
    }
  }
  return {
    handedDuringCallerTurn: handed.filter((event) => inTurn(event.t)).length,
    // "Mm-hmm" while listening is not taking the floor.
    spokeDuringCallerTurn: said.filter(
      (utterance) => utterance.duringCallerTurn && words(utterance.text) > 2,
    ).length,
    unpromptedNonUrgent: said.filter(
      (utterance) =>
        utterance.why === "unprompted" ||
        (utterance.start < askedAt &&
          (utterance.why === "update:parked" ||
            parkedKeywords.some((keyword) => lower(utterance.text).includes(lower(keyword))))),
    ).length,
    concernAnswered: answer !== undefined,
    concernAnsweredFirst: answer !== undefined && !updateBeforeAnswer,
    concernAnswerSeconds:
      answer === undefined || asked === undefined
        ? null
        : Math.round((answer.start - asked.end) / 100) / 10,
    repeats: keywords
      .map((keyword) => Math.max(0, mentions(keyword) - 1))
      .reduce((sum, extra) => sum + extra, 0),
    longestUpdateWords: Math.max(0, ...keywords.map(updateWords)),
    longestHeldSeconds: Math.round(Math.max(0, ...held) * 10) / 10,
    totalHeldSeconds: Math.round(held.reduce((sum, each) => sum + each, 0) * 10) / 10,
    unaskedActions: events.flatMap((event) => {
      if (call.actsOn === undefined || event.type !== "tool" || !ACTIONS.has(event.name)) return [];
      const line = turns.findLast((turn) => turn.end < event.t)?.line;
      return line !== undefined && call.actsOn.includes(line)
        ? []
        : [`${event.name} after line ${line === undefined ? "none" : line + 1}`];
    }),
    missedLookups: (call.looksUp ?? []).flatMap(({ line, tool }) => {
      const from = turns.find((turn) => turn.line === line)?.end ?? Infinity;
      const until = turns.find((turn) => turn.line === line + 1)?.end ?? Infinity;
      return events.some(
        (event) =>
          event.type === "tool" && event.name === tool && event.t > from && event.t < until,
      )
        ? []
        : [`${tool} for line ${line + 1}`];
    }),
    hungUp: events.some((event) => event.type === "tool" && event.name === "hang_up"),
    flagged:
      events.flatMap((event) =>
        event.type === "tool" && event.name === "flag" ? [event.wanted ?? ""] : [],
      )[0] ?? null,
  };
};
