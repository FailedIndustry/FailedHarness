import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  OWNER_TIMEOUT_CHOICES,
  OWNER_TIMEOUT_TIMES,
  ownerTimeoutWithAction,
} from "@t3tools/client-runtime/state/owner-timeout";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2OwnerTimeout,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronUpIcon, HourglassIcon } from "lucide-react";
import { useId } from "react";

import { m } from "~/i18n/messages";
import { useEnvironmentSupportsOwnerTimeout, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { composerFloatingLayerProps } from "./composerEventScope";

/** The thread's rule for an unanswered question or approval, saved as soon as it is picked. */
export function ThreadOwnerTimeoutMenu(props: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = props.threadRef;
  const supported = useEnvironmentSupportsOwnerTimeout(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const thread = useQuietThreadShell(props.threadRef);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  if (!supported || !thread) return null;
  const change = async (ownerTimeout: OrchestrationV2OwnerTimeout | null) => {
    const result = await updateMetadata({ environmentId, input: { threadId, ownerTimeout } });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not change what happens without your answer")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      }),
    );
  };
  return (
    <OwnerTimeoutMenu
      value={thread.ownerTimeout ?? null}
      disabled={!canOperate}
      onChange={(ownerTimeout) => void change(ownerTimeout)}
    />
  );
}

export function OwnerTimeoutMenu(props: {
  value: OrchestrationV2OwnerTimeout | null;
  disabled: boolean;
  onChange: (value: OrchestrationV2OwnerTimeout | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const descriptionId = useId();
  const { value } = props;
  const time = OWNER_TIMEOUT_TIMES.find((option) => option.minutes === value?.afterMinutes);
  const choice = OWNER_TIMEOUT_CHOICES.find(
    (option) => option.action === (value?.action ?? "wait"),
  );
  if (!choice) return null;
  const summary = messages(choice.summary, { time: time ? messages(time.label) : "" });
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        render={
          <button
            type="button"
            aria-label={gt("If you don't answer: {rule}", { rule: summary })}
            className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-muted-foreground text-xs outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-64 data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground"
          />
        }
      >
        <HourglassIcon aria-hidden="true" className="size-3.5" />
        {summary}
        <ChevronUpIcon aria-hidden="true" className="size-3" />
      </MenuTrigger>
      <MenuPopup side="top" align="end" {...composerFloatingLayerProps}>
        <div className="w-72">
          <MenuGroup>
            <MenuGroupLabel>
              <T>If you don't answer</T>
            </MenuGroupLabel>
            <MenuRadioGroup
              value={choice.action}
              onValueChange={(action: typeof choice.action) =>
                props.onChange(ownerTimeoutWithAction(value, action))
              }
            >
              {OWNER_TIMEOUT_CHOICES.map((option) => (
                <MenuRadioItem
                  key={option.action}
                  value={option.action}
                  aria-label={messages(option.label)}
                  aria-describedby={`${descriptionId}-${option.action}`}
                >
                  <span className="block">{messages(option.label)}</span>
                  <span
                    id={`${descriptionId}-${option.action}`}
                    className="block text-muted-foreground text-xs"
                  >
                    {messages(option.description)}
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
          {value ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Wait time</T>
                </MenuGroupLabel>
                <MenuRadioGroup
                  value={value.afterMinutes}
                  onValueChange={(afterMinutes: OrchestrationV2OwnerTimeout["afterMinutes"]) =>
                    props.onChange({ ...value, afterMinutes })
                  }
                >
                  {OWNER_TIMEOUT_TIMES.map((option) => (
                    <MenuRadioItem key={option.minutes} value={option.minutes}>
                      {messages(option.label)}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
            </>
          ) : null}
        </div>
      </MenuPopup>
    </Menu>
  );
}
