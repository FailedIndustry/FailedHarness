import { makeCompactDecoder } from "@t3tools/shared/compactWire";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { Inflate } from "fflate";

function makeInflater() {
  let parts: Array<Uint8Array> = [];
  const inflate = new Inflate((part) => parts.push(part));
  return (chunk: Uint8Array): Uint8Array => {
    parts = [];
    inflate.push(chunk);
    if (parts.length === 1) return parts[0]!;
    const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      whole.set(part, offset);
      offset += part.length;
    }
    return whole;
  };
}

/**
 * Reads the compact format in binary frames and JSON in text frames, so a server that does not know
 * the format still works. A client that passes this to `RpcSessionOptions` asks servers for it.
 */
export const compactWireSerialization = RpcSerialization.RpcSerialization.of({
  ...RpcSerialization.json,
  makeUnsafe: () => {
    const json = RpcSerialization.json.makeUnsafe();
    const inflate = makeInflater();
    const decode = makeCompactDecoder();
    return {
      encode: json.encode,
      // A frame holds one message or an array of them.
      decode: (data) =>
        typeof data === "string" ? json.decode(data) : decode(inflate(data)).flat(),
    };
  },
});
