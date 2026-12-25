import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCoordinator from "../../../project/ProjectCoordinator.ts";
import * as QuickAnswers from "../../../voiceCall/QuickAnswers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectCoordinator.ProjectCoordinator,
  QuickAnswers.QuickAnswers,
];

const CoordinatorStatusTool = Tool.make("coordinator_status", {
  description:
    "Every project's active threads, newest first, each working, done, failed, stopped, idle or waiting for the owner, with the project's coordinator.",
  success: Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        project: Schema.String,
        coordinatorThreadId: Schema.NullOr(ThreadId),
        threads: Schema.Array(
          Schema.Struct({ threadId: ThreadId, title: Schema.String, state: Schema.String }),
        ),
        notShown: Schema.Number,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Status of every project")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const MessageCoordinatorTool = Tool.make("message_coordinator", {
  description:
    "Message a project's coordinator, starting it if it has none, or with no project the deep thread, which sees every project. Its reply comes back to you.",
  parameters: Schema.Struct({
    project: Schema.optional(Schema.String).annotate({
      description: "The project's name, part of it, or its id. Omit for the deep thread.",
    }),
    message: Schema.String.check(Schema.isMinLength(1)),
    mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])).annotate({
      description:
        "auto (default) starts, steers or queues. queue: after its current work. steer: into its running turn. restart: stop that turn and do this instead.",
    }),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    project: Schema.String,
    delivery: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Message a coordinator")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const CoordinatorToolkit = Toolkit.make(CoordinatorStatusTool, MessageCoordinatorTool);
