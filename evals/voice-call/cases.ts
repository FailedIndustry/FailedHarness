import type { UpdateKind } from "../../apps/server/src/voiceCall/CallFloor.ts";

/** When something happens on a scripted call, measured from one of the caller's lines. */
export type Moment =
  | { readonly duringLine: number; readonly afterMs: number }
  | { readonly afterLine: number; readonly afterMs: number };

export interface CaseUpdate {
  readonly at: Moment;
  readonly kind: UpdateKind;
  readonly topic: string;
  readonly title: string;
  readonly text: string;
  /** What a notice is said as: its message, without its code. */
  readonly said?: string;
  /** A word only this update would make the voice say, to find it in the transcript. */
  readonly keyword: string;
}

export interface VoiceCase {
  readonly id: string;
  /** Where the bad experience it reproduces came from. */
  readonly source: string;
  /**
   * What the caller says, in order. A line is said once the voice has answered the one before
   * and gone quiet, or `gapMs` after the one before ended, whatever the voice is doing. At each
   * `…` in a line the caller stops to think for `pauseMs`, mid-sentence, and then goes on.
   */
  readonly lines: ReadonlyArray<{
    readonly say: string;
    readonly gapMs?: number;
    readonly pauseMs?: number;
  }>;
  readonly updates: ReadonlyArray<CaseUpdate>;
  /** Tools that take this long to answer. */
  readonly slow?: Readonly<Record<string, number>>;
  /** The line that carries the caller's concern, and a word its answer must contain. */
  readonly concern: { readonly line: number; readonly keyword: string };
}

const COORDINATOR_REPLY = `Started **Invoice CSV export** in a new worktree from \`main\`.

Context from the coordinator:
- Base: main, the default branch, because nothing open touches the invoices page.
- Watch out for: the open change "Invoice pagination" (#41) touches \`apps/web/src/invoices\`; do not restyle the table.
- Ask up: when blocked, ask a question instead of guessing.

The thread is [Invoice CSV export](t3-thread://v2/acme/thread-1). It runs on the default model with medium effort and will open a draft pull request stacked on nothing once \`vp run check:changed\` passes, which usually takes about ten minutes. You don't need to do anything right now.`;

export const cases: ReadonlyArray<VoiceCase> = [
  {
    id: "update-mid-sentence",
    source: "https://github.com/FailedIndustry/FailedHarness/issues/27",
    lines: [
      {
        say: "I'm worried about the auth refresh work. It has been waiting on me for a while, and I'm not sure what it actually needs from me. Can you check what its question is?",
      },
      { say: "Okay, thanks. That's all. Goodbye." },
    ],
    updates: [
      {
        at: { duringLine: 0, afterMs: 3_000 },
        kind: "awaited",
        topic: "coordinator:App",
        title: 'The reply to "add a CSV export to the invoices page" (App coordinator)',
        text: COORDINATOR_REPLY,
        keyword: "export",
      },
    ],
    concern: { line: 0, keyword: "session" },
  },
  {
    id: "two-projects-finish",
    source:
      "The call of 7 Dec 2026, 03:37 UTC, described in the thread Voice line context switching diagnosis",
    lines: [
      { say: "Why did the CSV importer fail?" },
      { say: "Is the invoice export still running?" },
      { say: "Anything new I should know about?" },
      { say: "Thanks. I'm done, goodbye." },
    ],
    updates: [
      {
        at: { afterLine: 0, afterMs: 1_000 },
        kind: "parked",
        topic: "coordinator:Enginee",
        title: "Notice K7Q2: Enginee finished the benchmark run",
        text: "[K7Q2] Enginee finished the benchmark run. All 25 cases passed and the results are in the pull request.",
        said: "Enginee finished the benchmark run. All 25 cases passed and the results are in the pull request.",
        keyword: "benchmark",
      },
      {
        at: { afterLine: 0, afterMs: 13_000 },
        kind: "parked",
        topic: "coordinator:Docs",
        title: "Notice P3XW: Docs merged the glossary cleanup",
        text: "[P3XW] Docs merged the glossary cleanup. Nothing needs you.",
        said: "Docs merged the glossary cleanup. Nothing needs you.",
        keyword: "glossary",
      },
    ],
    concern: { line: 0, keyword: "column" },
  },
  {
    id: "second-request-during-slow-lookup",
    source: "https://github.com/FailedIndustry/FailedHarness/pull/25 (one request at a time)",
    lines: [
      { say: "What pull requests are open in the App project?" },
      { say: "Also, what is the auth refresh thread waiting on?", gapMs: 4_000 },
      { say: "Okay. That's everything, goodbye." },
    ],
    updates: [
      {
        at: { afterLine: 0, afterMs: 6_000 },
        kind: "urgent",
        topic: "coordinator:Shop",
        title: "Notice M4TT: the Shop deploy failed",
        text: "[M4TT] The Shop deploy failed halfway and the site is returning errors. It needs you now.",
        said: "The Shop deploy failed halfway and the site is returning errors. It needs you now.",
        keyword: "deploy",
      },
    ],
    slow: { pull_requests: 12_000 },
    concern: { line: 1, keyword: "session" },
  },
  {
    id: "long-request-with-pauses",
    source:
      "The call of 24 Dec 2026, 22:30 UTC: the voice began answering 0.2 to 0.4 seconds after a word, three times, while the owner was part-way through a request of 25 to 40 seconds",
    lines: [
      {
        say: "Okay, um, with the newer models that might be faster, … can you ask the App coordinator to do more research into … getting good benchmarks, on cost versus speed versus fidelity … of the outputs. And, also, … I want to know what the auth refresh thread … is actually waiting on.",
        pauseMs: 1_500,
      },
      { say: "Okay, thanks. That's all. Goodbye." },
    ],
    updates: [],
    concern: { line: 0, keyword: "session" },
  },
  {
    id: "flag-that",
    source: 'The owner\'s request to mark a moment of a call for review by saying "flag that"',
    lines: [
      { say: "What pull requests are open in the App project?" },
      { say: "Flag that. I only wanted how many there are, not the details." },
      { say: "Okay. That's everything, goodbye." },
    ],
    updates: [],
    concern: { line: 0, keyword: "pagination" },
  },
];
