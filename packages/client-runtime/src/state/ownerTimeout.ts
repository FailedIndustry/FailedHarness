import type { OrchestrationV2OwnerTimeout } from "@t3tools/contracts";
import { msg } from "gt-i18n";

type OwnerTimeoutAction = OrchestrationV2OwnerTimeout["action"] | "wait";

/** What a thread's agent does when a question or approval gets no answer. "wait" is no rule. */
export const OWNER_TIMEOUT_CHOICES: ReadonlyArray<{
  readonly action: OwnerTimeoutAction;
  readonly label: string;
  readonly description: string;
  /** Names the rule with its wait time, for a control that shows both at once. */
  readonly summary: string;
}> = [
  {
    action: "wait",
    label: msg("Keep waiting"),
    description: msg("The agent waits until you answer."),
    summary: msg("Waits for your answer"),
  },
  {
    action: "suggested",
    label: msg("Use the suggested answer"),
    description: msg(
      "A question without a suggested answer is skipped, and the agent continues. Approvals keep waiting.",
    ),
    summary: msg("Uses the suggested answer after {time}"),
  },
  {
    action: "continue",
    label: msg("Continue without me"),
    description: msg(
      "The agent is told you can't be reached and does what it can. Approvals are declined.",
    ),
    summary: msg("Continues without you after {time}"),
  },
  {
    action: "stop",
    label: msg("Stop the run"),
    description: msg("The run stops, and nothing is approved."),
    summary: msg("Stops after {time}"),
  },
];

export const OWNER_TIMEOUT_TIMES: ReadonlyArray<{
  readonly minutes: OrchestrationV2OwnerTimeout["afterMinutes"];
  readonly label: string;
}> = [
  { minutes: 5, label: msg("5 minutes") },
  { minutes: 15, label: msg("15 minutes") },
  { minutes: 60, label: msg("1 hour") },
  { minutes: 240, label: msg("4 hours") },
];

/** The rule after picking an action, keeping the wait time already chosen. */
export function ownerTimeoutWithAction(
  current: OrchestrationV2OwnerTimeout | null,
  action: OwnerTimeoutAction,
): OrchestrationV2OwnerTimeout | null {
  return action === "wait" ? null : { action, afterMinutes: current?.afterMinutes ?? 15 };
}
