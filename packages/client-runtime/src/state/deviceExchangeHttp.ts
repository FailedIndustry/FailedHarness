import type { DeviceExchangeInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

// Long enough for a slow link to open the connection and lose a packet or two.
const EXCHANGE_TIMEOUT_MS = 30_000;

/** Sends a device's decisions and optionally reads its brief, in one request without a socket. */
export const exchangeWithEnvironment = Effect.fn("clientRuntime.state.exchangeWithEnvironment")(
  function* (prepared: PreparedConnection, payload: DeviceExchangeInput) {
    const http = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (Option.isNone(http)) return yield* Effect.die("The device exchange needs an HTTP client.");
    return yield* executeAuthenticatedEnvironmentHttpRequest({
      prepared,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
      group: "deviceExchange",
      method: "POST",
      url: (urls) => urls.exchange(),
      timeoutMs: EXCHANGE_TIMEOUT_MS,
      request: ({ client, headers }) =>
        client.exchange({ headers: withOrchestrationProtocolHeader(headers), payload }),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http.value));
  },
);
