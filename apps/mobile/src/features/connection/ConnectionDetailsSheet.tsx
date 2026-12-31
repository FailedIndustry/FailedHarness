import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { environmentLinkHealthAtom } from "@t3tools/client-runtime/environment-link";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { environmentLinkQualityAtom, waitingToSendAtom } from "../../state/connection-quality";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { ConnectionBars } from "./ConnectionBars";
import { environmentStatusText } from "./environmentStatusText";
import { LINK_QUALITY_LABELS, linkSpeedText } from "./linkQualityText";
import { useRetryEnvironment } from "./useRetryEnvironment";

export function ConnectionDetailsSheet() {
  const gt = useGT();
  const navigation = useNavigation();
  const environments = useWorkspaceEnvironments().filter((environment) => environment.isEnabled);
  return (
    <FitSheet
      header={<SheetHeader title={gt("Connection")} onClose={() => navigation.goBack()} />}
      contentContainerClassName="gap-4 px-4 pt-2"
    >
      <ListSection
        footer={gt(
          "The bars show how fast each environment answers this phone. Good signal does not always mean a good connection.",
        )}
      >
        {environments.length === 0 ? (
          <Text className="px-4 py-4 text-sm text-foreground-muted">
            <T>No environment is switched on.</T>
          </Text>
        ) : (
          environments.map((environment) => (
            <EnvironmentLinkRow key={environment.environmentId} environment={environment} />
          ))
        )}
      </ListSection>
      <ListSection>
        <ListRow
          icon="gearshape"
          label={gt("Manage environments")}
          onPress={() => navigation.dispatch(StackActions.replace("Connections"))}
        />
      </ListSection>
    </FitSheet>
  );
}

function EnvironmentLinkRow(props: { readonly environment: WorkspaceEnvironment }) {
  const { environment } = props;
  const { environmentId } = environment;
  const gt = useGT();
  const m = useMessages();
  const retry = useRetryEnvironment();
  const quality = useAtomValue(environmentLinkQualityAtom(environmentId));
  const health = useAtomValue(environmentLinkHealthAtom(environmentId));
  const waiting = useAtomValue(waitingToSendAtom(environmentId));
  const connected = environment.connectionState === "connected";
  const connection = {
    phase: environment.connectionState,
    error: environment.connectionError,
    ...(environment.i18nConnectionError === undefined
      ? {}
      : { i18nError: environment.i18nConnectionError }),
    traceId: environment.connectionErrorTraceId,
  };
  const status = connected
    ? [m(LINK_QUALITY_LABELS[quality]), linkSpeedText(health, m)].filter(Boolean).join(" · ")
    : quality === "connecting"
      ? connectionStatusTitle(connection, m)
      : environmentStatusText(connection, m);
  return (
    <View className="flex-row items-center gap-4 px-4 py-3.5">
      <ConnectionBars quality={quality} size={26} surfaceClassName="border-grouped-card" />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
          {environment.environmentLabel}
        </Text>
        <Text className="text-sm text-foreground-muted">{status}</Text>
        {waiting > 0 ? (
          <Text className="text-sm text-warning-foreground">
            {gt(
              "{count, plural, one {{count} message or answer waiting to send} other {{count} messages or answers waiting to send}}",
              { count: waiting },
            )}
          </Text>
        ) : null}
      </View>
      {connected || environment.connectionState === "unsupported" ? null : (
        <Button
          label={gt("Retry now")}
          tone="secondary"
          onPress={() => void retry(environmentId)}
        />
      )}
    </View>
  );
}
