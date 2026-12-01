import type { ModelSelection } from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The model every coordinator starts on, and the one that answers quick questions on a call. */
export function CoordinatorModelSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const available = entries.filter((entry) => entry.enabled && entry.isAvailable);
  const chosen = settings.coordinatorModelSelection;
  const seed: ModelSelection | null =
    settings.defaultModelSelection ??
    (available[0] === undefined || available[0].models[0] === undefined
      ? null
      : { instanceId: available[0].instanceId, model: available[0].models[0].slug });
  const selection = chosen ?? seed;
  const entry = entries.find((candidate) => candidate.instanceId === selection?.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);
  const setModel = (next: ModelSelection | null) => {
    const reason = next ? modelDisabledReason(next.instanceId, next.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt("Coordinator model not saved"),
        description: reason,
      });
      return;
    }
    updateSettings({ coordinatorModelSelection: next });
  };
  const quick = settings.voiceCalls.quickModelSelection;
  const quickEntry = entries.find((candidate) => candidate.instanceId === quick.instanceId);
  const quickModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    quick.instanceId,
    quick.model,
  );
  const setQuickModel = (next: ModelSelection) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt("Quick answers model not saved"),
        description: reason,
      });
      return;
    }
    updateSettings({ voiceCalls: { quickModelSelection: next } });
  };

  return (
    <SettingsSection title={gt("Coordinators")}>
      <SettingsRow
        serverScoped
        settingKeys={["coordinatorModelSelection"]}
        {...setting("coordinator-model")}
        description={gt(
          "The model the top coordinator and each project's coordinator start on. When off, they use the default model for new threads, else the last one used.",
        )}
        control={
          connectedEnvironments.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              <T>Connect an environment first.</T>
            </span>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
              {chosen !== null && selection !== null ? (
                <>
                  <ProviderModelPicker
                    environmentId={environment?.environmentId ?? null}
                    activeInstanceId={selection.instanceId}
                    model={selection.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={modelOptions}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt("Coordinator model")}
                    getModelDisabledReason={modelDisabledReason}
                    onInstanceModelChange={(instanceId, model) =>
                      setModel(pickModelSelection(selection, instanceId, model))
                    }
                  />
                  {entry ? (
                    <TraitsPicker
                      provider={entry.driverKind}
                      models={entry.models}
                      model={selection.model}
                      modelOptions={selection.options ?? []}
                      allowPromptInjectedEffort={false}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) =>
                        setModel(
                          createModelSelection(selection.instanceId, selection.model, options),
                        )
                      }
                    />
                  ) : null}
                </>
              ) : null}
              <Switch
                checked={chosen !== null}
                disabled={chosen === null && seed === null}
                onCheckedChange={(checked) =>
                  setModel(
                    checked && seed !== null
                      ? createModelSelection(seed.instanceId, seed.model, seed.options)
                      : null,
                  )
                }
                aria-label={gt("Choose a coordinator model")}
              />
            </div>
          )
        }
      />
      <SettingsRow
        serverScoped
        {...setting("quick-answers-model")}
        description={gt(
          "The fast model that answers questions you ask on a phone call, from one read-only thread. When it can't run, the default model answers and the call says so.",
        )}
        control={
          connectedEnvironments.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              <T>Connect an environment first.</T>
            </span>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
              <ProviderModelPicker
                environmentId={environment?.environmentId ?? null}
                activeInstanceId={quick.instanceId}
                model={quick.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={quickModelOptions}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt("Quick answers model")}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, model) =>
                  setQuickModel(pickModelSelection(quick, instanceId, model))
                }
              />
              {quickEntry ? (
                <TraitsPicker
                  provider={quickEntry.driverKind}
                  models={quickEntry.models}
                  model={quick.model}
                  modelOptions={quick.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setQuickModel(createModelSelection(quick.instanceId, quick.model, options))
                  }
                />
              ) : null}
            </div>
          )
        }
      />
    </SettingsSection>
  );
}
