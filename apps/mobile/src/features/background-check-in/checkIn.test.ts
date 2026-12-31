import { ConnectionDriver, EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { type DeviceBrief, EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { beforeEach, vi } from "vite-plus/test";

const device = vi.hoisted(() => ({
  granted: true,
  alertsOn: true,
  shown: new Map<string, { title: string; body: string }>(),
  brief: null as unknown,
  asked: [] as unknown[],
  file: { leftAt: "2026-12-30T10:00:00.000Z", briefedAt: {}, alerted: [] as string[] },
}));

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => ({ granted: device.granted }),
  setNotificationCategoryAsync: async () => undefined,
  registerTaskAsync: async () => null,
  scheduleNotificationAsync: async (request: {
    identifier: string;
    content: { title: string; body: string };
  }) => void device.shown.set(request.identifier, request.content),
  getPresentedNotificationsAsync: async () =>
    [...device.shown.keys()].map((identifier) => ({ request: { identifier } })),
  dismissNotificationAsync: async (identifier: string) => void device.shown.delete(identifier),
}));
vi.mock("../../connection/background-launch", () => ({ releaseHeldConnections: () => {} }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: null }));
vi.mock("../../persistence/imperative", () => ({
  loadPreferences: async () => ({ backgroundAlerts: device.alertsOn }),
}));
vi.mock("../../state/thread-outbox", () => ({ threadOutboxManager: {} }));
vi.mock("../../state/thread-outbox-storage", () => ({ expoThreadOutboxStorage: {} }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    decisions: {
      takeRefused: () => [],
      checkIn: (_registry: unknown, _environmentId: unknown, _prepare: unknown, brief: unknown) => {
        device.asked.push(brief);
        return Effect.succeed(brief === undefined ? undefined : device.brief);
      },
    },
  },
}));
vi.mock("./checkInState", () => ({
  readCheckInState: Effect.sync(() => device.file),
  recordBriefs: (
    briefs: ReadonlyArray<{ environmentId: string; asOf: string }>,
    alerted: ReadonlyArray<string>,
  ) =>
    Effect.sync(() => {
      device.file = {
        ...device.file,
        briefedAt: Object.fromEntries(briefs.map((brief) => [brief.environmentId, brief.asOf])),
        alerted: [...device.file.alerted, ...alerted],
      };
    }),
}));

import { checkIn } from "./checkIn";

const environmentId = EnvironmentId.make("env-1");
const waitingFor = (...ids: ReadonlyArray<string>): DeviceBrief => ({
  asOf: "2026-12-30T11:00:00.000Z",
  waiting: ids.map((id) => ({
    threadId: ThreadId.make("thread-1"),
    title: "Fix the build",
    requestId: RuntimeRequestId.make(id),
    kind: "approval",
    text: "Run rm -rf dist?",
  })),
  finished: [],
});

const run = (options: { readonly brief: boolean }) =>
  checkIn(options).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.effect(
          EnvironmentRegistry.EnvironmentRegistry,
          SubscriptionRef.make(
            new Map([[environmentId, { enabled: true, target: { environmentId } }]]),
          ).pipe(Effect.map((entries) => ({ entries }) as never)),
        ),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
        Layer.succeed(ConnectionDriver.ConnectionDriver, { prepare: () => Effect.void } as never),
      ),
    ),
  );

beforeEach(() => {
  device.granted = true;
  device.alertsOn = true;
  device.shown.clear();
  device.asked = [];
  device.file = { leftAt: "2026-12-30T10:00:00.000Z", briefedAt: {}, alerted: [] };
});

it.effect("alerts once per request, and removes the alert when the request closes elsewhere", () =>
  Effect.gen(function* () {
    device.brief = waitingFor("a", "b");
    yield* run({ brief: true });
    expect([...device.shown.keys()]).toEqual(["request:a", "request:b"]);

    // The user swipes one away; it stays away.
    device.shown.delete("request:a");
    yield* run({ brief: true });
    expect([...device.shown.keys()]).toEqual(["request:b"]);

    device.brief = waitingFor("a");
    yield* run({ brief: true });
    expect([...device.shown.keys()]).toEqual([]);
    expect(device.asked).toEqual([
      { finishedSince: "2026-12-30T10:00:00.000Z" },
      { finishedSince: "2026-12-30T11:00:00.000Z" },
      { finishedSince: "2026-12-30T11:00:00.000Z" },
    ]);
  }),
);

it.effect("keeps an alert when the brief had no room to name every request", () =>
  Effect.gen(function* () {
    device.brief = waitingFor("a");
    yield* run({ brief: true });
    device.brief = { ...waitingFor("b"), more: 1 };
    yield* run({ brief: true });
    expect([...device.shown.keys()]).toEqual(["request:a", "request:b"]);
  }),
);

it.effect.each([
  ["the system does not allow notifications", { granted: false }],
  ["the user turned the check off", { alertsOn: false }],
])("still sends decisions, but asks for no brief, when %s", ([, change]) =>
  Effect.gen(function* () {
    Object.assign(device, change);
    yield* run({ brief: true });
    expect(device.asked).toEqual([undefined]);
    expect(device.shown.size).toBe(0);
  }),
);
