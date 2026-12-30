// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
// An ACP agent that writes text of given sizes at given times, so a replayed link carries updates
// when the recorded one did. link-metrics.ts writes its plan and starts it.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

export const LIVE_MODEL = "recorded-live";
export const AMBIENT_MODEL = "recorded-ambient";

export interface AgentPlan {
  /** Epoch milliseconds the offsets below count from. */
  readonly startAt: number;
  /** Characters the watched thread already holds when the replay starts. */
  readonly historyChars: number;
  readonly live: ReadonlyArray<readonly [atMs: number, chars: number]>;
  readonly ambient: ReadonlyArray<readonly [atMs: number, chars: number]>;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Text that compression cannot shrink below six bits a character, the same in every run. */
export function noise(chars: number, seed: number) {
  let state = seed * 2_654_435_761 + 1;
  let text = "";
  while (text.length < chars) {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    text += ALPHABET[((mixed ^ (mixed >>> 14)) >>> 0) & 63];
  }
  return text;
}

interface Message {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: { readonly sessionId?: string; readonly modelId?: string };
}

function runAgent(planFile: string) {
  const models = new Map<string, string>();
  const stop = new AbortController();
  const send = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const waitUntil = (time: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, time - Date.now())));

  const play = async (sessionId: string) => {
    const plan = JSON.parse(NodeFS.readFileSync(planFile, "utf8")) as AgentPlan;
    // T3 Code holds text back until its paragraph ends.
    const say = (chars: number, seed: number) =>
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${noise(chars, seed)}\n\n` },
          },
        },
      });
    const isLive = models.get(sessionId) !== AMBIENT_MODEL;
    if (isLive && plan.historyChars > 0) say(plan.historyChars, 1);
    for (const [index, [atMs, chars]] of (isLive ? plan.live : plan.ambient).entries()) {
      await waitUntil(plan.startAt + atMs);
      if (stop.signal.aborted) return;
      say(chars, index + 2);
    }
    // The thread keeps working until the replay ends, as the recorded one did.
    await new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve()));
  };

  const answer = async ({ id, method, params }: Message): Promise<unknown> => {
    const sessionId = params?.sessionId ?? `recorded-${process.pid}-${id}`;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [],
          agentInfo: { name: "t3-recorded-workload", version: "1" },
        };
      case "session/new":
      case "session/load":
        return {
          ...(method === "session/new" ? { sessionId } : {}),
          models: {
            currentModelId: LIVE_MODEL,
            availableModels: [LIVE_MODEL, AMBIENT_MODEL].map((name) => ({ modelId: name, name })),
          },
        };
      case "session/set_model":
        models.set(sessionId, params?.modelId ?? LIVE_MODEL);
        return {};
      case "session/prompt":
        await play(sessionId);
        return { stopReason: "end_turn" };
      default:
        return {};
    }
  };
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    if (message.method === "session/cancel") stop.abort();
    if (message.id === undefined || message.method === undefined) return;
    void answer(message).then((result) => send({ id: message.id, result }));
  });
}

if (import.meta.main) runAgent(process.argv[2]!);
