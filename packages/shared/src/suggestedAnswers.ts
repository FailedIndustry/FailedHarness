import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";

/** The answer the agent proposed for a question, exactly as sent: whitespace can be meant. */
export function suggestedUserInputAnswer(
  question: Pick<OrchestrationV2UserInputQuestion, "allowCustomAnswer" | "initialAnswer">,
): string | undefined {
  return question.allowCustomAnswer === false ? undefined : question.initialAnswer;
}
