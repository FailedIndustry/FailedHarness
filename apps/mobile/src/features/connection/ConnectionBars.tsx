import type { LinkQuality } from "@t3tools/client-runtime/environment-link";
import { View } from "react-native";

import { cn } from "../../lib/cn";

const BARS = [0.4, 0.7, 1];
const FILLED = { good: 3, slow: 2, poor: 1, connecting: 0, offline: 0 } satisfies Record<
  LinkQuality,
  number
>;

/** Signal bars: more is better, empty is still trying, struck through is no connection. */
export function ConnectionBars(props: {
  readonly quality: LinkQuality;
  readonly size?: number;
  /** The surface behind the bars; it separates the strike from them. */
  readonly surfaceClassName?: string;
}) {
  const { quality, size = 18 } = props;
  const filled = FILLED[quality];
  const strike = Math.max(2, Math.round(size / 8));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-end justify-between"
      style={{ width: size, height: size }}
    >
      {BARS.map((height, index) => (
        <View
          key={height}
          className={cn(
            index >= filled
              ? "bg-icon-muted opacity-45"
              : quality === "good"
                ? "bg-icon-muted"
                : "bg-warning-foreground",
          )}
          style={{
            width: size * 0.25,
            height: size * height,
            borderRadius: size * 0.08,
          }}
        />
      ))}
      {quality === "offline" ? (
        <View
          className={cn("absolute bg-danger-foreground", props.surfaceClassName ?? "border-header")}
          style={{
            width: size * 1.3 + strike,
            height: strike * 3,
            left: -size * 0.15 - strike / 2,
            top: (size - strike * 3) / 2,
            borderWidth: strike,
            borderRadius: strike * 1.5,
            transform: [{ rotate: "45deg" }],
          }}
        />
      ) : null}
    </View>
  );
}
