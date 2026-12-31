import {
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setRoutesInCatalog,
  removeCatalogValue,
  replaceCatalogValue,
  Persistence,
  DecisionOutboxStore,
  DevicePacketError,
  DevicePackets,
  type DevicePacketsShape,
  ThreadTriageOutboxStore,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  makePullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  DEVICE_PASS_RANDOM_BYTES,
  makeDevicePassKeys,
  openDevicePass,
} from "@t3tools/shared/devicePacketPass";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";

import { mobileDecisionOutboxStore } from "../state/decision-outbox-storage";
import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";
import { sendDevicePacket } from "../lib/device-packet";
import * as CatalogStore from "./catalog-store";

function targetPersistenceError(
  operation:
    | "list-targets"
    | "list-disabled-targets"
    | "register-connection"
    | "set-connection-routes"
    | "remove-connection"
    | "set-connection-enabled",
  error: ConnectionTransientError,
) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: error.message,
  });
}

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.make();
    const githubRoutingPermissions = yield* makePullRequestRoutingPermissions({
      read: catalog.read.pipe(Effect.map((document) => document.githubRoutingPermissions ?? [])),
      write: (githubRoutingPermissions) =>
        catalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((error) => targetPersistenceError("list-disabled-targets", error)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        (registration, routes) =>
          catalog
            .update((document) => registerConnectionInCatalog(document, registration, routes))
            .pipe(Effect.mapError((error) => targetPersistenceError("register-connection", error))),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        (environmentId, routes) =>
          catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(
              Effect.mapError((error) => targetPersistenceError("set-connection-routes", error)),
            ),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")((environmentId) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, environmentId))
          .pipe(Effect.mapError((error) => targetPersistenceError("remove-connection", error))),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        (environmentId, enabled) =>
          catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(
              Effect.mapError((error) => targetPersistenceError("set-connection-enabled", error)),
            ),
      ),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((candidate) => candidate.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    const random = yield* SecureRandom.SecureRandom;
    const packetError = (cause: unknown) => new DevicePacketError({ cause });
    const devicePassKeys = Effect.gen(function* () {
      const stored = (yield* catalog.read).devicePassKeys;
      if (stored !== undefined) return stored;
      const made = makeDevicePassKeys(yield* random.randomBytes(DEVICE_PASS_RANDOM_BYTES));
      // Two connections can get here at once; the first one's keys stay.
      yield* catalog.update((document) => ({
        ...document,
        devicePassKeys: document.devicePassKeys ?? made,
      }));
      return (yield* catalog.read).devicePassKeys ?? made;
    }).pipe(Effect.mapError(packetError));
    const devicePackets: DevicePacketsShape | null =
      sendDevicePacket === null
        ? null
        : {
            routeTo: (environmentId: EnvironmentId) =>
              catalog.read.pipe(
                Effect.map((document) =>
                  Option.fromUndefinedOr(
                    document.devicePacketRoutes?.find(
                      (route) => route.environmentId === environmentId,
                    ),
                  ),
                ),
                Effect.mapError(packetError),
              ),
            passKey: Effect.map(devicePassKeys, ({ publicKey }) => publicKey),
            acceptPass: Effect.fn("mobile.connectionStorage.acceptDevicePass")(function* ({
              sealedKey,
              ...route
            }: Parameters<DevicePacketsShape["acceptPass"]>[0]) {
              const known = (yield* catalog.read.pipe(
                Effect.mapError(packetError),
              )).devicePacketRoutes?.find(
                ({ environmentId }) => environmentId === route.environmentId,
              );
              // A session's key never changes, and opening a pass costs Hermes a noticeable pause.
              if (
                known?.sessionId === route.sessionId &&
                known.host === route.host &&
                known.port === route.port
              ) {
                return;
              }
              const keys = yield* devicePassKeys;
              const key = openDevicePass({ sealedKey, sessionId: route.sessionId, keys });
              if (key === null) {
                return yield* packetError("The pass was not sealed for this device.");
              }
              yield* catalog
                .update((document) => ({
                  ...document,
                  devicePacketRoutes: replaceCatalogValue(
                    document.devicePacketRoutes ?? [],
                    (value) => value.environmentId,
                    { ...route, key: Base64Url.encode(key) },
                  ),
                }))
                .pipe(Effect.mapError(packetError));
            }),
            exchange: sendDevicePacket,
          };
    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(PullRequestRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(ThreadTriageOutboxStore, mobileThreadTriageOutboxStore),
      Context.add(DecisionOutboxStore, mobileDecisionOutboxStore),
      Context.add(DevicePackets, devicePackets),
    );
  }),
);
