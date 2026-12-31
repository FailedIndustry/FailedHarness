import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type DeviceDecision,
  type DeviceDecisionResult,
  type DeviceLaunch,
  type DeviceMessage,
  type DevicePacketRequest,
  type OrchestrationV2Command,
  type DeviceExchangeResult,
} from "@t3tools/contracts";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { truncate } from "@t3tools/shared/String";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { loadDeviceBrief } from "./DeviceBrief.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

/** What a phone sending this message over its socket would have said. */
const messageCommand = ({ mode, ...message }: DeviceMessage): OrchestrationV2Command => ({
  ...message,
  createdBy: "user",
  creationSource: "mobile",
  attachments: [],
  ...(mode === undefined || mode === "queue" ? {} : { deliveryIntent: mode }),
  dispatchMode: { type: mode === "queue" ? "queue_after_active" : "start_immediately" },
});

/** The thread shows this until its title is generated. */
const launchTitle = (text: string) =>
  truncate(composerFileLinksToPlainText(text).trim().replace(/\s+/gu, " ")) || "New thread";

const launch = Effect.fn("DeviceExchange.launch")(function* (command: DeviceLaunch) {
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const { commandId, threadId, projectId, messageId, text, modelSelection } = command;
  const workspaceStrategy = command.workspace ?? { type: "root" };
  yield* launches.checkWorktreeBase({ commandId, projectId, workspaceStrategy });
  yield* ThreadMessageIntake.launchThread({
    commandId,
    threadId,
    projectId,
    title: launchTitle(text),
    generateTitle: true,
    modelSelection,
    runtimeMode: command.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: command.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    workspaceStrategy,
    initialMessage: { messageId, text, attachments: [] },
    createdBy: "user",
    creationSource: "mobile",
  });
});

/** Failures that say nothing about the decision; anything else is the thread refusing it. */
const RETRY_TAGS: ReadonlySet<string> = new Set([
  "OrchestratorProjectionError",
  "OrchestratorDomainEventStreamError",
  "ServerRuntimeStartupError",
  "SqlError",
]);
const saysNothing = (error: { readonly _tag: string; readonly cause?: unknown }) =>
  RETRY_TAGS.has(error._tag) ||
  // A launch wraps what stopped it.
  (error._tag === "ThreadLaunchError" &&
    Predicate.hasProperty(error.cause, "_tag") &&
    RETRY_TAGS.has(String(error.cause._tag)));

/** Applies a device's decisions and reads its brief, for whichever transport brought them. */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const intakeContext = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | ThreadLaunchService.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();

  const decide = Effect.fn("DeviceExchange.decide")(function* ({
    command,
    onlyDuringRun,
  }:
    | DeviceDecision
    | { readonly command: DeviceMessage | DeviceLaunch; readonly onlyDuringRun?: never }) {
    const exit = yield* Effect.gen(function* () {
      if (command.type === "thread.launch") {
        yield* startup.enqueueCommand(launch(command).pipe(Effect.provide(intakeContext)));
        return null;
      }
      const thread = yield* threads.getThreadShell(command.threadId);
      // Refused, not retried: the device would send it for as long as it is installed.
      if (thread === null) return "That thread no longer exists.";
      if (
        onlyDuringRun !== undefined &&
        thread.latestRunId !== onlyDuringRun &&
        // A Stop that worked keeps saying so when its answer was lost and another run has begun.
        !(yield* threads.hasReceipt(command.commandId))
      ) {
        return "That run had already ended.";
      }
      yield* startup.enqueueCommand(
        ThreadMessageIntake.dispatchCommand(
          command.type === "message.dispatch" ? messageCommand(command) : command,
          { managesProviders: false },
        ).pipe(Effect.provide(intakeContext)),
      );
      return null;
    }).pipe(Effect.exit);
    const { commandId } = command;
    if (Exit.isSuccess(exit)) {
      return (
        exit.value === null
          ? { commandId, status: "accepted" }
          : { commandId, status: "refused", reason: exit.value }
      ) satisfies DeviceDecisionResult;
    }
    const refusal = exit.cause.reasons.find(Cause.isFailReason);
    if (refusal === undefined || saysNothing(refusal.error)) {
      yield* Effect.logWarning("A device decision could not be applied yet.", {
        commandId,
        cause: exit.cause,
      });
      return { commandId, status: "retry" } satisfies DeviceDecisionResult;
    }
    const reason = userFacingDispatchErrorMessage(refusal.error);
    return {
      commandId,
      status: "refused",
      ...(reason === undefined ? {} : { reason }),
    } satisfies DeviceDecisionResult;
  });

  return Effect.fn("DeviceExchange.exchange")(function* ({
    decisions,
    brief,
  }: Pick<DevicePacketRequest, "decisions" | "brief">) {
    // In the order they were made, so a Stop after an answer stays after it.
    const results = yield* Effect.forEach(decisions, decide);
    if (brief === undefined) return { results } satisfies DeviceExchangeResult;
    return {
      results,
      brief: yield* loadDeviceBrief(brief).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    } satisfies DeviceExchangeResult;
  });
});
