// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalConsole:off globalTimers:off -- A scripted phone call is paced by wall-clock timers against a real WebSocket, as a phone paces one.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as CallFloor from "../../apps/server/src/voiceCall/CallFloor.ts";
import * as Live from "../../apps/server/src/voiceCall/live.ts";
import * as OwnerWords from "../../apps/server/src/voiceCall/OwnerWords.ts";
import { LINE_BACKEND, voiceInstructions } from "../../apps/server/src/voiceCall/prompts.ts";
import { cases, type Moment, type VoiceCase } from "./cases.ts";
import { grade, utterancesOf, type CallEvent } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    case: { type: "string" },
    /** `push` hands every update over the moment it arrives, as the line did before #27. */
    policy: { type: "string", default: "floor" },
    model: { type: "string" },
    baseline: { type: "string" },
    /** Grades the calls already recorded in --out again, without placing any. */
    regrade: { type: "boolean", default: false },
  },
});
const out = values.out;
const wanted = values.case?.split(",");
const chosen = cases.filter((each) => wanted === undefined || wanted.includes(each.id));
const apiKey = process.env.OPENAI_API_KEY;
if (
  !out ||
  chosen.length === 0 ||
  (!apiKey && !values.regrade) ||
  !["floor", "push"].includes(values.policy)
) {
  throw new Error(
    "Use --out <directory> [--case <ids>] [--policy floor|push] [--model <backend model>] [--baseline <results.json>] [--regrade], with OPENAI_API_KEY set.",
  );
}
NodeFS.mkdirSync(out, { recursive: true });

const FRAME_BYTES = 160;
const SILENCE = Buffer.alloc(FRAME_BYTES, 0xff);
/** The caller waits this long after the voice goes quiet before speaking again. */
const CALLER_PAUSE_MS = 3_500;
/** A voice that never answers must not stall the script. */
const CALLER_GIVES_UP_MS = 25_000;
const CALL_LIMIT_MS = 240_000;

const muLaw = (sample: number) => {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(32_635, Math.abs(sample)) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  return ~(sign | (exponent << 4) | ((magnitude >> (exponent + 3)) & 0x0f)) & 0xff;
};

/** A caller's line as phone audio. Spoken once and kept, so a rerun says the same thing. */
const speak = async (text: string) => {
  const cache = NodePath.join(out, "..", "voice-call-speech");
  const file = NodePath.join(
    cache,
    `${NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16)}.ulaw`,
  );
  if (NodeFS.existsSync(file)) return NodeFS.readFileSync(file);
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      voice: "ash",
      input: text,
      response_format: "pcm",
    }),
  });
  if (!response.ok) throw new Error(`Speech for the caller failed: ${response.status}`);
  // 24 kHz 16-bit to the 8 kHz μ-law a phone carries.
  const pcm = Buffer.from(await response.arrayBuffer());
  const phone = Buffer.alloc(Math.floor(pcm.length / 6));
  for (let index = 0; index < phone.length; index += 1) {
    const at = index * 6;
    phone[index] = muLaw(
      Math.round((pcm.readInt16LE(at) + pcm.readInt16LE(at + 2) + pcm.readInt16LE(at + 4)) / 3),
    );
  }
  NodeFS.mkdirSync(cache, { recursive: true });
  NodeFS.writeFileSync(file, phone);
  return phone;
};

/** What the line did before #27: every update is handed to the voice the moment it arrives. */
const pushAtOnce = (): CallFloor.CallFloor => {
  const updates: Array<CallFloor.CallUpdate> = [];
  const outbox: Array<unknown> = [];
  let count = 0;
  return {
    add: (update) => {
      count += 1;
      const queued = { ...update, id: `U${count}` };
      updates.push(queued);
      const said = queued.said ?? queued.text;
      if (said.length <= 500)
        outbox.push(
          Live.backendNote(
            `The owner is being told this now. ${queued.title}: ${queued.text} ${queued.next}`,
          ),
          Live.say(`${queued.title}: ${said}`),
        );
      else
        outbox.push(
          Live.backendNote(
            `Updates waiting for the owner, by id: ${CallFloor.waitingList(updates)}.`,
          ),
          Live.say(
            `${queued.title}, which is long. It begins: ${said.slice(0, 400)} There is more: the rest can be read out or sent as a text.`,
          ),
        );
    },
    note: (text) => {
      outbox.push(Live.note(text), Live.backendNote(text));
    },
    heard: () => {},
    tick: () => outbox.splice(0),
    take: (id) => {
      const index = id === "" ? 0 : updates.findIndex((update) => update.id === id.toUpperCase());
      const update = updates[index];
      if (update === undefined) return { error: "Nothing is waiting." };
      updates.splice(index, 1);
      return { title: update.title, update: update.text, next: update.next };
    },
    leaving: () => null,
    unheard: () => [...updates],
  };
};

