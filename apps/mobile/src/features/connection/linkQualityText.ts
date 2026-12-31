import type { EnvironmentLinkHealth, LinkQuality } from "@t3tools/client-runtime/environment-link";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export const LINK_QUALITY_LABELS = {
  good: msg("Good connection"),
  slow: msg("Slow connection"),
  poor: msg("Very slow connection"),
  connecting: msg("Connecting..."),
  offline: msg("Not connected"),
} satisfies Record<LinkQuality, string>;

/** How fast the environment answers, or null while there is nothing to say. */
export function linkSpeedText(
  health: EnvironmentLinkHealth | null,
  resolve: MessageResolver,
): string | null {
  if (health === null) return null;
  if (health.stalled) return resolve(msg("No answer for a few seconds"));
  if (health.roundTripMs === 0) return null;
  return health.roundTripMs < 1_000
    ? resolve(msg("Answers in {milliseconds} ms", { milliseconds: Math.round(health.roundTripMs) }))
    : resolve(msg("Answers in {seconds} s", { seconds: (health.roundTripMs / 1_000).toFixed(1) }));
}
