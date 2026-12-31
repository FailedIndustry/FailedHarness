import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { LinkQuality } from "@t3tools/client-runtime/environment-link";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import {
  environmentLinkQualityAtom,
  workspaceLinkQualityAtom,
} from "../../state/connection-quality";
import { ConnectionBars } from "./ConnectionBars";
import { LINK_QUALITY_LABELS } from "./linkQualityText";

/** The phone's connection at a glance; a press explains it. */
export function WorkspaceConnectionIndicator() {
  const quality = useAtomValue(workspaceLinkQualityAtom);
  return quality === null ? null : <ConnectionIndicator quality={quality} />;
}

export function EnvironmentConnectionIndicator(props: { readonly environmentId: EnvironmentId }) {
  const quality = useAtomValue(environmentLinkQualityAtom(props.environmentId));
  return <ConnectionIndicator quality={quality} />;
}

function ConnectionIndicator(props: { readonly quality: LinkQuality }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={m(LINK_QUALITY_LABELS[props.quality])}
      accessibilityHint={gt("Shows connection details")}
      android_ripple={{ borderless: true, radius: 20 }}
      hitSlop={{ top: 4, bottom: 4, left: 6, right: 6 }}
      onPress={() => navigation.navigate("ConnectionDetails")}
      className="h-10 w-9 items-center justify-center"
    >
      <ConnectionBars quality={props.quality} />
    </Pressable>
  );
}
