/**
 * What the owner said on a call, as it was transcribed. A message carries these words themselves:
 * a model asked to repeat them rewrites them, and a question has gone out as an order. Plain
 * state, so `evals/voice-call` sends what the line sends.
 */
export interface OwnerWords {
  readonly heard: (words: string) => void;
  /** The voice handed over what the owner just said. The same words can be handed over twice. */
  readonly handedOver: () => void;
  /** A message in the owner's words, then what the backend model adds to make sense of them. */
  readonly message: (context: string) => string;
}

export const make = (): OwnerWords => {
  let request = "";
  /** Since the last handover: its last words can arrive late, and so can a correction. */
  let since = "";
  return {
    heard: (words) => {
      since += words;
    },
    handedOver: () => {
      if (since.trim() === "") return;
      request = since;
      since = "";
    },
    message: (context) => {
      const words = `${request}${since}`.replaceAll(/\s+/g, " ").trim();
      const added = context.trim();
      if (words === "") return added;
      const quoted = `The owner, on a phone call (transcribed, so a word may be misheard): "${words}"`;
      return added === ""
        ? quoted
        : `${quoted}\n\nThe phone line adds, for context only. Where it differs, go by the owner's words: ${added}`;
    },
  };
};
