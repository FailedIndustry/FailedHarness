import { DeviceDecision, EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

import {
  type DeviceOutboxModify,
  type DeviceOutboxStoreShape,
  makeDeviceOutboxStore,
} from "./deviceOutboxStore.ts";

export const PendingDecision = Schema.Struct({
  environmentId: EnvironmentId,
  decision: DeviceDecision,
});
export type PendingDecision = typeof PendingDecision.Type;

export type DecisionOutboxStoreShape = DeviceOutboxStoreShape<PendingDecision>;

export const makeDecisionOutboxStore = (modify: DeviceOutboxModify): DecisionOutboxStoreShape =>
  makeDeviceOutboxStore(PendingDecision, modify);

/** Null where decisions are only sent while connected. */
export class DecisionOutboxStore extends Context.Reference<DecisionOutboxStoreShape | null>(
  "@t3tools/client-runtime/state/DecisionOutboxStore",
  { defaultValue: () => null },
) {}
