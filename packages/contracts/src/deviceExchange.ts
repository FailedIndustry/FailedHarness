import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "./baseSchemas.ts";
import { OrchestrationV2DecisionCommand } from "./orchestrationV2.ts";
import { ProviderApprovalDecision } from "./providerPolicy.ts";

/**
 * One request and one answer for a device with a short moment of signal: its decisions go up and
 * what needs its owner comes back. The answer is cut to fit one network packet.
 */
export const DeviceDecision = Schema.Struct({
  command: OrchestrationV2DecisionCommand,
  /** The run its owner saw when tapping Stop. The server refuses to stop a later one. */
  onlyDuringRun: Schema.optionalKey(RunId),
});
export type DeviceDecision = typeof DeviceDecision.Type;

export const DeviceDecisionResult = Schema.Struct({
  commandId: CommandId,
  /** `retry` says nothing about the decision itself; the device keeps it and sends it again. */
  status: Schema.Literals(["accepted", "refused", "retry"]),
  reason: Schema.optionalKey(Schema.String),
});
export type DeviceDecisionResult = typeof DeviceDecisionResult.Type;

export const DeviceBriefChoice = Schema.Union([
  Schema.Struct({ label: Schema.String, decision: ProviderApprovalDecision }),
  Schema.Struct({ label: Schema.String, answer: Schema.String }),
]);
export type DeviceBriefChoice = typeof DeviceBriefChoice.Type;

export const DeviceBriefWaiting = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  requestId: RuntimeRequestId,
  kind: Schema.Literals(["approval", "question"]),
  text: Schema.String,
  /** Set when the choices answer this question. */
  questionId: Schema.optionalKey(Schema.String),
  /** Absent when the text is cut or the request needs the app, so nobody answers what they cannot read. */
  choices: Schema.optionalKey(Schema.Array(DeviceBriefChoice)),
});
export type DeviceBriefWaiting = typeof DeviceBriefWaiting.Type;

export const DeviceBriefFinished = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  failed: Schema.optionalKey(Schema.Literal(true)),
  text: Schema.String,
});
export type DeviceBriefFinished = typeof DeviceBriefFinished.Type;

export const DeviceBrief = Schema.Struct({
  /** Server time, sent back as `finishedSince` next time. */
  asOf: IsoDateTime,
  waiting: Schema.Array(DeviceBriefWaiting),
  finished: Schema.Array(DeviceBriefFinished),
  /** How many more did not fit. */
  more: Schema.optionalKey(NonNegativeInt),
});
export type DeviceBrief = typeof DeviceBrief.Type;

export const DEVICE_EXCHANGE_MAX_DECISIONS = 50;

export const DeviceExchangeInput = Schema.Struct({
  decisions: Schema.Array(DeviceDecision).check(Schema.isMaxLength(DEVICE_EXCHANGE_MAX_DECISIONS)),
  /** Asks for the brief. Threads that finished before `finishedSince` are left out. */
  brief: Schema.optionalKey(Schema.Struct({ finishedSince: Schema.optionalKey(IsoDateTime) })),
});
export type DeviceExchangeInput = typeof DeviceExchangeInput.Type;

export const DeviceExchangeResult = Schema.Struct({
  results: Schema.Array(DeviceDecisionResult),
  brief: Schema.optionalKey(DeviceBrief),
});
export type DeviceExchangeResult = typeof DeviceExchangeResult.Type;
