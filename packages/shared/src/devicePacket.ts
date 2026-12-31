import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { deflateSync, inflateSync } from "fflate";

/**
 * One sealed UDP packet each way. Request: version, session id, nonce, sealed body. Answer: nonce,
 * sealed body, bound to the request's nonce. The shared key replaces what a connection would prove.
 */

/** Fits the smallest path MTU of IPv6, which every mobile network and tunnel carries whole. */
export const DEVICE_PACKET_MAX_BYTES = 1_200;

const VERSION = 1;
const SESSION_ID_BYTES = 16;
export const DEVICE_PACKET_NONCE_BYTES = 24;
const HEADER_BYTES = 1 + SESSION_ID_BYTES;
const TAG_BYTES = 16;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Both ends must hold the same bytes: a change needs a new VERSION.
const DICTIONARY = new TextEncoder().encode(
  '"runId":"interactionMode""reason":"failed":true,"more":"type":"thread.stop""type":"run.interrupt""type":"user-input.dismiss""finished":[{"kind":"approval""label":"Decline","decision":"decline"}],"label":"Allow once","decision":"accept"},"choices":[{"label":"","answer":"","questionId":""text":""kind":"question","requestId":"","title":"","waiting":[{"threadId":"","brief":{"asOf":"2027-01-01T00:00:00.000Z","results":["accepted"],"brief":{"finishedSince":"2027-01-01T00:00:00.000Z"}},"answers":{"onlyDuringRun":""decision":"acceptForSession""decision":"accept"}}]"requestId":"runtime-request:","threadId":"thread:","commandId":"{"protocol":"2","decisions":[{"command":{"type":"runtime-request.respond","commandId":"',
);

const pack = (body: unknown) =>
  deflateSync(new TextEncoder().encode(JSON.stringify(body)), { level: 9, dictionary: DICTIONARY });
const unpack = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder().decode(inflateSync(bytes, { dictionary: DICTIONARY })));

const uuidToBytes = (uuid: string) =>
  Uint8Array.from(uuid.replaceAll("-", "").match(/../g)!, (pair) => Number.parseInt(pair, 16));
const bytesToUuid = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

const join = (...parts: ReadonlyArray<Uint8Array>) => {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

/** Random bytes a request's nonce needs; the rest is when it was sent. */
export const DEVICE_REQUEST_RANDOM_BYTES = 20;

/** Longer than a satellite holds a packet and than a phone's clock is off. */
export const DEVICE_REQUEST_MAX_AGE_MS = 5 * 60_000;

/**
 * The seal covers the time, so whoever holds a packet back cannot deliver it after its owner gave
 * up on it. It takes the place of random bytes and costs none.
 */
export function deviceRequestNonce(random: Uint8Array, sentAtMs: number): Uint8Array {
  const time = new Uint8Array(4);
  new DataView(time.buffer).setUint32(0, Math.floor(sentAtMs / 1_000));
  return join(time, random);
}

/** Only such a session can be named in a packet. */
export const isDevicePacketSession = (sessionId: string) => UUID.test(sessionId);

export interface DevicePacketKey {
  readonly sessionId: string;
  readonly key: Uint8Array;
}

/** Null when the body needs more than one packet. */
export function sealDeviceRequest(
  { sessionId, key }: DevicePacketKey,
  nonce: Uint8Array,
  body: unknown,
): Uint8Array | null {
  const header = join(Uint8Array.of(VERSION), uuidToBytes(sessionId));
  const packet = join(header, nonce, xchacha20poly1305(key, nonce, header).encrypt(pack(body)));
  return packet.length <= DEVICE_PACKET_MAX_BYTES ? packet : null;
}

export interface SealedDeviceRequest {
  /** Claimed until the packet opens with that session's key. */
  readonly sessionId: string;
  readonly nonce: Uint8Array;
  /** Claimed until the packet opens. */
  readonly sentAtMs: number;
  /** Null when the packet was not sealed with this key. */
  readonly open: (key: Uint8Array) => { readonly body: unknown } | null;
}

/** Null for bytes that cannot be a request. */
export function readDeviceRequest(packet: Uint8Array): SealedDeviceRequest | null {
  const bodyAt = HEADER_BYTES + DEVICE_PACKET_NONCE_BYTES;
  if (
    packet[0] !== VERSION ||
    packet.length <= bodyAt + TAG_BYTES ||
    packet.length > DEVICE_PACKET_MAX_BYTES
  ) {
    return null;
  }
  const header = packet.slice(0, HEADER_BYTES);
  const nonce = packet.slice(HEADER_BYTES, bodyAt);
  return {
    sessionId: bytesToUuid(header.slice(1)),
    nonce,
    sentAtMs: new DataView(nonce.buffer, nonce.byteOffset).getUint32(0) * 1_000,
    open: (key) => openWith(key, nonce, header, packet.slice(bodyAt)),
  };
}

function openWith(key: Uint8Array, nonce: Uint8Array, bound: Uint8Array, sealed: Uint8Array) {
  try {
    return { body: unpack(xchacha20poly1305(key, nonce, bound).decrypt(sealed)) };
  } catch {
    return null;
  }
}

/** Null when the body needs more than one packet. */
export function sealDeviceReply(
  key: Uint8Array,
  requestNonce: Uint8Array,
  nonce: Uint8Array,
  body: unknown,
): Uint8Array | null {
  const packet = join(nonce, xchacha20poly1305(key, nonce, requestNonce).encrypt(pack(body)));
  return packet.length <= DEVICE_PACKET_MAX_BYTES ? packet : null;
}

/** Null when this is not the answer to that request. */
export function openDeviceReply(key: Uint8Array, requestNonce: Uint8Array, packet: Uint8Array) {
  if (packet.length <= DEVICE_PACKET_NONCE_BYTES + TAG_BYTES) return null;
  return openWith(
    key,
    packet.slice(0, DEVICE_PACKET_NONCE_BYTES),
    requestNonce,
    packet.slice(DEVICE_PACKET_NONCE_BYTES),
  );
}
