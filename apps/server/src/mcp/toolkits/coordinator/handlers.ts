import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ProjectCoordinator from "../../../project/ProjectCoordinator.ts";
import * as QuickAnswers from "../../../voiceCall/QuickAnswers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CoordinatorToolkit } from "./tools.ts";

const toFailure = (
  error: ProjectCoordinator.ProjectCoordinatorError | QuickAnswers.QuickAnswersError,
) => new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const layer = McpToolAccess.toLayer(CoordinatorToolkit, {
  coordinator_status: McpToolAccess.reads(() =>
    Effect.flatMap(
      ProjectCoordinator.ProjectCoordinator,
      (coordinators) => coordinators.status,
    ).pipe(Effect.mapError(toFailure)),
  ),
  message_coordinator: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // With no project it goes to the deep thread, which sees every project.
        if (input.project === undefined || input.project.trim() === "") {
          const deep = yield* QuickAnswers.QuickAnswers;
          const sent = yield* deep.message({
            text: input.message,
            senderThreadId: scope.thread?.threadId,
          });
          return { threadId: sent.threadId, project: "No project", delivery: sent.delivery };
        }
        const coordinators = yield* ProjectCoordinator.ProjectCoordinator;
        const sent = yield* coordinators.message({
          project: input.project,
          text: input.message,
          mode: input.mode ?? "auto",
          senderThreadId: scope.thread?.threadId,
          createdBy: "agent",
          creationSource: "mcp",
        });
        return { threadId: sent.threadId, project: sent.project, delivery: sent.delivery };
      }).pipe(Effect.mapError(toFailure)),
    { linkedCallers: { refused: "message a coordinator" }, deepThread: "allowed" },
  ),
});
