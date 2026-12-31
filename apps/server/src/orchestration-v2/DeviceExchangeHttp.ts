import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type DeviceDecision,
  type DeviceDecisionResult,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { loadDeviceBrief } from "./DeviceBrief.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

/** Failures that say nothing about the decision; anything else is the thread refusing it. */
const RETRY_TAGS: ReadonlySet<string> = new Set([
  "OrchestratorProjectionError",
  "OrchestratorDomainEventStreamError",
  "ServerRuntimeStartupError",
  "SqlError",
]);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "deviceExchange",
  Effect.fnUntraced(function* (handlers) {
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
    }: DeviceDecision) {
      const exit = yield* Effect.gen(function* () {
        const thread = yield* threads.getThreadShell(command.threadId);
        // Refused, not retried: the device would send it for as long as it is installed.
        if (thread === null) return "That thread no longer exists.";
        if (onlyDuringRun !== undefined && thread.latestRunId !== onlyDuringRun) {
          return "That run had already ended.";
        }
        yield* startup.enqueueCommand(
          ThreadMessageIntake.dispatchCommand(command, { managesProviders: false }).pipe(
            Effect.provide(intakeContext),
          ),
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

    return handlers.handle(
      "exchange",
      Effect.fn("environment.deviceExchange.exchange")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        const { decisions, brief } = args.payload;
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        if (decisions.length > 0) yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
        return yield* Effect.gen(function* () {
          // In the order they were made, so a Stop after an answer stays after it.
          const results = yield* Effect.forEach(decisions, decide);
          if (brief === undefined) return { results };
          return {
            results,
            brief: yield* loadDeviceBrief(brief).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.catch((cause) => failEnvironmentInternal("device_brief_failed", cause)),
            ),
          };
        }).pipe(traceLocalHandlerWork);
      }),
    );
  }),
);
