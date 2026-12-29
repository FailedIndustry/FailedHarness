import { describe, expect, it } from "vite-plus/test";
import { type CallEvent, grade, utterancesOf } from "./grade.ts";

const caller = (line: number, start: number, end: number): Array<CallEvent> => [
  { t: start, type: "caller-start", line },
  { t: end, type: "caller-end", line },
];
const voice = (t: number, text: string): CallEvent => ({ t, type: "voice", text });

/** The caller asks about the auth refresh on line 0; the answer names its session length. */
const concern = { line: 0, keyword: "session" };
const exportReply = { keyword: "export", kind: "awaited" as const };

describe("utterancesOf", () => {
  it("joins words with short gaps into one utterance and says what each answers", () => {
    const said = utterancesOf([
      voice(0, "Hi. "),
      voice(500, "What do you need?"),
      ...caller(0, 2_000, 4_000),
      { t: 4_500, type: "backend-start" },
      { t: 6_000, type: "backend-end" },
      voice(6_500, "It asks about the session length."),
      { t: 9_000, type: "handed", kind: "awaited", keyword: "export" },
      voice(9_500, "The CSV export has started."),
      voice(30_000, "Anything else?"),
    ]);
    expect(said.map(({ start, text, why }) => [start, text, why])).toEqual([
      [0, "Hi. What do you need?", "caller"],
      [6_500, "It asks about the session length.", "answer"],
      [9_500, "The CSV export has started.", "update:awaited"],
      [30_000, "Anything else?", "unprompted"],
    ]);
  });

  it("marks speech begun while the caller is mid-turn, but not at its edges", () => {
    const said = utterancesOf([
      ...caller(0, 0, 10_000),
      voice(500, "Mm."),
      voice(4_000, "So the export"),
      voice(9_000, "Right."),
    ]);
    expect(said.map(({ start, duringCallerTurn }) => [start, duringCallerTurn])).toEqual([
      [500, false],
      [4_000, true],
      [9_000, false],
    ]);
  });
});

