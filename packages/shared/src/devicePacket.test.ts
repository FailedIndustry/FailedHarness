import { describe, expect, it } from "vite-plus/test";

import {
  DEVICE_PACKET_MAX_BYTES,
  DEVICE_PACKET_NONCE_BYTES,
  DEVICE_REQUEST_RANDOM_BYTES,
  deviceRequestNonce,
  isDevicePacketSession,
  openDeviceReply,
  readDeviceRequest,
  sealDeviceReply,
  sealDeviceRequest,
} from "./devicePacket.ts";

const sessionId = "0f8a2c54-9d1e-4b7a-8c3d-5e6f70819203";
const key = new Uint8Array(32).fill(7);
const nonce = Uint8Array.from({ length: 24 }, (_, index) => index);
const replyNonce = new Uint8Array(24).fill(9);
const body = {
  decisions: [{ command: { type: "runtime-request.respond", decision: "accept" } }],
};
const sealed = sealDeviceRequest({ sessionId, key }, nonce, body)!;

describe("devicePacket", () => {
  it("carries a request and the answer to it", () => {
    const request = readDeviceRequest(sealed)!;
    expect(request.sessionId).toBe(sessionId);
    expect(request.open(key)).toEqual({ body });
    const reply = sealDeviceReply(key, request.nonce, replyNonce, { results: ["accepted"] })!;
    expect(openDeviceReply(key, nonce, reply)).toEqual({ body: { results: ["accepted"] } });
  });

  it("refuses a packet with any byte changed", () => {
    for (let index = 0; index < sealed.length; index += 1) {
      const changed = Uint8Array.from(sealed);
      changed[index]! ^= 1;
      expect(readDeviceRequest(changed)?.open(key) ?? null).toBeNull();
    }
  });

  it("says when it was sent, under the seal", () => {
    const sentAtMs = Date.UTC(2027, 0, 6, 12, 30, 15);
    const random = new Uint8Array(DEVICE_REQUEST_RANDOM_BYTES).fill(3);
    const timed = deviceRequestNonce(random, sentAtMs + 999);
    expect(timed).toHaveLength(DEVICE_PACKET_NONCE_BYTES);
    const packet = sealDeviceRequest({ sessionId, key }, timed, body)!;
    expect(packet).toHaveLength(sealed.length);
    // A server may hand over a view into a larger buffer.
    const viewed = Buffer.concat([Buffer.alloc(7), packet]).subarray(7);
    expect(readDeviceRequest(viewed)).toMatchObject({ sentAtMs });
    expect(readDeviceRequest(viewed)?.open(key)).toEqual({ body });
  });

  it("refuses another session's key", () => {
    expect(readDeviceRequest(sealed)!.open(new Uint8Array(32).fill(8))).toBeNull();
  });

  it("refuses an answer to another request, and a request returned as its answer", () => {
    const reply = sealDeviceReply(key, nonce, replyNonce, { results: [] })!;
    expect(openDeviceReply(key, replyNonce, reply)).toBeNull();
    expect(openDeviceReply(key, nonce, sealed)).toBeNull();
    expect(
      readDeviceRequest(sealDeviceReply(key, nonce, nonce, body)!)?.open(key) ?? null,
    ).toBeNull();
  });

  it("returns null for a body that needs a second packet", () => {
    const text = Array.from({ length: 2_000 }, (_, index) =>
      String.fromCodePoint(33 + ((index * 7919) % 5_000)),
    ).join("");
    expect(sealDeviceRequest({ sessionId, key }, nonce, { text })).toBeNull();
    expect(sealDeviceReply(key, nonce, replyNonce, { text })).toBeNull();
  });

  it("ignores bytes that are no request", () => {
    expect(readDeviceRequest(new Uint8Array(0))).toBeNull();
    expect(readDeviceRequest(sealed.slice(0, 57))).toBeNull();
    expect(readDeviceRequest(new Uint8Array(DEVICE_PACKET_MAX_BYTES + 1).fill(1))).toBeNull();
  });

  it("names only UUID sessions", () => {
    expect(isDevicePacketSession(sessionId)).toBe(true);
    expect(isDevicePacketSession("reusable-dev-session")).toBe(false);
  });
});
