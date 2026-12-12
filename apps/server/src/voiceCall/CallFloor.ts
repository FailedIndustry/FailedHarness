import * as Live from "./live.ts";

/**
 * Who has the floor on a call. The voice model says what it is handed at its next pause, so it is
 * handed nothing while the owner speaks or is still owed an answer, and by default nothing they
 * did not ask for. Plain state on a given clock, so `evals/voice-call` runs these same rules.
 */

/** The owner's words reach the server a moment after they are said, so quiet is judged late. */
const CALLER_QUIET_MS = 2_500;
const VOICE_QUIET_MS = 1_500;
/** A voice that stays silent after the owner spoke has nothing to add: the floor is free. */
const UNANSWERED_MS = 7_000;
/** About one spoken sentence. The whole text stays with the backend model. */
const LINE_CHARS = 200;

export type UpdateKind =
  /** A reply the owner asked for on this call: said when the floor is free. */
  | "awaited"
  /** News that cannot wait for them to ask: said when the floor is free. */
  | "urgent"
  /** Everything else: kept until they ask what is new or turn to its subject. */
  | "parked";

export interface CallUpdate {
  readonly id: string;
  /** What it is, short enough to name it in a list. */
  readonly title: string;
  /** In full, for the backend model and for reading out when asked. */
  readonly text: string;
  /** All the voice is given to pass on, when the title or text hold what is not said, such as a notice's code. */
  readonly said?: string;
  /** What the backend model does once the owner has heard it. */
  readonly next: string;
  /** The work it is about. Later news of the same work replaces earlier news, never a reply. */
  readonly topic: string;
  readonly kind: UpdateKind;
}

export type Heard =
  /** Words of the owner's arrived. */
  | { readonly type: "caller" }
  /** Words of the voice model's arrived. */
  | { readonly type: "voice" }
  /** The backend model began on something the owner said, or finished and handed back. */
  | { readonly type: "backend"; readonly working: boolean };

const RANK = { parked: 0, awaited: 1, urgent: 2 } as const;

