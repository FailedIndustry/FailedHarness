import type { PendingDecision } from "@t3tools/client-runtime/platform";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { undoPendingDecision, usePendingStop } from "../../state/pending-decisions";

/** Stands in for the buttons of a decision that is stored on this device but not delivered. */
export function QueuedDecision(props: {
  readonly entry: PendingDecision;
  readonly choice: string;
}) {
  const gt = useGT();
  return (
    <View className="gap-2" accessibilityLiveRegion="polite">
      <Text className="font-t3-bold text-sm text-foreground">{props.choice}</Text>
      <Text className="font-sans text-xs text-foreground-muted">
        {gt("Saved on this device. Sends when you're connected.")}
      </Text>
      <Button
        label={gt("Undo")}
        tone="secondary"
        onPress={() => undoPendingDecision(props.entry)}
        fullWidth
      />
    </View>
  );
}

export function QueuedStopNotice(props: { readonly threadRef: ScopedThreadRef | null }) {
  const gt = useGT();
  const stop = usePendingStop(props.threadRef);
  if (stop === null) return null;
  return (
    <View className="px-4 pb-3">
      <View className="gap-2 rounded-[20px] border border-border bg-card-alt p-4">
        <QueuedDecision entry={stop} choice={gt("Stop", { $context: "verb, stops the thread" })} />
      </View>
    </View>
  );
}
