import {
  CommandId,
  DeviceBriefChoice,
  type DeviceBriefFinished,
  type DeviceBriefWaiting,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Android shows three buttons at most; fewer than all choices would misstate the question. */
const MAX_BUTTONS = 3;
const ACTION_PREFIX = "choice_";

const Answerable = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  questionId: Schema.optionalKey(Schema.String),
  choices: Schema.Array(DeviceBriefChoice),
});
// Android's closed-app task gets the data still encoded; listeners get it decoded.
const AnswerableContent = Schema.Union([
  Schema.Struct({ data: Answerable }),
  Schema.Struct({ dataString: Schema.fromJsonString(Answerable) }),
]);
const decodeContent = Schema.decodeUnknownOption(AnswerableContent);

const requestNotificationId = (requestId: RuntimeRequestId) => `request:${requestId}`;
export const requestIdOfNotification = (identifier: string) =>
  identifier.startsWith("request:") ? identifier.slice("request:".length) : null;

export interface NotificationButton {
  readonly identifier: string;
  readonly buttonTitle: string;
  /** Grants the agent something, which a locked phone must not do. */
  readonly allows: boolean;
}

export interface CheckInNotification {
  readonly identifier: string;
  readonly title: string;
  readonly body: string;
  readonly data: Record<string, unknown>;
  readonly buttons: ReadonlyArray<NotificationButton>;
}

const allows = (choice: DeviceBriefChoice) =>
  "decision" in choice && choice.decision !== "decline" && choice.decision !== "cancel";

export function waitingNotification(
  environmentId: EnvironmentId,
  waiting: DeviceBriefWaiting,
  copy: {
    readonly fallback: string;
    readonly label: (choice: DeviceBriefChoice) => string;
  },
): CheckInNotification {
  const { threadId, requestId, questionId } = waiting;
  const choices =
    waiting.choices !== undefined && waiting.choices.length <= MAX_BUTTONS ? waiting.choices : [];
  return {
    identifier: requestNotificationId(requestId),
    title: waiting.title,
    body: waiting.text || copy.fallback,
    data: {
      environmentId,
      threadId,
      requestId,
      ...(questionId === undefined ? {} : { questionId }),
      choices,
    },
    buttons: choices.map((choice, index) => ({
      identifier: `${ACTION_PREFIX}${index}`,
      buttonTitle: copy.label(choice),
      allows: allows(choice),
    })),
  };
}

export function finishedNotification(
  environmentId: EnvironmentId,
  finished: DeviceBriefFinished,
  copy: { readonly done: string; readonly failed: string },
): CheckInNotification {
  return {
    identifier: `finished:${finished.threadId}`,
    title: finished.title,
    body: finished.text || (finished.failed ? copy.failed : copy.done),
    data: { environmentId, threadId: finished.threadId },
    buttons: [],
  };
}

export type NotificationAnswer = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  /** The same for one button however often the system reports the tap. */
  readonly commandId: CommandId;
} & (
  | { readonly decision: Extract<DeviceBriefChoice, { decision: unknown }>["decision"] }
  | { readonly answers: Record<string, string> }
);

/** The answer a tapped button gives, or null for a tap that only opens the thread. */
export function notificationAnswer(
  actionIdentifier: string,
  content: unknown,
): NotificationAnswer | null {
  if (!actionIdentifier.startsWith(ACTION_PREFIX)) return null;
  const decoded = Option.getOrNull(decodeContent(content));
  if (decoded === null) return null;
  const answerable = "data" in decoded ? decoded.data : decoded.dataString;
  const choice = answerable.choices[Number(actionIdentifier.slice(ACTION_PREFIX.length))];
  if (choice === undefined) return null;
  const { environmentId, threadId, requestId, questionId } = answerable;
  const target = {
    environmentId,
    threadId,
    requestId,
    commandId: CommandId.make(`notification:${requestId}:${actionIdentifier}`),
  };
  if ("decision" in choice) return { ...target, decision: choice.decision };
  return questionId === undefined ? null : { ...target, answers: { [questionId]: choice.answer } };
}
