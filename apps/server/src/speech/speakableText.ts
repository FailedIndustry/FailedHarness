/**
 * A chat reply as sentences a voice can read: markdown, code, links and thread references would be
 * read out symbol by symbol, so they become their visible words or are dropped.
 */
export function speakableSentences(markdown: string): ReadonlyArray<string> {
  const lines = markdown
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<?\b(?:https?|t3-thread):\/\/[^\s)>]+>?/g, "a link")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}])[*_](\S(?:.*?\S)?)[*_](?![\p{L}\p{N}])/gu, "$1")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
        .replace(/\|/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => /[\p{L}\p{N}]/u.test(line));
  // A list item or heading ends where its line does, so it gets a full stop to pause on.
  return lines.flatMap((line) =>
    (/[.!?:;,]$/.test(line) ? line : `${line}.`)
      .split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"'(])/u)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== ""),
  );
}
