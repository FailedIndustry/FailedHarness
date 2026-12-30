import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

import {
  type DeviceOutboxModify,
  type DeviceOutboxStoreShape,
  makeDeviceOutboxStore,
  modifyInMemory,
} from "./deviceOutboxStore.ts";

export const PendingThreadTriage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("settle") }),
    Schema.Struct({ type: Schema.Literal("snooze"), snoozedUntil: Schema.String }),
  ]),
  queuedAt: Schema.DateTimeUtcFromString,
  /** The thread as the user saw it; if it shows otherwise on reconnect, the change is dropped. */
  seen: Schema.String,
});
export type PendingThreadTriage = typeof PendingThreadTriage.Type;
export type PendingThreadTriages = ReadonlyArray<PendingThreadTriage>;

/**
 * Settle and snooze taken while an environment is offline, kept apart from the environment
 * cache so clearing the cache does not drop them. Removing the environment does.
 */
export type ThreadTriageOutboxStoreShape = DeviceOutboxStoreShape<PendingThreadTriage>;

export const makeThreadTriageOutboxStore = (
  modify: DeviceOutboxModify,
): ThreadTriageOutboxStoreShape => makeDeviceOutboxStore(PendingThreadTriage, modify);

export class ThreadTriageOutboxStore extends Context.Reference<ThreadTriageOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadTriageOutboxStore",
  {
    defaultValue: () => makeThreadTriageOutboxStore(modifyInMemory()),
  },
) {}
