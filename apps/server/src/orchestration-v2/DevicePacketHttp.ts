import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  DEVICE_PACKET_PATH,
  DevicePacketReply,
  DevicePacketRequest,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import {
  DEVICE_PACKET_MAX_BYTES,
  DEVICE_PACKET_NONCE_BYTES,
  readDeviceRequest,
  sealDeviceReply,
} from "@t3tools/shared/devicePacket";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as SessionStore from "../auth/SessionStore.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import * as DeviceExchange from "./DeviceExchange.ts";

const decodeRequest = Schema.decodeUnknownEffect(Schema.toCodecJson(DevicePacketRequest));
const encodeReply = Schema.encodeEffect(Schema.toCodecJson(DevicePacketReply));

/**
 * The device exchange for a UDP packet a proxy passed on. The seal is the credential. Anything
 * wrong gets silence, which tells a stranger nothing and makes the device use HTTPS, where the
 * server can explain itself.
 */
export const layer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const sessions = yield* SessionStore.SessionStore;
    const random = yield* SecureRandom.SecureRandom;
    const exchange = yield* DeviceExchange.make;

    const answer = Effect.fn("DevicePacket.answer")(function* (packet: Uint8Array) {
      const sealed = readDeviceRequest(packet);
      if (sealed === null) return null;
      const access = yield* sessions.devicePacketAccess(sealed.sessionId);
      if (Option.isNone(access)) return null;
      const { key, scopes } = access.value;
      const opened = sealed.open(key);
      if (opened === null) return null;
      const request = yield* decodeRequest(opened.body);
      if (
        request.protocol !== ORCHESTRATION_PROTOCOL_VERSION_TEXT ||
        !scopes.includes(AuthOrchestrationReadScope) ||
        (request.decisions.length > 0 && !scopes.includes(AuthOrchestrationOperateScope)) ||
        (!scopes.includes(AuthProvidersManageScope) &&
          request.decisions.some(
            ({ command }) =>
              "text" in command && isProviderSignOutPrompt({ text: command.text, attachments: [] }),
          ))
      ) {
        return null;
      }
      const { results, brief } = yield* exchange(request);
      const reply = yield* encodeReply({
        results: results.map((result) =>
          result.status === "refused" && result.reason !== undefined
            ? { refused: result.reason }
            : result.status,
        ),
        ...(brief === undefined ? {} : { brief }),
      });
      const seal = (body: unknown) =>
        Effect.map(random.randomBytes(DEVICE_PACKET_NONCE_BYTES), (nonce) =>
          sealDeviceReply(key, sealed.nonce, nonce, body),
        );
      // The results matter most: they let the device forget what it sent.
      return (
        (yield* seal(reply)) ?? (yield* seal({ results: results.map(({ status }) => status) }))
      );
    });

    yield* router.add(
      "POST",
      DEVICE_PACKET_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!(Number(request.headers["content-length"]) <= DEVICE_PACKET_MAX_BYTES)) {
          return HttpServerResponse.empty({ status: 413 });
        }
        const reply = yield* answer(new Uint8Array(yield* request.arrayBuffer));
        return reply === null
          ? HttpServerResponse.empty({ status: 204 })
          : HttpServerResponse.uint8Array(reply);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("A device packet got no answer.", { cause }).pipe(
            Effect.as(HttpServerResponse.empty({ status: 204 })),
          ),
        ),
      ),
    );
  }),
);
