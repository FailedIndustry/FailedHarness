import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type OwnerNotifyCeiling,
  type ProjectId,
  type SettingsSecretValue,
  type VoiceCallRequirement,
  type VoiceCallSettings,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, PhoneOutgoingIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useAccessEnvironment } from "./useAccessEnvironment";

const NO_PROJECT = "none";
// OpenAI Realtime's built-in voices; names are the API's own, so they stay untranslated.
const VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
];
const isSet = (value: SettingsSecretValue) => value !== "";

/** Talking to a project's coordinator over a Telnyx phone number, set up on the hosting server. */
export function PhoneCallSettings() {
  const { environment, label } = useAccessEnvironment(null);
  const settings = environment?.serverConfig?.settings;
  if (!environment || !settings) return null;
  return (
    <PhoneCallSection
      environmentId={environment.environmentId}
      label={label ?? ""}
      calls={settings.voiceCalls}
      openaiKeySet={isSet(settings.cloudSpeechCredentials.openai)}
    />
  );
}

function PhoneCallSection({
  environmentId,
  label,
  calls,
  openaiKeySet,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly calls: VoiceCallSettings;
  readonly openaiKeySet: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useUpdateEnvironmentSettings(environmentId);
  const projects = useAtomValue(environmentProjects.environmentProjectsAtom(environmentId));
  const status = useAtomValue(serverEnvironment.voiceCallStatus({ environmentId, input: {} }));
  const callMe = useAtomCommand(serverEnvironment.voiceCallMe);
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const save = (patch: Partial<VoiceCallSettings>) => update({ voiceCalls: patch });
  const disabled = !canWrite;
  const checklist = AsyncResult.isSuccess(status) ? status.value : null;
  const unsupported = AsyncResult.isFailure(status);
  const requirementLabel: Record<VoiceCallRequirement, string> = {
    "public-address": gt("a public address (sign in to T3 Connect)"),
    "telnyx-api-key": gt("Telnyx API key"),
    "telnyx-public-key": gt("Telnyx public key"),
    "telnyx-connection": gt("Call Control application ID"),
    "telnyx-number": gt("Telnyx number"),
    "owner-number": gt("your number"),
    pin: gt("PIN"),
    project: gt("project"),
    "openai-api-key": gt("OpenAI API key"),
  };
  const ceilingLabels: Record<OwnerNotifyCeiling, string> = {
    call: gt("Call, text or app"),
    text: gt("Text or app, never call"),
    app: gt("Only in the app"),
  };
  const placeCall = async () => {
    const result = await callMe({ environmentId, input: {} });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Calling {number}", { number: calls.ownerNumber }),
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt("Could not place the test call"),
      description: error instanceof Error ? error.message : undefined,
    });
  };

  return (
    <SettingsSection {...setting("voice-phone-calls")} title={gt("Phone calls")}>
      <SettingsRow
        serverScoped
        title={gt("Phone calls")}
        description={gt(
          "Call or text your Telnyx number to talk to a project's coordinator, and hear from it when it needs you. Calls are answered on {environment}, with OpenAI Realtime as the voice.",
          { environment: label },
        )}
        control={
          <Switch
            aria-label={gt("Phone calls")}
            checked={calls.enabled}
            disabled={disabled || unsupported}
            onCheckedChange={(enabled) => save({ enabled })}
          />
        }
      />
      {unsupported ? (
        <SettingsRow
          title={gt("Update this server")}
          description={gt("This server is too old for phone calls.")}
        />
      ) : null}
      {calls.enabled && !unsupported ? (
        <>
          <SettingsRow
            serverScoped
            title={gt("Project")}
            description={gt("Calls talk to this project's coordinator.")}
            control={
              <Select
                value={calls.projectId ?? NO_PROJECT}
                disabled={disabled}
                onValueChange={(next) =>
                  save({
                    projectId: next === null || next === NO_PROJECT ? null : (next as ProjectId),
                  })
                }
              >
                <SelectTrigger size="sm" className="max-w-72" aria-label={gt("Project")}>
                  <SelectValue>
                    {(value: string) =>
                      projects.find((project) => project.id === value)?.title ??
                      gt("Choose a project")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Your number")}
            description={gt(
              "The only number answered or read, and the one called and texted. Include the country code.",
            )}
            control={
              <DraftInput
                size="sm"
                inputMode="tel"
                placeholder="+15551234567"
                aria-label={gt("Your number")}
                disabled={disabled}
                value={calls.ownerNumber}
                onCommit={(ownerNumber) => save({ ownerNumber: ownerNumber.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("PIN")}
            description={gt("Say or key it in when you call. Caller ID alone can be faked.")}
            control={
              <SecretInput
                size="sm"
                inputMode="numeric"
                aria-label={gt("PIN")}
                disabled={disabled}
                configured={isSet(calls.pin)}
                value=""
                onCommit={(pin) => save({ pin: pin.replace(/\D/g, "") })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Reach me by")}
            description={gt(
              "The coordinator calls for urgent news and texts for the rest. This is the loudest it may go.",
            )}
            control={
              <Select
                value={calls.notifyCeiling}
                disabled={disabled}
                onValueChange={(next) => {
                  if (next !== null) save({ notifyCeiling: next as OwnerNotifyCeiling });
                }}
              >
                <SelectTrigger size="sm" className="max-w-72" aria-label={gt("Reach me by")}>
                  <SelectValue>{(value: OwnerNotifyCeiling) => ceilingLabels[value]}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {(Object.keys(ceilingLabels) as Array<OwnerNotifyCeiling>).map((value) => (
                    <SelectItem key={value} value={value}>
                      {ceilingLabels[value]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Quiet hours")}
            description={gt(
              "Between these times, by the clock on {environment}, a call becomes a text. Leave empty for none.",
              { environment: label },
            )}
            control={
              <div className="flex items-center gap-2">
                <DraftInput
                  size="sm"
                  type="time"
                  aria-label={gt("Quiet hours start")}
                  disabled={disabled}
                  value={calls.quietHoursStart}
                  onCommit={(quietHoursStart) => save({ quietHoursStart })}
                />
                <DraftInput
                  size="sm"
                  type="time"
                  aria-label={gt("Quiet hours end")}
                  disabled={disabled}
                  value={calls.quietHoursEnd}
                  onCommit={(quietHoursEnd) => save({ quietHoursEnd })}
                />
              </div>
            }
          />
          <SettingsRow
            serverScoped
            title={gt("OpenAI API key")}
            description={gt(
              "OpenAI Realtime hears the call and speaks for the coordinator. The same key cloud transcription uses.",
            )}
            control={
              <SecretInput
                size="sm"
                aria-label={gt("OpenAI API key")}
                disabled={disabled}
                configured={openaiKeySet}
                value=""
                onCommit={(openai) => update({ cloudSpeechCredentials: { openai: openai.trim() } })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Voice")}
            control={
              <Select
                value={calls.voice}
                disabled={disabled}
                onValueChange={(voice) => {
                  if (voice !== null) save({ voice });
                }}
              >
                <SelectTrigger size="sm" className="max-w-72" aria-label={gt("Voice")}>
                  <SelectValue>{(value: string) => value}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {VOICES.map((voice) => (
                    <SelectItem key={voice} value={voice}>
                      {voice}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Telnyx API key")}
            control={
              <SecretInput
                size="sm"
                aria-label={gt("Telnyx API key")}
                disabled={disabled}
                configured={isSet(calls.telnyxApiKey)}
                value=""
                onCommit={(telnyxApiKey) => save({ telnyxApiKey: telnyxApiKey.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Telnyx public key")}
            description={gt(
              "From API keys in the Telnyx portal. It proves calls come from Telnyx.",
            )}
            control={
              <DraftInput
                size="sm"
                font="mono"
                aria-label={gt("Telnyx public key")}
                disabled={disabled}
                value={calls.telnyxPublicKey}
                onCommit={(telnyxPublicKey) => save({ telnyxPublicKey: telnyxPublicKey.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Call Control application ID")}
            control={
              <DraftInput
                size="sm"
                font="mono"
                aria-label={gt("Call Control application ID")}
                disabled={disabled}
                value={calls.telnyxConnectionId}
                onCommit={(telnyxConnectionId) =>
                  save({ telnyxConnectionId: telnyxConnectionId.trim() })
                }
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Telnyx number")}
            control={
              <DraftInput
                size="sm"
                inputMode="tel"
                placeholder="+15557654321"
                aria-label={gt("Telnyx number")}
                disabled={disabled}
                value={calls.telnyxNumber}
                onCommit={(telnyxNumber) => save({ telnyxNumber: telnyxNumber.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Webhook URL")}
            description={
              checklist?.webhookUrl ? (
                <span className="break-all font-mono">{checklist.webhookUrl}</span>
              ) : (
                gt("Sign in to T3 Connect on this server, or set a public address below.")
              )
            }
            control={
              checklist?.webhookUrl ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => copyToClipboard(checklist.webhookUrl!, undefined)}
                >
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                  {isCopied ? <T>Copied</T> : <T>Copy</T>}
                </Button>
              ) : null
            }
          >
            <p className="text-xs text-muted-foreground">
              <T>
                Paste it as the webhook URL of your Telnyx Call Control application, and of the
                Messaging Profile your number uses, so you can text the coordinator too.
              </T>
            </p>
          </SettingsRow>
          <SettingsRow
            serverScoped
            title={gt("Public address")}
            description={gt(
              "Only for Tailscale Funnel or your own domain. Leave empty to use T3 Connect.",
            )}
            control={
              <DraftInput
                size="sm"
                placeholder="https://"
                aria-label={gt("Public address")}
                disabled={disabled}
                value={calls.publicUrl}
                onCommit={(publicUrl) => save({ publicUrl: publicUrl.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt("Test call")}
            description={
              checklist === null
                ? gt("Checking the setup…")
                : checklist.missing.length === 0
                  ? gt("Everything is set. Call your Telnyx number, or have it call you.")
                  : gt("Still needed: {missing}", {
                      missing: checklist.missing.map((item) => requirementLabel[item]).join(", "),
                    })
            }
            control={
              <Button
                size="sm"
                disabled={
                  disabled || checklist === null || checklist.missing.some((item) => item !== "pin")
                }
                onClick={() => void placeCall()}
              >
                <PhoneOutgoingIcon />
                <T>Call me now</T>
              </Button>
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
