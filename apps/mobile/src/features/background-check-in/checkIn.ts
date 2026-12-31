import { ConnectionDriver, EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { hasDevicePacketRoute } from "@t3tools/client-runtime/platform";
import { provideAtomRuntime, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { DeviceBrief, DeviceBriefChoice, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { releaseHeldConnections } from "../../connection/background-launch";
import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { expoThreadOutboxStorage } from "../../state/thread-outbox-storage";
import { threadOutboxManager } from "../../state/thread-outbox";
import { threadEnvironment } from "../../state/threads";
import { readCheckInState, recordBriefs } from "./checkInState";
import {
  type CheckInNotification,
  finishedNotification,
  type NotificationAnswer,
  requestIdOfNotification,
  waitingNotification,
} from "./waitingNotification";

export const NOTIFICATION_ANSWER_TASK = "t3-notification-answer";

/** iOS gives a background task about 30 seconds. */
const CHECK_IN_TIMEOUT = "25 seconds";

class CheckInDeviceError extends Schema.TaggedError<CheckInDeviceError>()("CheckInDeviceError", {
  cause: Schema.Defect(),
}) {}

const onDevice = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new CheckInDeviceError({ cause }) });

const choiceLabel = (choice: DeviceBriefChoice) => {
  if (!("decision" in choice)) return choice.label;
  if (choice.decision === "accept") return m(msg("Allow once"));
  if (choice.decision === "decline") {
    return m(msg("Decline", { $context: "verb, rejects the approval request" }));
  }
  return choice.label;
};

const present = Effect.fn("BackgroundCheckIn.present")(function* (
  notification: CheckInNotification,
) {
  yield* onDevice(async () => {
    const { buttons } = notification;
    // Letters and underscores only: iOS ignores categories named with ":" or "-".
    const category =
      buttons.length === 0
        ? null
        : `choices_${Hash.string(buttons.map((button) => `${button.allows} ${button.buttonTitle}`).join("\n")) >>> 0}`;
    if (category !== null) {
      await Notifications.setNotificationCategoryAsync(
        category,
        buttons.map(({ identifier, buttonTitle, allows }) => ({
          identifier,
          buttonTitle,
          options: {
            // iOS only; patches/expo-notifications requires it for every button on Android.
            isAuthenticationRequired: allows,
            // iOS does not report a tap to a closed app unless the button opens it. On Android
            // opening the app would race the background task that receives the tap.
            opensAppToForeground: Platform.OS === "ios",
          },
        })),
      );
      // Lets Android report a tap while the app is closed.
      if (Platform.OS === "android") {
        await Notifications.registerTaskAsync(NOTIFICATION_ANSWER_TASK);
      }
    }
    await Notifications.scheduleNotificationAsync({
      identifier: notification.identifier,
      content: {
        title: notification.title,
        body: notification.body,
        data: notification.data,
        ...(category === null ? {} : { categoryIdentifier: category }),
      },
      trigger: Platform.OS === "android" ? { channelId: "agent-alerts" } : null,
    });
  });
});

/** Requests closed elsewhere leave the notification shade. */
const dismissClosedRequests = Effect.fn("BackgroundCheckIn.dismissClosedRequests")(function* (
  open: ReadonlySet<string>,
) {
  yield* onDevice(async () => {
    for (const { request } of await Notifications.getPresentedNotificationsAsync()) {
      const requestId = requestIdOfNotification(request.identifier);
      if (requestId !== null && !open.has(requestId)) {
        await Notifications.dismissNotificationAsync(request.identifier);
      }
    }
  });
});

const canAlert = onDevice(() => Notifications.getPermissionsAsync()).pipe(
  Effect.map(({ granted }) => granted),
  Effect.orElseSucceed(() => false),
);

const alertsWanted = onDevice(loadPreferences).pipe(
  Effect.map(({ backgroundAlerts }) => backgroundAlerts !== false),
  Effect.orElseSucceed(() => true),
);

const presentUnused = (
  target: Pick<NotificationAnswer, "environmentId" | "threadId" | "commandId">,
  reason: string | undefined,
) =>
  present({
    identifier: `unused:${target.commandId}`,
    title: m(msg("Your decision was not used")),
    body: reason ?? m(msg("The request had already closed.")),
    data: { environmentId: target.environmentId, threadId: target.threadId },
    buttons: [],
  }).pipe(Effect.ignore);

const reportRefused = Effect.suspend(() =>
  Effect.forEach(
    threadEnvironment.decisions.takeRefused(appAtomRegistry),
    ({ environmentId, decision: { command }, reason }) =>
      presentUnused({ environmentId, ...command }, reason),
    { discard: true },
  ),
);

/** For an answer the environment turned down while connected. */
export const reportUnusedAnswer = (answer: NotificationAnswer) =>
  Effect.runPromise(presentUnused(answer, undefined));

/**
 * One request per environment: what waits to be sent goes up, and with `brief` what needs the
 * user comes back as notifications. Queued messages need the socket, so they alone open it.
 */
export const checkIn = Effect.fn("BackgroundCheckIn.run")(function* (options: {
  readonly brief: boolean;
}) {
  const environments = yield* EnvironmentRegistry.EnvironmentRegistry;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wantsBrief = options.brief && (yield* canAlert) && (yield* alertsWanted);
  const state = yield* readCheckInState;
  const entries = [...(yield* SubscriptionRef.get(environments.entries)).values()].filter(
    (entry) => entry.enabled,
  );
  const briefs = yield* Effect.forEach(
    entries,
    (entry) => {
      const { environmentId } = entry.target;
      const finishedSince = state.briefedAt[environmentId] ?? state.leftAt;
      return threadEnvironment.decisions
        .checkIn(
          appAtomRegistry,
          environmentId,
          driver.prepare(entry),
          wantsBrief ? (finishedSince === undefined ? {} : { finishedSince }) : undefined,
        )
        .pipe(
          Effect.map((brief) => (brief === undefined ? [] : [{ environmentId, brief }])),
          Effect.catch((error) =>
            Effect.logDebug("An environment did not answer the background check-in.", {
              environmentId,
              error,
            }).pipe(Effect.as<Array<{ environmentId: EnvironmentId; brief: DeviceBrief }>>([])),
          ),
        );
    },
    { concurrency: "unbounded" },
  );
  if (wantsBrief) yield* alertAbout(briefs.flat(), entries.length, new Set(state.alerted));
  yield* reportRefused;
});

const alertAbout = Effect.fn("BackgroundCheckIn.alertAbout")(function* (
  briefs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly brief: DeviceBrief }>,
  environmentCount: number,
  alerted: ReadonlySet<string>,
) {
  const open = new Set<string>();
  for (const { environmentId, brief } of briefs) {
    for (const waiting of brief.waiting) {
      open.add(waiting.requestId);
      if (alerted.has(waiting.requestId)) continue;
      yield* present(
        waitingNotification(environmentId, waiting, {
          fallback: m(msg("Waiting for your answer")),
          label: choiceLabel,
        }),
      ).pipe(Effect.ignore);
    }
    for (const finished of brief.finished) {
      yield* present(
        finishedNotification(environmentId, finished, {
          done: m(msg("Done")),
          failed: m(msg("The run failed")),
        }),
      ).pipe(Effect.ignore);
    }
  }
  yield* recordBriefs(
    briefs.map(({ environmentId, brief }) => ({ environmentId, asOf: brief.asOf })),
    [...open],
  );
  // Only a complete answer from every environment proves a missing request is closed.
  if (briefs.length === environmentCount && briefs.every(({ brief }) => brief.more === undefined)) {
    yield* dismissClosedRequests(open).pipe(Effect.ignore);
  }
});