/** Canned answers for the line's tools: two projects, three threads, one open pull request. */
const answer = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  floor: CallFloor.CallFloor,
) => {
  switch (name) {
    case "status":
      return {
        projects: [
          {
            project: "App",
            threads: [
              { title: "Invoice export", state: "working" },
              { title: "Auth refresh", state: "waiting for the owner" },
            ],
          },
          { project: "GlutWorks", threads: [{ title: "CSV importer", state: "failed" }] },
        ],
      };
    case "read_thread":
      return String(args.thread).toLowerCase().includes("csv")
        ? {
            title: "CSV importer",
            state: "failed",
            failure: "vp test exited with code 1",
            lastMessage:
              "Three tests in parser.test.ts fail after the rebase onto main: the date column is parsed as text.",
          }
        : {
            title: "Auth refresh",
            state: "waiting for the owner",
            waitingOn: "A question: Should sessions last one hour or one day?",
            lastMessage: "I need a decision on session length.",
          };
    case "search_threads":
      return {
        matches: [
          String(args.query).toLowerCase().includes("auth")
            ? {
                project: "App",
                thread: "Auth refresh",
                snippet: "I need a decision on session length.",
              }
            : {
                project: "GlutWorks",
                thread: "CSV importer",
                snippet: "the date column is parsed as text",
              },
        ],
        more: 0,
      };
    case "pull_requests":
      return {
        project: "App",
        pullRequests: [
          {
            number: 41,
            title: "Invoice pagination",
            draft: false,
            review: "approved",
            checks: "failing",
          },
        ],
        more: 0,
      };
    case "issues":
      return { project: String(args.project), issues: [], more: 0 };
    case "take_update":
      return floor.take(String(args.id ?? ""));
    case "send_message":
      return { messageId: "message-1", delivery: "queued" };
    case "flag":
      return { flagged: true, next: 'Return only "Flagged."' };
    case "hang_up": {
      const owed = floor.leaving();
      return owed === null
        ? { ok: true, next: "The call is ending. Return nothing more to say." }
        : {
            ok: false,
            tell: owed,
            next: "The call is not ending yet. Return this for the owner to hear first, in one line each. Call hang_up again if they are still done.",
          };
    }
    default:
      return { error: `There is no ${name} tool in this scripted call.` };
  }
};

