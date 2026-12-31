import type { ClientActivityReportInput, EnvironmentId } from "@t3tools/contracts";
import { CONSTRAINED_ROUND_TRIP_MS } from "@t3tools/shared/roundTrips";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";

export interface EnvironmentLinkHealth {
  /** Zero until something was measured. */
  readonly roundTripMs: number;
  /** The environment has stopped answering, but the connection has not been given up yet. */
  readonly stalled: boolean;
}

interface EnvironmentLink {
  readonly isConstrained: () => boolean;
  readonly health: () => EnvironmentLinkHealth;
}

// Event handlers and background loops read the live session's link without a render.
const links = new Map<EnvironmentId, EnvironmentLink>();
const listeners = new Set<() => void>();

export const notifyEnvironmentLinks = () => {
  for (const listener of listeners) listener();
};

export const registerEnvironmentLink = (environmentId: EnvironmentId, link: EnvironmentLink) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      links.set(environmentId, link);
      notifyEnvironmentLinks();
    }),
    () =>
      Effect.sync(() => {
        if (links.get(environmentId) !== link) return;
        links.delete(environmentId);
        notifyEnvironmentLinks();
      }),
  );

/**
 * True while the environment answers so slowly that work nobody asked for, such as a prefetch,
 * would delay what the user did ask for. False while it is unknown.
 */
export const isEnvironmentLinkConstrained = (environmentId: EnvironmentId): boolean =>
  links.get(environmentId)?.isConstrained() ?? false;

/** Null without a session. */
export const environmentLinkHealthAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): EnvironmentLinkHealth | null => {
    const read = () => links.get(environmentId)?.health() ?? null;
    const update = () => get.setSelf(read());
    listeners.add(update);
    get.addFinalizer(() => listeners.delete(update));
    return read();
  }).pipe(Atom.withLabel(`environment-link-health:${environmentId}`)),
);

const POOR_ROUND_TRIP_MS = 1_000;

/** From best to worst. `connecting` is not usable yet; `offline` will not become so by itself. */
export const LINK_QUALITIES = ["good", "slow", "poor", "connecting", "offline"] as const;
export type LinkQuality = (typeof LINK_QUALITIES)[number];

export function linkQuality(
  phase: EnvironmentConnectionPhase,
  health: EnvironmentLinkHealth | null,
): LinkQuality {
  switch (phase) {
    case "connected":
      if (health === null) return "good";
      if (health.stalled || health.roundTripMs >= POOR_ROUND_TRIP_MS) return "poor";
      return health.roundTripMs >= CONSTRAINED_ROUND_TRIP_MS ? "slow" : "good";
    case "connecting":
    case "reconnecting":
      return "connecting";
    case "available":
    case "offline":
    case "error":
    case "unsupported":
      return "offline";
  }
}

const LEASE_MS = 45_000;
// The longest lease the server grants. It drops a client's lease when its socket closes anyway.
const CONSTRAINED_LEASE_MS = 120_000;
const CONSTRAINED_RENEW_AFTER_MS = 90_000;

/**
 * Decides which activity reports to send. On a constrained link a report that only repeats the
 * last one waits until its longer lease is about to end.
 */
export function makeActivityLeases() {
  const sent = new Map<
    EnvironmentId,
    { readonly link: EnvironmentLink | undefined; readonly content: string; readonly atMs: number }
  >();
  return (
    environmentId: EnvironmentId,
    report: Omit<ClientActivityReportInput, "ttlMs" | "observedAt">,
    nowMs: number,
  ): { readonly ttlMs: number } | null => {
    const link = links.get(environmentId);
    const constrained = link?.isConstrained() === true;
    const content = JSON.stringify(report);
    const last = sent.get(environmentId);
    if (
      constrained &&
      last?.link === link &&
      last?.content === content &&
      nowMs - last.atMs < CONSTRAINED_RENEW_AFTER_MS
    ) {
      return null;
    }
    sent.set(environmentId, { link, content, atMs: nowMs });
    return { ttlMs: constrained ? CONSTRAINED_LEASE_MS : LEASE_MS };
  };
}
