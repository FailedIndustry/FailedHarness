import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { OwnerNotifyChannel, OwnerNotifyUrgency } from "@t3tools/contracts/voiceCall";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as VoiceCalls from "../../../voiceCall/VoiceCalls.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const NotifyOwnerTool = Tool.make("notify_owner", {
  description:
    "Reach the owner away from the app. urgency urgent phones them: a decision that blocks work now, or something going wrong. normal texts them: it can wait for a reply. low only stays in the app. Their settings may lower it; on a call they hear it there. Their reply comes back to you with this notice's ref.",
  parameters: Schema.Struct({
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)).annotate({
      description: "Plain words, short enough to say aloud.",
    }),
    urgency: OwnerNotifyUrgency,
  }),
  success: Schema.Struct({
    channel: OwnerNotifyChannel,
    ref: Schema.String,
    downgraded: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    VoiceCalls.VoiceCalls,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const OwnerToolkit = Toolkit.make(NotifyOwnerTool);