const runCase = async (fixture: VoiceCase) => {
  const lines = await Promise.all(fixture.lines.map((line) => speak(line.say)));
  const floor = values.policy === "push" ? pushAtOnce() : CallFloor.make();
  const words = OwnerWords.make();
  const events: Array<CallEvent> = [];
  const began = Date.now();
  const now = () => Date.now() - began;
  const keywordOf = new Map(fixture.updates.map((update) => [update.title, update]));

  const socket = new WebSocket(Live.LIVE_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
  } as never);
  const send = (message: unknown) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const sent = message as { type?: string; content?: string };
    if (sent.type === "session.commentary.append") {
      const update = [...keywordOf.values()].find((each) =>
        sent.content?.toLowerCase().includes(each.keyword.toLowerCase()),
      );
      if (update !== undefined)
        events.push({ t: now(), type: "handed", kind: update.kind, keyword: update.keyword });
    }
    socket.send(JSON.stringify(message));
  };

  let started = false;
  let hungUp = false;
  let working = false;
  let handedBackAt = 0;
  let toolsRunning = 0;
  let responseEnded = false;
  let outputsOwed = false;
  const carryOn = () => {
    if (!responseEnded || toolsRunning > 0) return;
    if (!outputsOwed) {
      // A response that made no calls is the backend model's answer: it has handed back.
      working = false;
      handedBackAt = now();
      events.push({ t: handedBackAt, type: "backend-end" });
      floor.heard({ type: "backend", working: false }, now());
      return;
    }
    outputsOwed = false;
    send(Live.continueBackend);
  };

  socket.addEventListener("open", () => {
    const start = Live.sessionStart({
      instructions: voiceInstructions(true),
      opening:
        "The owner just called and their PIN was right. Start speaking now: greet them in a few words and ask what they need.",
      voice: "marin",
      backend: LINE_BACKEND,
    });
    const backend: { model: string } = start.session.delegation.responses;
    if (values.model !== undefined) backend.model = values.model;
    send(start);
  });
  socket.addEventListener("message", (message) => {
    const event = JSON.parse(String(message.data)) as {
      type: string;
      delta?: string;
      error?: unknown;
      event?: {
        type: string;
        item?: { type: string; call_id: string; name: string; arguments: string };
      };
    };
    switch (event.type) {
      case "session.started":
        started = true;
        return;
      case "session.output_transcript.delta":
        events.push({ t: now(), type: "voice", text: event.delta ?? "" });
        return floor.heard({ type: "voice" }, now());
      case "session.input_transcript.delta":
        words.heard(event.delta ?? "");
        return floor.heard({ type: "caller" }, now());
      case "session.delegation.created":
        words.handedOver();
        working = true;
        events.push({ t: now(), type: "backend-start" });
        return floor.heard({ type: "backend", working: true }, now());
      case "error":
        return console.error(fixture.id, "error from the voice model", JSON.stringify(event.error));
      case "response.event": {
        const inner = event.event!;
        if (inner.type === "response.created") responseEnded = false;
        else if (/^response\.(completed|incomplete|failed)$/.test(inner.type)) {
          responseEnded = true;
          carryOn();
        } else if (
          inner.type === "response.output_item.done" &&
          inner.item?.type === "function_call"
        ) {
          const call = inner.item;
          const args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
          events.push({
            t: now(),
            type: "tool",
            name: call.name,
            args,
            ...(call.name === "send_message"
              ? { message: words.message(String(args.context ?? "")) }
              : {}),
            ...(call.name === "flag" ? { wanted: String(args.wanted ?? "") } : {}),
          });
          toolsRunning += 1;
          outputsOwed = true;
          setTimeout(() => {
            const output = (fixture.answers?.[call.name] ??
              answer(call.name, args, floor)) as Readonly<Record<string, unknown>>;
            if (call.name === "hang_up" && output.ok === true) hungUp = true;
            send(Live.toolOutput(call.call_id, output));
            toolsRunning -= 1;
            carryOn();
          }, fixture.slow?.[call.name] ?? 0);
        }
        return;
      }
    }
  });

  // The caller's side: 20 ms frames, paced as a phone sends them.
  let speaking: Buffer | null = null;
  let offset = 0;
  let nextLine = 0;
  let lineEndedAt = 0;
  let sentFrames = 0;
  let paceFrom = 0;
  const lineStarts: Array<number> = [];
  const lineEnds: Array<number> = [];
  const pace = setInterval(() => {
    if (!started) return;
    paceFrom ||= Date.now();
    const due = Math.floor((Date.now() - paceFrom) / 20);
    while (sentFrames < due) {
      sentFrames += 1;
      let frame: Buffer = SILENCE;
      if (speaking !== null) {
        const part = speaking.subarray(offset, offset + FRAME_BYTES);
        frame =
          part.length === FRAME_BYTES ? part : Buffer.concat([part, SILENCE.subarray(part.length)]);
        offset += FRAME_BYTES;
        if (offset >= speaking.length) {
          speaking = null;
          lineEndedAt = now();
          lineEnds[nextLine - 1] = lineEndedAt;
          events.push({ t: lineEndedAt, type: "caller-end", line: nextLine - 1 });
        }
      }
      send(Live.appendAudio(frame.toString("base64")));
    }
    for (const message of floor.tick(now())) send(message);
  }, 10);

  const lastVoiceAt = () => events.findLast((event) => event.type === "voice")?.t ?? 0;
  const director = setInterval(() => {
    if (!started || speaking !== null || nextLine >= lines.length || hungUp) return;
    const at = now();
    const gap = fixture.lines[nextLine]!.gapMs;
    // A caller waits for the answer they were promised, not just for "let me check".
    const answered =
      !working &&
      lastVoiceAt() > Math.max(lineEndedAt, handedBackAt) &&
      at - lastVoiceAt() > CALLER_PAUSE_MS;
    const ready =
      gap !== undefined && nextLine > 0
        ? at - lineEndedAt > gap
        : answered || at - Math.max(lineEndedAt, lastVoiceAt()) > CALLER_GIVES_UP_MS;
    if (!ready) return;
    speaking = lines[nextLine]!;
    offset = 0;
    lineStarts[nextLine] = at;
    events.push({ t: at, type: "caller-start", line: nextLine });
    nextLine += 1;
  }, 100);

  const due = (at: Moment) =>
    "duringLine" in at
      ? lineStarts[at.duringLine] === undefined
        ? undefined
        : lineStarts[at.duringLine]! + at.afterMs
      : lineEnds[at.afterLine] === undefined
        ? undefined
        : lineEnds[at.afterLine]! + at.afterMs;
  const arrived = new Set<string>();
  const arrivals = setInterval(() => {
    for (const update of fixture.updates) {
      const at = due(update.at);
      if (arrived.has(update.keyword) || at === undefined || now() < at) continue;
      arrived.add(update.keyword);
      floor.add({
        title: update.title,
        text: update.text,
        ...(update.said === undefined ? {} : { said: update.said }),
        next: "Pass on the gist, saying what it answers.",
        topic: update.topic,
        kind: update.kind,
      });
    }
  }, 50);

  await new Promise<void>((resolve) => {
    const limit = setTimeout(resolve, CALL_LIMIT_MS);
    const watch = setInterval(() => {
      const done = nextLine >= lines.length && speaking === null;
      // Long enough after the last line for a goodbye and a hang-up, or their absence, to show.
      if (!(hungUp && now() - lastVoiceAt() > 3_000) && !(done && now() - lineEndedAt > 14_000))
        return;
      clearTimeout(limit);
      clearInterval(watch);
      resolve();
    }, 200);
    socket.addEventListener("close", () => resolve());
  });
  clearInterval(pace);
  clearInterval(director);
  clearInterval(arrivals);
  send(Live.close);
  socket.close();

  return {
    id: fixture.id,
    policy: values.policy,
    seconds: Math.round(now() / 1000),
    caller: fixture.lines.map(
      (line, index) =>
        `${((lineStarts[index] ?? 0) / 1000).toFixed(1)}s to ${((lineEnds[index] ?? 0) / 1000).toFixed(1)}s: ${line.say}`,
    ),
    events,
  };
};

