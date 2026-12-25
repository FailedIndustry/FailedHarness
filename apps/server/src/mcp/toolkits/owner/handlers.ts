import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as VoiceCalls from "../../../voiceCall/VoiceCalls.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OwnerToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(OwnerToolkit, {
  notify_owner: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const calls = yield* VoiceCalls.VoiceCalls;
        return yield* calls.notifyOwner({ ...input, senderThreadId: scope.thread?.threadId });
      }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      ),
    { linkedCallers: { refused: "reach this environment's owner" }, deepThread: "allowed" },
  ),
});
