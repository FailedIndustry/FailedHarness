import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export class DeviceOutboxStorageError extends Schema.TaggedError<DeviceOutboxStorageError>()(
  "DeviceOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the change for later sync.";
  }
}

/** Changes a device keeps until an environment has them. */
export interface DeviceOutboxStoreShape<Entry> {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: ReadonlyArray<Entry>) => ReadonlyArray<Entry>,
  ) => Effect.Effect<ReadonlyArray<Entry>, DeviceOutboxStorageError>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, DeviceOutboxStorageError>;
}

/** Replaces the stored text with `next(stored)`, or keeps it when that is null. */
export type DeviceOutboxModify = (
  next: (stored: string | null) => string | null,
) => Effect.Effect<void, DeviceOutboxStorageError>;

export const modifyInMemory = (): DeviceOutboxModify => {
  let value: string | null = null;
  return (next) =>
    Effect.sync(() => {
      value = next(value) ?? value;
    });
};

/** Text that no longer decodes reads as empty. */
export function makeDeviceOutboxStore<
  Entry extends { readonly environmentId: EnvironmentId },
  Encoded,
>(entry: Schema.Codec<Entry, Encoded>, modify: DeviceOutboxModify): DeviceOutboxStoreShape<Entry> {
  const Stored = Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(entry) }));
  const decodeStored = Schema.decodeUnknownExit(Stored);
  const encodeStored = Schema.encodeSync(Stored);
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const update: DeviceOutboxStoreShape<Entry>["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: ReadonlyArray<Entry> = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((candidate) => candidate.environmentId === environmentId)
          ? stored.filter((candidate) => candidate.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}
