import * as NodeZlib from "node:zlib";

import { makeCompactEncoder } from "@t3tools/shared/compactWire";
import { SOCKET_FRAME_PART_BYTES } from "@t3tools/shared/socketFrameParts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const makeCompressor = Effect.acquireRelease(
  Effect.sync(() => {
    const deflate = NodeZlib.createDeflateRaw();
    let output: Array<Buffer> = [];
    let failure: Error | undefined;
    deflate.on("data", (part: Buffer) => output.push(part));
    deflate.on("error", (error) => {
      failure = error;
    });
    const compress = (chunk: Uint8Array) =>
      Effect.callback<Uint8Array, Socket.SocketError>((resume) => {
        output = [];
        deflate.write(chunk);
        deflate.flush(NodeZlib.constants.Z_SYNC_FLUSH, () =>
          resume(
            failure === undefined
              ? Effect.succeed(Buffer.concat(output))
              : Effect.fail(
                  new Socket.SocketError({
                    reason: new Socket.SocketWriteError({ cause: failure }),
                  }),
                ),
          ),
        );
      });
    return { deflate, compress };
  }),
  ({ deflate }) => Effect.sync(() => deflate.close()),
);

/**
 * Rewrites JSON frames in the compact format and compresses them as one stream, because a tunnel
 * can drop the WebSocket's own compression. Wrap the socket itself: the format depends on frame
 * order, and the RPC server can hold back or reorder a message after it serialized it. The receiver
 * joins the stream again, so a long frame leaves in parts that each prove the link is alive.
 */
export function writeCompactFrames(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const writer = yield* socket.writer;
      const { compress } = yield* makeCompressor;
      const inOrder = yield* Semaphore.make(1);
      const encode = makeCompactEncoder();
      const write = (chunk: string | Uint8Array | Socket.CloseEvent) =>
        typeof chunk === "string"
          ? Effect.suspend(() => compress(encode(decodeJson(chunk)))).pipe(
              Effect.flatMap((frame) => {
                const parts: Array<Uint8Array> = [];
                for (let start = 0; start < frame.length; start += SOCKET_FRAME_PART_BYTES) {
                  parts.push(frame.subarray(start, start + SOCKET_FRAME_PART_BYTES));
                }
                return Arr.isArrayNonEmpty(parts) ? writer.writeAll(parts) : Effect.void;
              }),
              inOrder.withPermits(1),
            )
          : writer.write(chunk);
      return {
        write,
        writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
      };
    }),
  });
}
