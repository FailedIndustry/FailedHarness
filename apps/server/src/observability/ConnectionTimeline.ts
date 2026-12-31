import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import * as ServerConfig from "../config.ts";

const FILE_PREFIX = "client-timeline-";
const KEPT_DAYS = 30;
const DAY_MAX_BYTES = 4 * 1024 * 1024;
const FLUSH_RECORDS = 128;
const FLUSH_AFTER_MS = 60_000;
const DAY_MS = 86_400_000;

/** What a frame carried, the most urgent first. A frame that carried several counts as the first. */
const FRAME_KINDS = ["snapshot", "live", "ambient", "reply", "keepalive"] as const;
type FrameKind = (typeof FRAME_KINDS)[number];

const LIVE_STREAMS: ReadonlySet<string> = new Set([
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalObserve,
]);

// Quotes inside a JSON string are escaped, so message text can never match these.
const SENT =
  /"_tag":"(Chunk|Exit)","requestId":"?([^",}]+)"?(,"values":\[\{[^{]{0,40}"(?:kind|type)":"snapshot")?/g;
const RECEIVED =
  /"_tag":"(?:(Ack|Interrupt)","requestId":"?([^",}]+)|Request","id":"?([^",}]+)"?,"tag":"([^"]+))/g;

const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface Frame {
  readonly at: number;
  readonly bytesBefore: number;
  kind: FrameKind;
  awaitsAck: boolean;
  bytes: number | undefined;
}

export interface TimelineConnection {
  readonly describe: Readonly<Record<string, unknown>>;
  /** Bytes handed to the TCP connection so far, so a frame counts as compressed. */
  readonly bytesWritten: () => number;
}

/**
 * Keeps when each frame left for a phone, its size and when the phone acknowledged it, so a slow
 * link can be replayed later (`vp run report:link convert`). Never what a frame said or about which
 * thread. It reads frames as JSON, so it wraps the socket above the one that compresses them.
 */
export class ConnectionTimeline extends Context.Reference<{
  readonly follow: (
    connection: TimelineConnection,
  ) => Effect.Effect<(socket: Socket.Socket) => Socket.Socket, never, Scope.Scope>;
}>("t3/observability/ConnectionTimeline", {
  defaultValue: () => ({ follow: () => Effect.succeed((socket) => socket) }),
}) {}

