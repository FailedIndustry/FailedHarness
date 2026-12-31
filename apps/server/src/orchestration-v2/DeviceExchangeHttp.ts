import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as DeviceExchange from "./DeviceExchange.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "deviceExchange",
  Effect.fnUntraced(function* (handlers) {
    const exchange = yield* DeviceExchange.make;
    return handlers.handle(
      "exchange",
      Effect.fn("environment.deviceExchange.exchange")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        if (args.payload.decisions.length > 0) {
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
        }
        return yield* exchange(args.payload).pipe(
          Effect.catch((cause) => failEnvironmentInternal("device_brief_failed", cause)),
          traceLocalHandlerWork,
        );
      }),
    );
  }),
);
