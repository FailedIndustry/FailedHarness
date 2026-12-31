/** Browsers report connections with about this round trip as "3g" or worse. */
export const CONSTRAINED_ROUND_TRIP_MS = 250;
const SAMPLES = 4;

/**
 * Estimates a link's round trip from exchanges that happen anyway. Each sample also holds the time
 * the peer worked and any queueing, so the fastest recent one is the closest to the link itself.
 */
export function makeRoundTrips() {
  const samples: Array<number> = [];
  const histogram: Record<string, number> = {};
  const fastest = () => (samples.length === 0 ? 0 : Math.min(...samples));
  return {
    record: (milliseconds: number) => {
      samples.push(milliseconds);
      if (samples.length > SAMPLES) samples.shift();
      const within = 2 ** Math.ceil(Math.log2(Math.max(1, milliseconds)));
      histogram[within] = (histogram[within] ?? 0) + 1;
    },
    /** Counts round trips by the power of two milliseconds each stayed within. */
    histogram: (): Readonly<Record<string, number>> => histogram,
    /** Zero until something was measured. */
    fastest,
    /** Follows a change sooner than `fastest`, at the risk of counting one slow answer. */
    recent: () => (samples.length === 0 ? 0 : Math.min(...samples.slice(-2))),
    isConstrained: () => fastest() >= CONSTRAINED_ROUND_TRIP_MS,
  };
}
