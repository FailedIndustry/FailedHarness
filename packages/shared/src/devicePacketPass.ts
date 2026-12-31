import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

/**
 * How a device gets its packet key through a gateway that reads the HTTPS it forwards. The device
 * names a public key in its signed DPoP proof, so the gateway cannot name its own, and the server
 * seals the packet key to it. Keys and seals travel as unpadded base64url.
 */

const KEY_BYTES = 32;
export const DEVICE_PASS_RANDOM_BYTES = KEY_BYTES;

const decode = (value: string) => Result.getOrThrow(Base64Url.decode(value));

// The key seals one message, so its nonce never repeats.
const cipher = (shared: Uint8Array, from: Uint8Array, to: Uint8Array, sessionId: string) => {
  const info = new TextEncoder().encode(
    `t3-device-packet-pass:${Base64Url.encode(from)}:${Base64Url.encode(to)}:${sessionId}`,
  );
  return xchacha20poly1305(hkdf(sha256, shared, undefined, info, KEY_BYTES), new Uint8Array(24));
};

export interface DevicePassKeys {
  readonly secretKey: string;
  readonly publicKey: string;
}

export const makeDevicePassKeys = (random: Uint8Array): DevicePassKeys => ({
  secretKey: Base64Url.encode(random),
  publicKey: Base64Url.encode(x25519.getPublicKey(random)),
});

/** Null when the device named something that is no key. */
export function sealDevicePass(input: {
  readonly key: Uint8Array;
  readonly sessionId: string;
  readonly devicePublicKey: string;
  readonly random: Uint8Array;
}): string | null {
  try {
    const to = decode(input.devicePublicKey);
    const from = x25519.getPublicKey(input.random);
    const shared = x25519.getSharedSecret(input.random, to);
    const sealed = cipher(shared, from, to, input.sessionId).encrypt(input.key);
    const pass = new Uint8Array(from.length + sealed.length);
    pass.set(from);
    pass.set(sealed, from.length);
    return Base64Url.encode(pass);
  } catch {
    return null;
  }
}

/** Null when the pass was not made for this device and session. */
export function openDevicePass(input: {
  readonly sealedKey: string;
  readonly sessionId: string;
  readonly keys: DevicePassKeys;
}): Uint8Array | null {
  try {
    const pass = decode(input.sealedKey);
    const from = pass.slice(0, KEY_BYTES);
    const shared = x25519.getSharedSecret(decode(input.keys.secretKey), from);
    return cipher(shared, from, decode(input.keys.publicKey), input.sessionId).decrypt(
      pass.slice(KEY_BYTES),
    );
  } catch {
    return null;
  }
}
