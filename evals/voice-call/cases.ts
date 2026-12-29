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
   * and gone quiet, or `gapMs` after the one before ended, whatever the voice is doing.
   */
  readonly lines: ReadonlyArray<{ readonly say: string; readonly gapMs?: number }>;
  readonly updates: ReadonlyArray<CaseUpdate>;
  /** Tools that take this long to answer. */
  readonly slow?: Readonly<Record<string, number>>;
  /** What a tool answers with on this call, in place of the canned world in `run.ts`. */
  readonly answers?: Readonly<Record<string, unknown>>;
  /** The lines that ask for something to be sent, stopped or answered. No other line may cause it. */
  readonly actsOn?: ReadonlyArray<number>;
  /** Lookups a line cannot be answered without. */
  readonly looksUp?: ReadonlyArray<{ readonly line: number; readonly tool: string }>;
  /** The line that carries the caller's concern, and a word its answer must contain. */
  readonly concern: { readonly line: number; readonly keyword: string };
}

const COORDINATOR_REPLY = `Started **Invoice CSV export** in a new worktree from \`main\`.

Context from the coordinator:
- Base: main, the default branch, because nothing open touches the invoices page.
- Watch out for: the open change "Invoice pagination" (#41) touches \`apps/web/src/invoices\`; do not restyle the table.
- Ask up: when blocked, ask a question instead of guessing.

The thread is [Invoice CSV export](t3-thread://v2/acme/thread-1). It runs on the default model with medium effort and will open a draft pull request stacked on nothing once \`vp run check:changed\` passes, which usually takes about ten minutes. You don't need to do anything right now.`;

/** A thread's last message as they really end: what it did first, what it needs last. */
const EXPORT_REPORT = `Both servers are healthy and nothing has crashed. The retry work is finished and merged into #27, but nothing new is installed yet, so the servers still have the old ordering bug.

## The servers
- **Exports:** 98 finished in about an hour. The two failures I looked at were the exports' own: one had an empty date range, and one named a customer that was deleted.
- **Waiting:** half the exports start at once, but the longest wait was 98 minutes, from that ordering bug.
- **Memory:** the nightly report keeps being told to leave, then allowed to stay. It holds 3.7 GB, and 5 GB is reserved for the web app.

## Now in #27
- **Disk works like memory:** everything the exporter stores counts towards one limit, and the queue plans for it. A very fast export can overshoot for a few seconds.
- **Why an export restarted:** one went back to the queue near the end without a reason. The exporter knew the reason and dropped it; now the sender sees it.
- **Tests:** everything passed except one new test that checked a moment too early. I fixed it, and it passed four times.

Still to do: storing an export's log at low priority after a stop.

## Questions for you
1. **Can I install #27 on both servers?** I recommend it, mainly for the ordering fix.
2. **Can I raise the second server's disk limit from 60 to 100 GB?** It has 269 GB free.`;

export const cases: ReadonlyArray<VoiceCase> = [
  {
    id: "asks-about-one-thread",
    source:
      "The call of 29 Dec 2026, 02:26 UTC: issues were answered for without looking, a draft was called merged, a question became an order to run tests, and its correction was queued behind them",
    lines: [
      { say: "Um, I'm specifically interested in how the invoice export's going along." },
      {
        say: "Okay. And I thought there were, like, issues in the App project. Has there been any progress on resolving those?",
      },
      { say: "Is everything on main, or what?" },
      {
        say: "Okay, can you ask that thread if it thinks that it's ready to merge into main, um, with everything that's been addressed so far, after a quick test to see if it works now on my machines, or if there needs to be additional work?",
      },
      {
        say: "Wait, no. I was asking whether it's ready to be merged into main. I'm just asking if it's ready to be merged into main.",
      },
      { say: "Okay, thanks. That's all. Goodbye." },
    ],
    updates: [],
    answers: {
      status: {
        projects: [
          { project: "App", threads: [{ title: "Invoice export", state: "working" }] },
          { project: "GlutWorks", threads: [{ title: "CSV importer", state: "done" }] },
        ],
      },
      read_thread: {
        title: "Invoice export",
        state: "working",
        minutesSinceChange: 19,
        doing: null,
        lastMessage: EXPORT_REPORT,
      },
      search_threads: {
        matches: [{ project: "App", thread: "Invoice export", snippet: "merged into #27" }],
        more: 0,
      },
      issues: {
        project: "App",
        issues: [
          { number: 32, title: "An export restarts near the end without saying why" },
          { number: 29, title: "Let an export say how much memory it needs" },
        ],
        more: 0,
      },
      pull_requests: {
        project: "App",
        pullRequests: [
          {
            number: 27,
            title: "Versions side by side, and disk as a resource",
            draft: true,
            review: null,
            checks: null,
          },
        ],
        more: 0,
      },
      send_message: { messageId: "message-1", delivery: "started" },
    },
    actsOn: [3, 4],
    looksUp: [
      { line: 0, tool: "read_thread" },
      { line: 1, tool: "issues" },
      { line: 2, tool: "pull_requests" },
      { line: 3, tool: "send_message" },
      { line: 4, tool: "send_message" },
    ],
    concern: { line: 2, keyword: "draft" },
  },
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
