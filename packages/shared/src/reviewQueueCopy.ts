import { type M, mSource, msg } from "gt-i18n";

import type { ReviewStanding } from "./reviewQueue.ts";

export interface ReviewStandingNote {
  readonly standing: "your-move" | "ready" | "with-agent" | "not-passing";
  readonly text: string;
}

/** One line on where a change stands in review, in words the reviewer can act on. */
export function reviewStandingNote(
  review: ReviewStanding,
  resolve: M = mSource,
): ReviewStandingNote | null {
  const { standing, unsent, open, answered, behind, verdict } = review;
  switch (standing) {
    case "no-packet":
    case "closed":
      return null;
    case "your-move":
      return {
        standing,
        text:
          answered > 0 && unsent > 0
            ? resolve(msg`${{ answered }} answered · ${{ unsent }} not sent`)
            : answered > 0
              ? resolve(msg`${{ count: answered }} answered`)
              : resolve(msg`${{ count: unsent }} not sent`),
      };
    case "ready":
      return { standing, text: resolve(msg("Ready to review")) };
    case "with-agent":
      return {
        standing,
        text: behind
          ? open > 0
            ? resolve(msg`Packet behind · ${{ count: open }} open`)
            : resolve(msg("Packet behind"))
          : resolve(msg`With the agent · ${{ count: open }} open`),
      };
    case "not-passing":
      return {
        standing,
        text:
          verdict === "blocked"
            ? resolve(msg({ context: "review packet verdict" })`Blocked`)
            : resolve(msg("Packet failed")),
      };
  }
}
