import type { NotificationResponse } from "expo-notifications";
import * as BackgroundTask from "expo-background-task";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadEnvironment } from "../../state/threads";
import {
  applyNotificationAnswer,
  NOTIFICATION_ANSWER_TASK,
  reportUnusedAnswer,
  runBackgroundCheckIn,
} from "./checkIn";
import { recordAppLeft } from "./checkInState";
import { notificationAnswer } from "./waitingNotification";

const CHECK_IN_TASK = "t3-background-check-in";
/** The shortest either system accepts. Both also wait for a network before running it. */
const CHECK_IN_INTERVAL_MINUTES = 15;

// The system starts the app without a screen to run these, so they exist from module load.
TaskManager.defineTask(CHECK_IN_TASK, async () => {
  if (AppState.currentState !== "active") await runBackgroundCheckIn({ brief: true });
  return BackgroundTask.BackgroundTaskResult.Success;
});
TaskManager.defineTask<Notifications.NotificationTaskPayload>(
  NOTIFICATION_ANSWER_TASK,
  async ({ data }) => {
    if (data && "actionIdentifier" in data) await answerFromNotification(data);
  },
);

/** Handles a tapped answer button. False for a tap that should open the thread instead. */
export function answersFromNotification(response: NotificationResponse): boolean {
  const { actionIdentifier, notification } = response;
  if (notificationAnswer(actionIdentifier, notification.request.content) === null) {
    return false;
  }
  void answerFromNotification(response);
  return true;
}

async function answerFromNotification({
  actionIdentifier,
  notification: { request },
}: NotificationResponse): Promise<void> {
  const answer = notificationAnswer(actionIdentifier, request.content);
  if (answer === null) return;
  const result = await applyNotificationAnswer(answer);
  await Notifications.dismissNotificationAsync(request.identifier).catch(() => undefined);
  if (result._tag === "Failure") await reportUnusedAnswer(answer);
  else if (AppState.currentState !== "active") await runBackgroundCheckIn({ brief: false });
}

function showRefusedDecisions(): void {
  if (AppState.currentState !== "active") return;
  const refused = threadEnvironment.decisions.takeRefused(appAtomRegistry);
  if (refused.length === 0) return;
  const reasons = refused.map(({ reason }) => reason ?? m(msg("The request had already closed.")));
  Dialog.alert(m(msg("Your decision was not used")), [...new Set(reasons)].join("\n"));
}

/** App-lifetime: background sending, and telling the user when a queued decision came too late. */
export function installBackgroundCheckIn(): () => void {
  void TaskManager.isTaskRegisteredAsync(CHECK_IN_TASK)
    .then((registered) =>
      registered
        ? undefined
        : BackgroundTask.registerTaskAsync(CHECK_IN_TASK, {
            minimumInterval: CHECK_IN_INTERVAL_MINUTES,
          }),
    )
    .catch((error: unknown) => {
      console.warn("Background sending is unavailable.", error);
    });
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "background") Effect.runFork(recordAppLeft(new Date().toISOString()));
    if (state === "active") showRefusedDecisions();
  });
  const unsubscribe = appAtomRegistry.subscribe(
    threadEnvironment.decisions.refusedAtom,
    showRefusedDecisions,
  );
  return () => {
    appState.remove();
    unsubscribe();
  };
}
