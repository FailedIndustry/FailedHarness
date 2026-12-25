import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as VoiceCalls from "./VoiceCalls.ts";

// Telnyx authenticates itself with signatures, not an environment session; VoiceCalls checks them.
export const routesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const calls = yield* VoiceCalls.VoiceCalls;
    const webhook = HttpRouter.add(
      "POST",
      VoiceCalls.VOICE_CALL_WEBHOOK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
        const status = yield* calls.webhook({ body, headers: request.headers });
        return HttpServerResponse.empty({ status });
      }),
    );
    const media = HttpRouter.add(
      "GET",
      VoiceCalls.VOICE_CALL_MEDIA_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://localhost");
        const token = yield* calls.acceptMedia({
          token: url.searchParams.get("call") ?? undefined,
          headers: request.headers,
        });
        // A 4xx stops Telnyx reconnecting to a call that is over or was never this server's.
        if (token === null) return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* calls.runMedia(token, socket).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
    return Layer.mergeAll(webhook, media);
  }),
);
