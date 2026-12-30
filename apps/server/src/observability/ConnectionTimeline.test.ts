import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ConnectionTimeline from "./ConnectionTimeline.ts";

const chunk = (requestId: string, value: unknown) =>
  JSON.stringify({ _tag: "Chunk", requestId, values: [value] });

/** A socket whose client says what `client` is given, and which only counts what is written. */
const makeSocket = Effect.gen(function* () {
  const client = yield* Queue.unbounded<string, Socket.SocketError>();
  let bytesWritten = 1_000;
  const count = (frame: string | Uint8Array | Socket.CloseEvent) =>
    Effect.sync(() => {
      bytesWritten += typeof frame === "string" ? 10 + Math.ceil(frame.length / 100) : 0;
    });
  return {
    client,
    bytesWritten: () => bytesWritten,
    socket: Socket.make({
      writer: Effect.succeed({
        write: count,
        writeAll: (frames) => Effect.forEach(frames, count, { discard: true }),
      }),
      reader: Effect.succeed({
        pull: Queue.take(client).pipe(Effect.map((frame) => [frame] as const)),
        upgrade: () => Effect.void,
      }),
    }),
  };
});

describe("ConnectionTimeline", () => {
  it.effect("records what each frame was, its size and when the phone answered, not its text", () =>
    Effect.gen(function* () {
      const lines: Array<unknown> = [];
      const timeline = yield* ConnectionTimeline.make((added) =>
        Effect.sync(() => lines.push(...added.map((line) => JSON.parse(line)))),
      );
      yield* Effect.gen(function* () {
        const { client, bytesWritten, socket } = yield* makeSocket;
        const follow = yield* timeline.follow({ describe: { compact: true }, bytesWritten });
        const reader = yield* follow(socket).reader;
        const writer = yield* follow(socket).writer;
        const hear = (...messages: ReadonlyArray<object>) =>
          Queue.offer(client, JSON.stringify(messages)).pipe(Effect.andThen(reader.pull));
        const subscribe = (id: string, tag: string) =>
          ({
            _tag: "Request",
            id,
            tag,
            payload: { threadId: "secret-thread" },
            headers: [],
          }) as const;

        yield* hear(
          subscribe("1", ORCHESTRATION_V2_WS_METHODS.subscribeThread),
          subscribe("2", ORCHESTRATION_V2_WS_METHODS.subscribeShell),
        );
        yield* writer.write(chunk("1", { kind: "snapshot", text: "secret" }));
        yield* TestClock.adjust("300 millis");
        // Text that looks like the protocol is still only text.
        const tricky = { kind: "event", text: '"_tag":"Chunk","requestId":"9"' };
        yield* writer.write(`[${chunk("2", { kind: "row" })},${chunk("1", tricky)}]`);
        yield* TestClock.adjust("400 millis");
        yield* hear({ _tag: "Ack", requestId: "1" });
        yield* hear({ _tag: "Ack", requestId: "2" });
        yield* writer.write(
          JSON.stringify({ _tag: "Exit", requestId: "3", exit: { _tag: "Success" } }),
        );
        yield* writer.write(chunk("2", { kind: "row" }));
        yield* writer.write('{"_tag":"Pong"}');
        yield* hear({ _tag: "Interrupt", requestId: "2" });
      }).pipe(Effect.scoped);

      const [opened, ...rest] = lines;
      const id = (opened as { readonly connection: string }).connection;
      assert.deepStrictEqual(opened, { connection: id, openedAt: 0, compact: true });
      assert.deepStrictEqual(rest, [
        [id, 0, 11, "snapshot", 700],
        [id, 300, 12, "live", 400],
        [id, 700, 11, "reply", null],
        [id, 700, 11, "ambient", null],
        [id, 700, 11, "keepalive", null],
        { connection: id, closedAt: 700, end: "server" },
      ]);
      assert.notInclude(JSON.stringify(lines), "secret");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps one file a day and removes a day after 30", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { serverTracePath } = yield* ServerConfig.ServerConfig;
      const directory = path.dirname(serverTracePath);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* TestClock.setTime(Date.parse("2026-03-31T12:00:00Z"));
      const file = (day: string) => `client-timeline-${day}.ndjson`;
      yield* Effect.forEach(["2026-03-01", "2026-03-02"], (day) =>
        fs.writeFileString(path.join(directory, file(day)), "old\n"),
      );
      const swept = yield* Deferred.make<void>();
      const watched = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        remove: (target, options) =>
          fs.remove(target, options).pipe(Effect.tap(() => Deferred.succeed(swept, undefined))),
      });
      yield* Effect.gen(function* () {
        const timeline = yield* ConnectionTimeline.ConnectionTimeline;
        yield* Effect.scoped(timeline.follow({ describe: {}, bytesWritten: () => 0 }));
        yield* Deferred.await(swept);
      }).pipe(Effect.provide(ConnectionTimeline.layer.pipe(Layer.provide(watched))));

      const kept = (yield* fs.readDirectory(directory)).filter((name) => name.endsWith(".ndjson"));
      assert.deepStrictEqual(kept.toSorted(), [file("2026-03-02"), file("2026-03-31")]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "timeline-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
