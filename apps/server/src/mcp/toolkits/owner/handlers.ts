import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as VoiceCalls from "../../../voiceCall/VoiceCalls.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OwnerToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(OwnerToolkit, {
  notify_owner: McpToolAccess.writes(
    (input) =>
      Effect.flatMap(VoiceCalls.VoiceCalls, (calls) => calls.notifyOwner(input)).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      ),
    { what: "reach this environment's owner" },
  ),
});
