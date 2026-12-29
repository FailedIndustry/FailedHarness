import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import { makeCompactDecoder } from "@t3tools/shared/compactWire";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { writeCompactFrames } from "./compactWireSocket.ts";

const inflate = (parts: ReadonlyArray<Uint8Array>) =>
  NodeZlib.inflateRawSync(Buffer.concat(parts), {
    finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
  });

describe("writeCompactFrames", () => {
  it.effect(
    "sends JSON frames as one compressed stream, in order and in parts a slow link can carry",
    () =>
      Effect.gen(function* () {
        const sent: Array<string | Uint8Array | Socket.CloseEvent> = [];
        const writer = yield* writeCompactFrames(
          Socket.make({
            reader: Effect.never,
            writer: Effect.succeed({
              write: (chunk) => Effect.sync(() => void sent.push(chunk)),
              writeAll: (chunks) => Effect.sync(() => void sent.push(...chunks)),
            }),
          }),
        ).writer;
        const noise = Array.from({ length: 30_000 }, (_, index) => Math.sin(index));
        const messages = [{ words: "again and again ".repeat(40) }, { noise }, { words: "again" }];

        yield* writer.write(JSON.stringify(messages[0]));
        const first = sent.length;
        yield* Effect.all(
          [writer.write(JSON.stringify(messages[1])), writer.write(JSON.stringify(messages[2]))],
          { concurrency: "unbounded" },
        );

        const parts = sent.filter((frame) => frame instanceof Uint8Array);
        assert.strictEqual(first, 1);
        assert.strictEqual(parts.length, sent.length);
        assert.isBelow(parts[0]!.length, 80);
        assert.isAbove(parts.length, 4);
        assert.isTrue(parts.every((part) => part.length <= 48 * 1024));
        assert.deepStrictEqual(makeCompactDecoder()(inflate(parts)), messages);
      }).pipe(Effect.scoped),
  );
});