/** `append` runs apart from the sending fiber, except for the last lines of a connection. */
export const make = Effect.fnUntraced(function* (
  append: (lines: ReadonlyArray<string>) => Effect.Effect<void>,
) {
  const logScope = yield* Effect.scope;
  let connections = 0;
  return ConnectionTimeline.of({
    follow: Effect.fnUntraced(function* (connection) {
      const clock = yield* Clock.Clock;
      const openedAt = clock.currentTimeMillisUnsafe();
      const id = `${openedAt.toString(36)}-${++connections}`;
      const methods = new Map<string, string>();
      const unacknowledged = new Map<string, Array<Frame>>();
      const open = new Set<Frame>();
      let latest: Frame | undefined;
      let lines = [encodeLine({ connection: id, openedAt, ...connection.describe })];
      let flushedAt = openedAt;

      // Compression can finish after a write returns, so a frame is measured when the next begins.
      const measure = () => {
        if (latest) latest.bytes ??= connection.bytesWritten() - latest.bytesBefore;
      };
      const record = (frame: Frame, answeredAt: number | undefined) => {
        if (!open.delete(frame)) return;
        if (frame === latest) measure();
        const answeredAfter = answeredAt === undefined ? null : answeredAt - frame.at;
        lines.push(
          `["${id}",${frame.at - openedAt},${frame.bytes},"${frame.kind}",${answeredAfter}]`,
        );
      };
      const takeLines = () => {
        const taken = lines;
        lines = [];
        flushedAt = clock.currentTimeMillisUnsafe();
        return taken;
      };
      const flushIfDue = Effect.suspend(() =>
        lines.length >= FLUSH_RECORDS ||
        (lines.length > 0 && clock.currentTimeMillisUnsafe() - flushedAt >= FLUSH_AFTER_MS)
          ? Effect.asVoid(Effect.forkIn(append(takeLines()), logScope))
          : Effect.void,
      );

      const sending = (text: string) => {
        const bytesBefore = connection.bytesWritten();
        // The socket still compresses the previous frame, so both leave together: they are one.
        const joins = latest && open.has(latest) && latest.bytesBefore === bytesBefore;
        if (latest && !joins) {
          measure();
          if (!latest.awaitsAck) record(latest, undefined);
        }
        if (!latest || !joins) {
          latest = {
            at: clock.currentTimeMillisUnsafe(),
            bytesBefore,
            kind: "keepalive",
            awaitsAck: false,
            bytes: undefined,
          };
          open.add(latest);
        }
        for (const [, tag, requestId, snapshot] of text.matchAll(SENT)) {
          let kind: FrameKind = "reply";
          if (tag === "Chunk") {
            if (snapshot) kind = "snapshot";
            else kind = LIVE_STREAMS.has(methods.get(requestId!) ?? "") ? "live" : "ambient";
            latest.awaitsAck = true;
            const frames = unacknowledged.get(requestId!);
            if (frames) frames.push(latest);
            else unacknowledged.set(requestId!, [latest]);
          } else methods.delete(requestId!);
          if (FRAME_KINDS.indexOf(kind) < FRAME_KINDS.indexOf(latest.kind)) latest.kind = kind;
        }
      };
      const received = (text: string) => {
        for (const [, answer, answered, requestId, method] of text.matchAll(RECEIVED)) {
          if (requestId !== undefined) methods.set(requestId, method!);
          const frames = answered === undefined ? undefined : unacknowledged.get(answered);
          if (!frames) continue;
          const at = answer === "Ack" ? clock.currentTimeMillisUnsafe() : undefined;
          // An interrupted stream acknowledges none of its chunks any more.
          for (const frame of frames.splice(0, at === undefined ? frames.length : 1)) {
            record(frame, at);
          }
          if (frames.length === 0) unacknowledged.delete(answered!);
        }
      };

      let end = "server";
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          for (const frame of open) record(frame, undefined);
          lines.push(
            encodeLine({ connection: id, closedAt: clock.currentTimeMillisUnsafe(), end }),
          );
          return append(takeLines());
        }),
      );
      return (socket) =>
        Socket.make({
          reader: Effect.map(socket.reader, (reader) => ({
            upgrade: reader.upgrade,
            pull: reader.pull.pipe(
              Effect.tap((chunks) => {
                for (const chunk of chunks) if (typeof chunk === "string") received(chunk);
                return flushIfDue;
              }),
              Effect.tapError(() =>
                Effect.sync(() => {
                  end = "client";
                }),
              ),
            ),
          })),
          writer: Effect.map(socket.writer, (writer) => {
            const write: Socket.Writer["write"] = (chunk) =>
              Effect.suspend(() => {
                if (typeof chunk === "string") sending(chunk);
                return writer.write(chunk);
              });
            return {
              write,
              writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
            };
          }),
        });
    }),
  });
});

const dayOf = (millis: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(millis));

/** One file per UTC day, so a day's records go as a whole once they are too old. */
const makeDayFiles = Effect.gen(function* () {
  const { serverTracePath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(serverTracePath);
  const inOrder = yield* Semaphore.make(1);
  const sizeOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((stat) => Number(stat.size)),
      Effect.orElseSucceed(() => 0),
    );

  const removeOld = Effect.gen(function* () {
    // Today's file is one of the kept days, so no record outlives them.
    const oldestKept = dayOf((yield* Clock.currentTimeMillis) - (KEPT_DAYS - 1) * DAY_MS);
    for (const entry of yield* fs.readDirectory(directory)) {
      if (!entry.startsWith(FILE_PREFIX)) continue;
      if (entry.slice(FILE_PREFIX.length, FILE_PREFIX.length + 10) >= oldestKept) continue;
      yield* fs.remove(path.join(directory, entry), { force: true });
    }
  }).pipe(Effect.catch(() => Effect.logWarning("old client timelines not removed", { directory })));

  // Runs every few seconds per phone; a span each time would only crowd the trace.
  const append = Effect.fnUntraced(
    function* (lines: ReadonlyArray<string>) {
      const day = dayOf(yield* Clock.currentTimeMillis);
      const file = path.join(directory, `${FILE_PREFIX}${day}.ndjson`);
      const size = yield* sizeOf(file);
      if (size >= DAY_MAX_BYTES) return;
      yield* fs.writeFileString(file, `${lines.join("\n")}\n`, { flag: "a" });
    },
    inOrder.withPermits(1),
    Effect.catch(() => Effect.logWarning("client timeline write failed", { directory })),
  );
  return { append, removeOld };
});

export const layer = Layer.effect(
  ConnectionTimeline,
  Effect.gen(function* () {
    const files = yield* makeDayFiles;
    yield* files.removeOld.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.forkScoped);
    return yield* make(files.append);
  }),
);
