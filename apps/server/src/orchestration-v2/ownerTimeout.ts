import {
  type OrchestrationV2OwnerTimeout,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  ProviderRequestKind,
} from "@t3tools/contracts";
import { suggestedUserInputAnswer } from "@t3tools/shared/suggestedAnswers";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

type LiveRequest = OrchestrationV2RuntimeRequest & {
  readonly responseCapability: { readonly type: "live" };
};

export type OwnerTimeoutPlan =
  | { readonly type: "stop" }
  /** Refuses an approval, or cancels a question that cannot carry a note. */
  | { readonly type: "decline" }
  | {
      readonly type: "answer";
      readonly answers: Readonly<Record<string, string>>;
      readonly suggested: boolean;
    };

// Muse takes at most 500 characters.
export const OWNER_UNREACHABLE_QUESTION_NOTE =
  "The owner could not be reached, so this question has no answer. Do not guess one. Continue with the work that does not depend on it, and say at the end what is waiting for the owner.";
export const OWNER_UNREACHABLE_APPROVAL_NOTE =
  "The owner could not be reached, so this request was declined automatically. The owner did not refuse it. Do not look for a way around the approval. Continue with the work that does not need it, and say at the end what is waiting for the owner.";

const isApprovalKind = Schema.is(ProviderRequestKind);

/** Claude and Codex are told to end the label of the option they would pick this way. */
function recommendedOption({ options }: OrchestrationV2UserInputQuestion) {
  const recommended = options.filter(({ label }) => /\(recommended\)$/i.test(label));
  const [only] = recommended;
  return only !== undefined && recommended.length === 1 ? (only.value ?? only.label) : undefined;
}

function suggestedAnswers(questions: ReadonlyArray<OrchestrationV2UserInputQuestion>) {
  const answers = questions.flatMap((question) => {
    const answer = suggestedUserInputAnswer(question) ?? recommendedOption(question);
    // Pi opens an editor with nothing in it as "", which suggests nothing.
    return answer === undefined || answer.trim() === "" ? [] : [[question.id, answer] as const];
  });
  const answered = new Set(answers.map(([id]) => id));
  return answers.length > 0 &&
    questions.every((question) => question.required === false || answered.has(question.id))
    ? Object.fromEntries(answers)
    : undefined;
}

function planFor(
  action: OrchestrationV2OwnerTimeout["action"],
  request: LiveRequest,
  item: OrchestrationV2TurnItem | undefined,
): OwnerTimeoutPlan | null {
  if (isApprovalKind(request.kind)) {
    if (action === "suggested") return null;
    return { type: action === "stop" ? "stop" : "decline" };
  }
  if (request.kind !== "user_input" || item?.type !== "user_input_request") return null;
  if (action === "stop") return { type: "stop" };
  const { questions } = item;
  const suggested = action === "suggested" ? suggestedAnswers(questions) : undefined;
  if (suggested !== undefined) return { type: "answer", answers: suggested, suggested: true };
  if (request.responseCapability.readsTextAnswers !== true) return { type: "decline" };
  // These adapters need an answer to every question, and a closed one takes only its options.
  return questions.some((question) => question.allowCustomAnswer === false)
    ? null
    : {
        type: "answer",
        answers: Object.fromEntries(
          questions.map((question) => [question.id, OWNER_UNREACHABLE_QUESTION_NOTE]),
        ),
        suggested: false,
      };
}

const isLive = (request: OrchestrationV2RuntimeRequest): request is LiveRequest =>
  request.responseCapability.type === "live";

/** What the rule does with a request and when, or null where it leaves the request waiting. */
export function ownerTimeoutPlan(
  rule: OrchestrationV2OwnerTimeout | null | undefined,
  context: {
    readonly request: OrchestrationV2RuntimeRequest | undefined;
    readonly item: OrchestrationV2TurnItem | undefined;
  },
) {
  const { request, item } = context;
  if (rule == null || request?.status !== "pending" || !isLive(request)) return null;
  const plan = planFor(rule.action, request, item);
  if (plan === null) return null;
  const atMs = DateTime.toEpochMillis(request.createdAt) + rule.afterMinutes * 60_000;
  return { rule, request, plan, atMs };
}

/** The line the thread keeps, so nobody takes the rule's answer for the owner's. */
export function ownerTimeoutNotice(
  rule: OrchestrationV2OwnerTimeout,
  plan: OwnerTimeoutPlan,
  kind: OrchestrationV2RuntimeRequest["kind"],
): string {
  const hours = rule.afterMinutes / 60;
  const waited =
    hours < 1 ? `${rule.afterMinutes} minutes` : hours === 1 ? "1 hour" : `${hours} hours`;
  const did =
    plan.type === "stop"
      ? "stopped the run"
      : plan.type === "answer" && plan.suggested
        ? "sent the suggested answer"
        : kind === "user_input"
          ? "told the agent to continue without an answer"
          : "declined the request and told the agent to continue";
  return `No answer from you in ${waited}, so this thread's rule ${did}.`;
}
