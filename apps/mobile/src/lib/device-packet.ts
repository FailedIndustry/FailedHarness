import { DevicePacketError, type DevicePacketsShape } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import { requireOptionalNativeModule } from "expo";

interface DevicePacketModule {
  /** Resends and gives up in native code, which keeps time while JavaScript timers are paused. */
  exchange(
    host: string,
    port: number,
    packet: Uint8Array,
    sendAtMs: ReadonlyArray<number>,
    giveUpMs: number,
  ): Promise<Uint8Array>;
}

const native = requireOptionalNativeModule<DevicePacketModule>("T3DevicePacket");

/** Null where this build has no UDP; decisions then go over HTTPS. */
export const sendDevicePacket: DevicePacketsShape["exchange"] | null =
  native === null
    ? null
    : ({ host, port, packet, sendAtMs, giveUpMs }) =>
        Effect.tryPromise({
          try: () => native.exchange(host, port, packet, sendAtMs, giveUpMs),
          catch: (cause) => new DevicePacketError({ cause }),
        });