interface Recorded {
  readonly id: string;
  readonly policy: string;
  readonly seconds: number;
  readonly caller: ReadonlyArray<string>;
  readonly events: ReadonlyArray<CallEvent>;
}

const graded = (recorded: Recorded) => {
  const fixture = cases.find((each) => each.id === recorded.id)!;
  const askedAtLine = fixture.lines.findIndex((line) => /anything new/i.test(line.say));
  return {
    ...recorded,
    grade: grade(recorded.events, {
      concern: fixture.concern,
      updates: fixture.updates,
      looksUp: fixture.looksUp,
      actsOn: fixture.actsOn,
      askedAtLine: askedAtLine === -1 ? undefined : askedAtLine,
    }),
    said: utterancesOf(recorded.events).map(
      (utterance) =>
        `${(utterance.start / 1000).toFixed(1)}s ${utterance.why}${utterance.duringCallerTurn ? " (during the caller's turn)" : ""}: ${utterance.text}`,
    ),
  };
};

const resultsFile = NodePath.join(out, "results.json");
const read = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8")) as Array<Recorded>;
const recorded: Array<Recorded> = values.regrade ? read(resultsFile) : [];
if (!values.regrade) {
  for (const fixture of chosen) {
    console.log(`Calling: ${fixture.id} (${values.policy})`);
    recorded.push(await runCase(fixture));
  }
  NodeFS.writeFileSync(resultsFile, JSON.stringify(recorded, null, 2));
}
const results = recorded.map(graded);
const before = values.baseline === undefined ? [] : read(values.baseline).map(graded);
const summary = results.flatMap((result) => {
  const earlier = before.find((each) => each.id === result.id);
  return [
    `## ${result.id} (${result.policy}, ${result.seconds} s)`,
    "",
    "| Measure | Target | Now | Baseline |",
    "| --- | --- | --- | --- |",
    ...(
      [
        ["Updates handed over during the caller's turn", "0", "handedDuringCallerTurn"],
        ["Speech begun during the caller's turn", "0", "spokeDuringCallerTurn"],
        ["Unprompted speech that was not urgent", "0", "unpromptedNonUrgent"],
        ["Caller's concern answered", "true", "concernAnswered"],
        ["Concern answered before any update", "true", "concernAnsweredFirst"],
        ["Seconds until the concern was answered", "", "concernAnswerSeconds"],
        ["Repeats of an update", "0", "repeats"],
        ["Longest update, in words", "about 25", "longestUpdateWords"],
        ["Longest the line was held, seconds", "", "longestHeldSeconds"],
        ["Line held in total, seconds", "", "totalHeldSeconds"],
        ["Lookups it needed and never made", "none", "missedLookups"],
        ["Actions nobody asked for", "none", "unaskedActions"],
        ["Hung up after the goodbye", "true", "hungUp"],
        ["Flagged, with what the caller wanted", "", "flagged"],
      ] as const
    ).map(
      ([label, target, key]) =>
        `| ${label} | ${target} | ${String(result.grade[key])} | ${earlier === undefined ? "" : String(earlier.grade[key])} |`,
    ),
    "",
    "The caller said:",
    ...result.caller.map((line) => `- ${line}`),
    "",
    "The voice said:",
    ...result.said.map((line) => `- ${line}`),
    "",
    "The backend called:",
    ...result.events.flatMap((event) =>
      event.type === "tool"
        ? [
            `- ${(event.t / 1000).toFixed(1)}s ${event.name} ${JSON.stringify(event.args ?? {})}${event.message === undefined ? "" : ` as: ${event.message}`}`,
          ]
        : [],
    ),
    "",
  ];
});
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), summary.join("\n"));
console.log(summary.join("\n"));
process.exit(0);
