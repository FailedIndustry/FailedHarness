import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import * as ServerConfig from "../config.ts";

const LOG_MAX_BYTES = 1024 * 1024;
const LOG_MAX_FILES = 4;

export interface ClientConnection {
  /** The same for every connection of one client, also after its session renewed. */
  readonly device: string;
  readonly client: Readonly<Record<string, unknown>>;
  readonly compressed: boolean;
  /** Bytes the TCP connection carried so far. */
  readonly traffic: () => { readonly down: number; readonly up: number };
  readonly roundTrips: () => Readonly<Record<string, number>>;
}

/** Writes one line per client connection when it ends, to study how real links behave. */
export class ConnectionLog extends Context.Reference<{
  /** Follows the connection through its socket until the scope closes. */
  readonly follow: (
    connection: ClientConnection,
  ) => Effect.Effect<(socket: Socket.Socket) => Socket.Socket, never, Scope.Scope>;
}>("t3/observability/ConnectionLog", {
  defaultValue: () => ({ follow: () => Effect.succeed((socket) => socket) }),
}) {}

const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const describeEnd = ({ reason }: Socket.SocketError) =>
  reason._tag === "SocketCloseError" ? `closed ${reason.code}` : reason._tag;

export const make = (write: (line: string) => Effect.Effect<void>) => {
  const lastHeardFrom = new Map<string, number>();
  return ConnectionLog.of({
    follow: Effect.fnUntraced(function* (connection) {
      const clock = yield* Clock.Clock;
      const now = () => clock.currentTimeMillisUnsafe();
      const openedAt = now();
      const before = lastHeardFrom.get(connection.device);
      const trafficBefore = connection.traffic();
      let heardAt = openedAt;
      let longestSilenceMs = 0;
      let end = "server";
      const heard = () => {
        const at = now();
        longestSilenceMs = Math.max(longestSilenceMs, at - heardAt);
        heardAt = at;
        lastHeardFrom.set(connection.device, at);
      };
      heard();
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          const traffic = connection.traffic();
          const endedAt = now();
          return write(
            encodeLine({
              openedAt: DateTime.formatIso(DateTime.makeUnsafe(openedAt)),
              durationMs: endedAt - openedAt,
              device: connection.device,
              ...connection.client,
              ...(before === undefined ? {} : { sinceLastHeardMs: openedAt - before }),
              end,
              silentBeforeEndMs: endedAt - heardAt,
              longestSilenceMs,
              compressed: connection.compressed,
              downBytes: traffic.down - trafficBefore.down,
              upBytes: traffic.up - trafficBefore.up,
              roundTripsWithinMs: connection.roundTrips(),
            }),
          );
        }),
      );
      return (socket) =>
        Socket.make({
          writer: socket.writer,
          reader: Effect.map(socket.reader, (reader) => ({
            upgrade: reader.upgrade,
            pull: reader.pull.pipe(
              Effect.tap(() => Effect.sync(heard)),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  end = describeEnd(error);
                }),
              ),
            ),
          })),
        });
    }),
  });
};

export const layer = Layer.effect(
  ConnectionLog,
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const filePath = path.join(path.dirname(serverTracePath), "client-connections.ndjson");
    const attempt = <A>(operation: "initialize" | "write", run: () => A) =>
      Effect.try({
        try: run,
        catch: (cause) => new RotatingFileSinkError({ operation, filePath, cause }),
      });
    const sink = yield* attempt(
      "initialize",
      () =>
        new RotatingFileSink({
          filePath,
          maxBytes: LOG_MAX_BYTES,
          maxFiles: LOG_MAX_FILES,
          throwOnError: true,
        }),
    ).pipe(
      Effect.catch(() =>
        Effect.logWarning("client connection log unavailable", { filePath }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    if (sink === undefined) return ConnectionLog.defaultValue();
    return make((line) =>
      attempt("write", () => sink.write(`${line}\n`)).pipe(
        Effect.catch(() => Effect.logWarning("client connection log write failed", { filePath })),
      ),
    );
  }),
);