/** One spoken line: markdown, links and layout mean nothing aloud. */
export const oneLine = (text: string) => {
  const plain = text
    .replaceAll(/```[\s\S]*?```/g, " ")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/https?:\/\/\S+/g, " ")
    .replaceAll(/^\s*(?:[-*>#]+|\d+\.)\s*/gm, "")
    .replaceAll(/[*`|]|\b_+|_+\b/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (plain.length <= LINE_CHARS) return plain;
  const cut = plain.slice(0, LINE_CHARS);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  return sentence > LINE_CHARS / 3 ? cut.slice(0, sentence + 1) : `${cut.trimEnd()}…`;
};

/** What the voice is given to say for an update: what it is about, and one line of it. */
const spoken = (update: CallUpdate) => oneLine(update.said ?? `${update.title}: ${update.text}`);

export const waitingList = (updates: ReadonlyArray<CallUpdate>) =>
  updates.map((update) => `[${update.id}] ${update.title}`).join("; ");

export interface CallFloor {
  /** Takes an update in. Nothing is said yet: `tick` hands it over when the floor is free. */
  readonly add: (update: Omit<CallUpdate, "id">) => void;
  /** Something both models should know and neither should say, told when the floor is free. */
  readonly note: (text: string) => void;
  readonly heard: (event: Heard, now: number) => void;
  /** What to send the voice model's session now. Call it a few times a second. */
  readonly tick: (now: number) => ReadonlyArray<unknown>;
  /** The update the owner asked to hear, in full, or the oldest when no id is given. */
  readonly take: (id: string) => Readonly<Record<string, unknown>>;
  /**
   * What the owner must still hear before the call ends, in one line, or null. Asked for when
   * they say goodbye; it counts as heard.
   */
  readonly leaving: () => string | null;
  /** What the owner has not heard, when the call ends. */
  readonly unheard: () => ReadonlyArray<CallUpdate>;
}

export const make = (): CallFloor => {
  const updates: Array<CallUpdate> = [];
  const notes: Array<string> = [];
  /** Ids handed to the voice model to say, until it is heard saying something after. */
  const handed = new Set<string>();
  let count = 0;
  /** Whether the models' list of what is parked is out of date. */
  let listStale = false;
  let callerAt = Number.NEGATIVE_INFINITY;
  let voiceAt = Number.NEGATIVE_INFINITY;
  let working = false;
  /** Since when the voice owes the owner words: an answer, or an update it was just handed. */
  let owedSince: number | null = null;

  const free = (now: number) =>
    !working &&
    now - callerAt >= CALLER_QUIET_MS &&
    now - voiceAt >= VOICE_QUIET_MS &&
    (owedSince === null || now - owedSince >= UNANSWERED_MS);

  const parked = () => updates.filter((update) => update.kind === "parked");

  return {
    add: (update) => {
      const earlier = updates.findIndex(
        (queued) =>
          queued.topic === update.topic &&
          // A reply the owner asked for is theirs to hear, whatever came after it.
          queued.kind !== "awaited" &&
          !handed.has(queued.id),
      );
      if (earlier === -1) {
        count += 1;
        updates.push({ ...update, id: `U${count}` });
        if (update.kind === "parked") listStale = true;
      } else {
        const replaced = updates[earlier]!;
        updates[earlier] = {
          ...update,
          id: replaced.id,
          kind: RANK[replaced.kind] > RANK[update.kind] ? replaced.kind : update.kind,
        };
        if (replaced.kind === "parked") listStale = true;
      }
    },
    note: (text) => {
      notes.push(text);
    },
    heard: (event, now) => {
      switch (event.type) {
        case "caller":
          callerAt = now;
          owedSince = now;
          // The owner spoke before the voice got to what it was handed: it is still owed.
          handed.clear();
          return;
        case "voice":
          voiceAt = now;
          // Words said while the backend model works are "one moment", not the answer.
          if (working) return;
          owedSince = null;
          for (const id of handed) {
            const index = updates.findIndex((update) => update.id === id);
            if (index !== -1) updates.splice(index, 1);
          }
          handed.clear();
          return;
        case "backend":
          working = event.working;
          if (!event.working) owedSince = now;
          return;
      }
    },
    tick: (now) => {
      if (!free(now)) return [];
      const out: Array<unknown> = [];
      for (const text of notes.splice(0)) out.push(Live.note(text), Live.backendNote(text));
      if (listStale) {
        listStale = false;
        const waiting = parked();
        const text =
          waiting.length === 0
            ? "Nothing is waiting for the owner now."
            : `Waiting for the owner, by id: ${waitingList(waiting)}. Leave these until they ask what is new or turn to one of them.`;
        out.push(Live.note(text), Live.backendNote(text));
      }
      const next = updates
        .filter((update) => update.kind !== "parked" && !handed.has(update.id))
        .toSorted((a, b) => RANK[b.kind] - RANK[a.kind])[0];
      if (next !== undefined) {
        handed.add(next.id);
        owedSince = now;
        out.push(
          Live.backendNote(
            `The owner is being told this now, in one line. ${next.title}: ${next.text} ${next.next}`,
          ),
          // The voice model says what it is given, so this holds no orders for it to repeat.
          Live.say(spoken(next)),
        );
      }
      return out;
    },
    take: (id) => {
      const wanted = id.trim().toUpperCase();
      const index = wanted === "" ? 0 : updates.findIndex((update) => update.id === wanted);
      const update = updates[index];
      if (update === undefined)
        return updates.length === 0
          ? { error: "Nothing is waiting." }
          : { error: `There is no ${id}.`, waiting: waitingList(updates) };
      updates.splice(index, 1);
      handed.delete(update.id);
      if (update.kind === "parked") listStale = true;
      return {
        title: update.title,
        update: update.text,
        next: update.next,
        stillWaiting: updates.length === 0 ? "nothing" : waitingList(updates),
      };
    },
    leaving: () => {
      const owed = updates.filter((update) => update.kind !== "parked");
      if (owed.length === 0) return null;
      for (const update of owed) updates.splice(updates.indexOf(update), 1);
      handed.clear();
      return owed.map(spoken).join(" ");
    },
    unheard: () => [...updates],
  };
};