/** One message by packet, resends included. */
const PACKET_PATIENCE = "16 seconds";

/** Messages use their own queue, which sends what fits in a packet and the rest over the socket. */
const deliverQueuedMessages = Effect.fn("BackgroundCheckIn.deliverQueuedMessages")(function* () {
  const { messages } = yield* onDevice(() => expoThreadOutboxStorage.load());
  if (messages.length === 0) return;
  const allSent = Effect.callback<void>((resume) => {
    let seen = false;
    const settle = (threads: Readonly<Record<string, ReadonlyArray<unknown>>>) => {
      const waiting = Object.values(threads).some((queue) => queue.length > 0);
      seen ||= waiting;
      if (!seen || waiting) return;
      unsubscribe();
      resume(Effect.void);
    };
    const unsubscribe = appAtomRegistry.subscribe(
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
      settle,
      { immediate: false },
    );
    settle(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom));
    return Effect.sync(unsubscribe);
  });
  // Opening sockets costs hundreds of times more, so they wait until packets had their chance.
  const byPacket = yield* Effect.forEach(messages, ({ environmentId }) =>
    hasDevicePacketRoute(environmentId),
  );
  if (byPacket.includes(true)) {
    const sent = yield* Effect.timeoutOption(allSent, PACKET_PATIENCE);
    if (Option.isSome(sent)) return;
  }
  releaseHeldConnections();
  yield* allSent;
});

export const runBackgroundCheckIn = (options: { readonly brief: boolean }): Promise<void> =>
  Effect.runPromise(
    checkIn(options).pipe(
      Effect.andThen(deliverQueuedMessages()),
      provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
      Effect.timeout(CHECK_IN_TIMEOUT),
      Effect.ignoreCause,
    ),
  );

/** Stores the answer a notification button gave; it is sent like any other decision. */
export const applyNotificationAnswer = ({
  environmentId,
  threadId,
  requestId,
  commandId,
  ...answer
}: NotificationAnswer) => {
  const target = { threadId, requestId, commandId };
  return "decision" in answer
    ? runAtomCommand(
        appAtomRegistry,
        threadEnvironment.respondToApproval,
        { environmentId, input: { ...target, decision: answer.decision } },
        { reportFailure: false },
      )
    : runAtomCommand(
        appAtomRegistry,
        threadEnvironment.respondToUserInput,
        { environmentId, input: { ...target, answers: answer.answers } },
        { reportFailure: false },
      );
};
