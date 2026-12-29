import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import * as ConnectionLog from "./ConnectionLog.ts";

const closed = (code: number) =>
  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code }) });

describe("ConnectionLog", () => {
  it.effect("records how a connection ended and how long the client was gone before the next", () =>
    Effect.gen(function* () {
      const lines: Array<Record<string, unknown>> = [];
      const log = ConnectionLog.make((line) => Effect.sync(() => lines.push(JSON.parse(line))));
      let carried = 700;

      const connection = Effect.fnUntraced(function* (use: "drops" | "server ends it") {
        const frames = yield* Queue.unbounded<string, Socket.SocketError>();
        const follow = yield* log.follow({
          device: "phone",
          client: { surface: "mobile" },
          compressed: false,
          traffic: () => ({ down: carried, up: 10 }),
          roundTrips: () => ({ "512": 3 }),
        });
        const reader = yield* follow(
          Socket.make({
            writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
            reader: Effect.succeed({
              pull: Queue.take(frames).pipe(Effect.map((frame) => [frame] as const)),
              upgrade: () => Effect.void,
            }),
          }),
        ).reader;
        yield* TestClock.adjust("9 seconds");
        yield* Queue.offer(frames, "ack");
        yield* reader.pull;
        carried += 5_000;
        yield* TestClock.adjust("4 seconds");
        if (use === "server ends it") return;
        yield* Queue.fail(frames, closed(1006));
        yield* Effect.flip(reader.pull);
      }, Effect.scoped);

      yield* connection("drops");
      yield* TestClock.adjust("2 seconds");
      yield* connection("server ends it");

      assert.deepStrictEqual(lines[0], {
        openedAt: "1970-01-01T00:00:00.000Z",
        durationMs: 13_000,
        device: "phone",
        surface: "mobile",
        end: "closed 1006",
        silentBeforeEndMs: 4_000,
        longestSilenceMs: 9_000,
        compressed: false,
        downBytes: 5_000,
        upBytes: 0,
        roundTripsWithinMs: { "512": 3 },
      });
      assert.strictEqual(lines[1]?.sinceLastHeardMs, 6_000);
      assert.strictEqual(lines[1]?.end, "server");
    }),
  );
});
