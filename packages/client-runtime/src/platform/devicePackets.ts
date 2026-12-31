import { type DevicePacketPass, EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Where an environment answers device packets, and the key it answers with. */
export const DevicePacketRoute = Schema.Struct({
  environmentId: EnvironmentId,
  host: Schema.String,
  port: Schema.Number,
  sessionId: Schema.String,
  /** Unpadded base64url. */
  key: Schema.String,
});
export type DevicePacketRoute = typeof DevicePacketRoute.Type;

export class DevicePacketError extends Schema.TaggedError<DevicePacketError>()(
  "DevicePacketError",
  { cause: Schema.Defect() },
) {}

export interface DevicePacketsShape {
  readonly routeTo: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<DevicePacketRoute>, DevicePacketError>;
  /** The public key environments seal this device's packet keys to. */
  readonly passKey: Effect.Effect<string, DevicePacketError>;
  /** Opens the pass and keeps the route. */
  readonly acceptPass: (
    pass: Omit<DevicePacketRoute, "key"> & DevicePacketPass,
  ) => Effect.Effect<void, DevicePacketError>;
  /**
   * Sends one UDP packet at each of `sendAtMs` until a packet comes back, and fails at `giveUpMs`.
   */
  readonly exchange: (input: {
    readonly host: string;
    readonly port: number;
    readonly packet: Uint8Array;
    readonly sendAtMs: ReadonlyArray<number>;
    readonly giveUpMs: number;
  }) => Effect.Effect<Uint8Array, DevicePacketError>;
}

/** Opens passes. The secret half never leaves the device's secure storage. */
export const DevicePassKeyPair = Schema.Struct({
  secretKey: Schema.String,
  publicKey: Schema.String,
});

/** Null where the app cannot send UDP. */
export class DevicePackets extends Context.Reference<DevicePacketsShape | null>(
  "@t3tools/client-runtime/platform/DevicePackets",
  { defaultValue: () => null },
) {}

/** Whether this device can reach the environment by packet at all. */
export const hasDevicePacketRoute = Effect.fnUntraced(
  function* (environmentId: EnvironmentId) {
    const packets = yield* DevicePackets;
    return packets !== null && Option.isSome(yield* packets.routeTo(environmentId));
  },
  Effect.orElseSucceed(() => false),
);
