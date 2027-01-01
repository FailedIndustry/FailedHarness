import * as Context from "effect/Context";

/**
 * True in clients that load what `detailOmitted` marks when a row opens. Threads and older pages
 * then arrive with tool rows cut to their titles.
 */
export const ThreadDetailTitles = Context.Reference<boolean>(
  "@t3tools/client-runtime/state/ThreadDetailTitles",
  { defaultValue: () => false },
);
