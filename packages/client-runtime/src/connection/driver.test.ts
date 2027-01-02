import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  const connection = (name: string) =>
    ({ prepared: { label: name }, session: {} }) as ConnectionDriver.RouteConnection;
  const checked = (starts: Array<string>) =>
    Effect.sync(() => {
      starts.push("checked");
      return { ...connection("checked"), refusedRouteIds: [] };
    });
  const unreachable = new ConnectionTransientError({ reason: "transport", detail: "Refused." });

  it.effect("a held route that opens is the only connection, however slow its first answer", () =>
    Effect.gen(function* () {
      const starts: Array<string> = [];
      const connecting = yield* ConnectionDriver.openHeldFirst(
        Effect.fnUntraced(function* (onOpened) {
          yield* Effect.sleep("2 seconds");
          yield* onOpened;
          yield* Effect.sleep("5 seconds");
          return connection("held");
        }),
        checked(starts),
      ).pipe(Effect.scoped, Effect.forkChild);
      yield* TestClock.adjust("7 seconds");
      expect((yield* Fiber.join(connecting)).prepared.label).toBe("held");
      expect(starts).toEqual([]);
    }),
  );

  it.effect("a refused held route leaves the checked routes to connect at once", () =>
    Effect.gen(function* () {
      const connected = yield* ConnectionDriver.openHeldFirst(
        () => Effect.fail(unreachable),
        checked([]),
      ).pipe(Effect.scoped);
      expect(connected.prepared.label).toBe("checked");
    }),
  );

  it.effect("a silent held route closes once a checked route connects", () =>
    Effect.gen(function* () {
      const starts: Array<string> = [];
      const connecting = yield* ConnectionDriver.openHeldFirst(
        () =>
          Effect.acquireRelease(Effect.void, () => Effect.sync(() => starts.push("closed"))).pipe(
            Effect.andThen(Effect.never),
          ),
        checked(starts),
      ).pipe(
        Effect.tap(() => Effect.sync(() => starts.push("connected"))),
        Effect.scoped,
        Effect.forkChild,
      );
      yield* TestClock.adjust("2999 millis");
      expect(starts).toEqual([]);
      yield* TestClock.adjust("1 millis");
      expect((yield* Fiber.join(connecting)).prepared.label).toBe("checked");
      expect(starts).toEqual(["checked", "closed", "connected"]);
    }),
  );

  it.effect("a slow held route still wins when no checked route connects", () =>
    Effect.gen(function* () {
      const connecting = yield* ConnectionDriver.openHeldFirst(
        () => Effect.as(Effect.sleep("6 seconds"), connection("held")),
        Effect.fail(unreachable),
      ).pipe(Effect.scoped, Effect.forkChild);
      yield* TestClock.adjust("6 seconds");
      expect((yield* Fiber.join(connecting)).prepared.label).toBe("held");
    }),
  );
});