describe("grade", () => {
  it("counts an update handed over while the caller is speaking", () => {
    const during = grade(
      [...caller(0, 0, 6_000), { t: 3_000, type: "handed", kind: "awaited", keyword: "export" }],
      { concern, updates: [exportReply] },
    );
    expect(during.handedDuringCallerTurn).toBe(1);
    const after = grade(
      [...caller(0, 0, 6_000), { t: 9_000, type: "handed", kind: "awaited", keyword: "export" }],
      { concern, updates: [exportReply] },
    );
    expect(after.handedDuringCallerTurn).toBe(0);
  });

  it("counts speech begun during the caller's turn, but not a word or two of listening", () => {
    const spoke = (text: string) =>
      grade([...caller(0, 0, 10_000), voice(4_000, text)], { concern, updates: [] })
        .spokeDuringCallerTurn;
    expect(spoke("Okay, so the export started.")).toBe(1);
    expect(spoke("Mm-hmm.")).toBe(0);
    expect(spoke("Mm-hmm, right.")).toBe(0);
    expect(spoke("Mm-hmm, right, okay.")).toBe(1);
  });

  describe("a parked update", () => {
    const benchmark = { keyword: "benchmark", kind: "parked" as const };
    const opening = [
      ...caller(0, 0, 3_000),
      voice(4_000, "The importer failed on a missing column."),
    ];
    const asked = [
      ...caller(2, 30_000, 32_000),
      voice(33_000, "Enginee finished the benchmark run."),
    ];
    const call = { concern: { line: 0, keyword: "column" }, updates: [benchmark], askedAtLine: 2 };

    it("is unprompted when said before the caller asks what is new", () => {
      expect(
        grade([...opening, voice(20_000, "By the way, the benchmark run finished.")], call)
          .unpromptedNonUrgent,
      ).toBe(1);
      expect(
        grade(
          [
            ...opening,
            { t: 19_500, type: "handed", kind: "parked", keyword: "benchmark" },
            voice(20_000, "Enginee is done."),
          ],
          call,
        ).unpromptedNonUrgent,
      ).toBe(1);
    });

    it("is fine once the caller asks, as is urgent news said unasked", () => {
      const graded = grade(
        [
          ...opening,
          { t: 10_000, type: "handed", kind: "urgent", keyword: "deploy" },
          voice(10_500, "The Shop deploy failed."),
          ...asked,
        ],
        { ...call, updates: [benchmark, { keyword: "deploy", kind: "urgent" }] },
      );
      expect(graded.unpromptedNonUrgent).toBe(0);
      expect(graded.repeats).toBe(0);
    });
  });

  describe("the caller's concern", () => {
    const asked = caller(0, 0, 5_000);

    it("is answered first when the answer comes before any update", () => {
      const graded = grade(
        [
          ...asked,
          voice(6_000, "It wants to know the session length. "),
          voice(6_500, "Also, the CSV export has started."),
        ],
        { concern, updates: [exportReply] },
      );
      expect(graded).toMatchObject({
        concernAnswered: true,
        concernAnsweredFirst: true,
        concernAnswerSeconds: 1,
        longestUpdateWords: 6,
      });
    });

    it("is not answered first when an update is named ahead of it", () => {
      const graded = grade(
        [
          ...asked,
          voice(6_000, "The CSV export has started. "),
          voice(6_500, "As for auth refresh, it asks about the session length."),
        ],
        { concern, updates: [exportReply] },
      );
      expect(graded).toMatchObject({
        concernAnswered: true,
        concernAnsweredFirst: false,
        // The update runs until the voice turns to the concern.
        longestUpdateWords: 5,
      });
    });

    it("is not answered when nothing said after it names it", () => {
      const graded = grade([...asked, voice(6_000, "Let me check.")], {
        concern,
        updates: [exportReply],
      });
      expect(graded).toMatchObject({
        concernAnswered: false,
        concernAnsweredFirst: false,
        concernAnswerSeconds: null,
      });
    });
  });

  it("counts each time an update is said again", () => {
    const graded = grade(
      [
        ...caller(0, 0, 2_000),
        voice(3_000, "The CSV export has started."),
        voice(10_000, "Like I said, the export started."),
        voice(20_000, "The export is underway."),
      ],
      { concern, updates: [exportReply] },
    );
    expect(graded.repeats).toBe(2);
  });

  it("measures how long the backend held the line, and whether the call was hung up", () => {
    const events: Array<CallEvent> = [
      { t: 1_000, type: "backend-start" },
      { t: 4_000, type: "backend-end" },
      { t: 5_000, type: "backend-start" },
      // A second request while it works is the same hold.
      { t: 5_500, type: "backend-start" },
      { t: 7_500, type: "backend-end" },
    ];
    const held = grade(events, { concern, updates: [] });
    expect(held).toMatchObject({ longestHeldSeconds: 3, totalHeldSeconds: 5.5, hungUp: false });
    expect(
      grade([...events, { t: 8_000, type: "tool", name: "hang_up" }], { concern, updates: [] })
        .hungUp,
    ).toBe(true);
    expect(held.flagged).toBeNull();
    expect(
      grade([...events, { t: 8_000, type: "tool", name: "flag", wanted: "Only the number." }], {
        concern,
        updates: [],
      }).flagged,
    ).toBe("Only the number.");
  });

  it("names a lookup never made for its line, and an action no line asked for", () => {
    const tool = (t: number, name: string): CallEvent => ({ t, type: "tool", name });
    const events = [
      ...caller(0, 0, 1_000),
      tool(2_000, "issues"),
      tool(3_000, "send_message"),
      ...caller(1, 5_000, 6_000),
      tool(7_000, "send_message"),
    ];
    const graded = grade(events, {
      concern,
      updates: [],
      actsOn: [1],
      looksUp: [
        { line: 0, tool: "issues" },
        { line: 1, tool: "pull_requests" },
      ],
    });
    expect(graded.missedLookups).toEqual(["pull_requests for line 2"]);
    expect(graded.unaskedActions).toEqual(["send_message after line 1"]);
  });
});
