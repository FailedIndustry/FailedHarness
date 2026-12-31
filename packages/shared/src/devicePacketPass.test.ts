import { expect, it } from "vite-plus/test";

import { makeDevicePassKeys, openDevicePass, sealDevicePass } from "./devicePacketPass.ts";

const sessionId = "0f8a2c54-9d1e-4b7a-8c3d-5e6f70819203";
const key = new Uint8Array(32).fill(7);
const phone = makeDevicePassKeys(new Uint8Array(32).fill(1));
const seal = (devicePublicKey: string) =>
  sealDevicePass({ key, sessionId, devicePublicKey, random: new Uint8Array(32).fill(2) });

it("hands a packet key to the device that asked, and to nobody else", () => {
  const sealedKey = seal(phone.publicKey)!;
  expect(openDevicePass({ sealedKey, sessionId, keys: phone })).toEqual(key);
  const gateway = makeDevicePassKeys(new Uint8Array(32).fill(3));
  expect(openDevicePass({ sealedKey, sessionId, keys: gateway })).toBeNull();
  expect(openDevicePass({ sealedKey, sessionId: "another", keys: phone })).toBeNull();
  expect(openDevicePass({ sealedKey: "", sessionId, keys: phone })).toBeNull();
});

it.each([
  ["a short key", "AAAA"],
  ["no base64", "!"],
  // Would make a secret everyone knows.
  ["the zero point", "A".repeat(43)],
])("seals nothing to %s", (_name, devicePublicKey) => {
  expect(seal(devicePublicKey)).toBeNull();
});
