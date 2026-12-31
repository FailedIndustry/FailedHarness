import type {
  DeviceDecision,
  DeviceDecisionResult,
  DeviceMessage,
  DevicePacketRequest,
  OrchestrationV2Command,
  DeviceExchangeResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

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

/** Failures that say nothing about the decision; anything else is the thread refusing it. */
const RETRY_TAGS: ReadonlySet<string> = new Set([
  "OrchestratorProjectionError",
  "OrchestratorDomainEventStreamError",
  "ServerRuntimeStartupError",
  "SqlError",
]);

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
  }: DeviceDecision | { readonly command: DeviceMessage; readonly onlyDuringRun?: never }) {
    const exit = yield* Effect.gen(function* () {
      const thread = yield* threads.getThreadShell(command.threadId);
      // Refused, not retried: the device would send it for as long as it is installed.
      if (thread === null) return "That thread no longer exists.";
      if (onlyDuringRun !== undefined && thread.latestRunId !== onlyDuringRun) {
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
    if (refusal === undefined || RETRY_TAGS.has(refusal.error._tag)) {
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
