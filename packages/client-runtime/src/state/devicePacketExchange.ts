import {
  type DeviceLaunch,
  type DeviceMessage,
  type DeviceExchangeResult,
  DevicePacketReply,
  DevicePacketRequest,
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import {
  DEVICE_REQUEST_RANDOM_BYTES,
  deviceRequestNonce,
  openDeviceReply,
  sealDeviceRequest,
} from "@t3tools/shared/devicePacket";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DevicePacketError, DevicePackets } from "../platform/devicePackets.ts";

/**
 * The same bytes go out again until an answer comes, because the server applies a decision once.
 * The gap outlasts a satellite handover and a radio that has to wake up, so a slow answer is not
 * mistaken for a lost one.
 */
const SEND_AT_MS = [0, 3_000, 6_000, 9_000, 12_000] as const;
const GIVE_UP_MS = 15_000;

const encodeRequest = Schema.encodeEffect(Schema.toCodecJson(DevicePacketRequest));
const decodeReply = Schema.decodeUnknownEffect(Schema.toCodecJson(DevicePacketReply));
const unusable = (cause: unknown) => new DevicePacketError({ cause });

/** Sends a message without a connection. Its command id lets the socket send it again safely. */
export const sendMessageByPacket = Effect.fn("clientRuntime.state.sendMessageByPacket")(function* (
  environmentId: EnvironmentId,
  message: DeviceMessage | DeviceLaunch,
) {
  const { results } = yield* exchangeByPacket(environmentId, { decisions: [{ command: message }] });
  return results[0]!;
});

/** The device exchange in one packet each way: no connection, address check, ticket or token. */
export const exchangeByPacket = Effect.fn("clientRuntime.state.exchangeByPacket")(function* (
  environmentId: EnvironmentId,
  input: Omit<DevicePacketRequest, "protocol">,
): Effect.fn.Return<DeviceExchangeResult, DevicePacketError, SecureRandom.SecureRandom> {
  const packets = yield* DevicePackets;
  const route = packets === null ? Option.none() : yield* packets.routeTo(environmentId);
  if (packets === null || Option.isNone(route)) {
    return yield* unusable("No packet route to this environment.");
  }
  const { host, port, sessionId } = route.value;
  const key = yield* Effect.fromResult(Base64Url.decode(route.value.key)).pipe(
    Effect.mapError(unusable),
  );
  const random = yield* SecureRandom.SecureRandom;
  const nonce = deviceRequestNonce(
    yield* random.randomBytes(DEVICE_REQUEST_RANDOM_BYTES),
    yield* Clock.currentTimeMillis,
  );
  const packet = sealDeviceRequest(
    { sessionId, key },
    nonce,
    yield* encodeRequest({ protocol: ORCHESTRATION_PROTOCOL_VERSION_TEXT, ...input }).pipe(
      Effect.mapError(unusable),
    ),
  );
  if (packet === null) return yield* unusable("The request needs more than one packet.");
  const answer = yield* packets.exchange({
    host,
    port,
    packet,
    sendAtMs: SEND_AT_MS,
    giveUpMs: GIVE_UP_MS,
  });
  const opened = openDeviceReply(key, nonce, answer);
  if (opened === null) return yield* unusable("The answer was not sealed by the environment.");
  const { results, brief } = yield* decodeReply(opened.body).pipe(Effect.mapError(unusable));
  return {
    results: input.decisions.map(({ command: { commandId } }, index) => {
      const result = results[index] ?? "retry";
      return typeof result === "string"
        ? { commandId, status: result }
        : { commandId, status: "refused" as const, reason: result.refused };
    }),
    ...(brief === undefined ? {} : { brief }),
  };
});
