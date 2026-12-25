// A person's view of a harness session: its stream server listens only on a Unix socket in
// T3 Code's own folder, and this serves its page and its websocket same-origin, so the stream
// works wherever T3 Code itself is reachable.
// oxlint-disable effecttsgo/node-builtin-import -- the upstream is a Unix socket, which only Node's own clients reach.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { withHarnessStreamKeys } from "@t3tools/shared/harnessStreamKeys";

import { requestUrl } from "../requestUrl.ts";
import * as HarnessService from "./HarnessService.ts";

// T3 Code's own credentials stay here, and the stream server is told it is asked as itself.
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "origin",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "referer",
  "x-forwarded-proto",
  "x-forwarded-for",
  "x-forwarded-host",
  // Compressing video frames a second time costs a core and adds delay.
  "sec-websocket-extensions",
]);

const HOP_REQUEST_HEADERS = new Set([
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
]);

// Upstream cookies would land on T3 Code's origin; frame rules would stop the app from
// embedding the page.
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "set-cookie",
  "clear-site-data",
  "www-authenticate",
  "x-frame-options",
]);

/** `/api/harness/stream/<session>/<viewer token>/<rest>`, split; null when it is not that shape. */
export const parseStreamPath = (pathname: string) => {
  const prefix = `${HarnessService.HARNESS_STREAM_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const [sessionId, token, ...rest] = pathname.slice(prefix.length).split("/");
  if (!sessionId || !token) return null;
  return { sessionId, token, rest: rest.length === 0 ? null : rest.join("/") };
};

/**
 * The headers the stream server gets. It accepts a websocket only from an Origin matching the
 * Host it was sent to, so both name it, whatever the browser's were.
 */
export const upstreamHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
  upgrade: boolean,
) => {
  const forwarded: Record<string, string> = { host: "localhost" };
  // A request without an Origin keeps none, as the browser sent it.
  if (headers.origin !== undefined) forwarded.origin = "http://localhost";
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue;
    if (!upgrade && HOP_REQUEST_HEADERS.has(name)) continue;
    forwarded[name] = value;
  }
  return forwarded;
};

/**
 * The browser's websocket and the stream server's, joined byte for byte: nothing here reads a
 * frame, so the video costs this server a copy and no more.
 */
const tunnelWebSocket = Effect.fn("HarnessStreamProxy.tunnelWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamPath: string,
  target: HarnessService.HarnessStreamTarget,
) {
  const client = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const head = [
    `GET ${upstreamPath} HTTP/1.1`,
    ...Object.entries(upstreamHeaders(request.headers, true)).map(
      ([name, value]) => `${name}: ${value}`,
    ),
  ];
  yield* Effect.callback<void>((resume) => {
    const upstream = NodeNet.connect(target.socketPath);
    const close = () => {
      upstream.destroy();
      client.destroy();
      resume(Effect.void);
    };
    upstream.once("connect", () => {
      upstream.write(`${head.join("\r\n")}\r\n\r\n`);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [upstream, client]) socket.once("error", close).once("close", close);
    return Effect.sync(close);
  }).pipe(Effect.raceFirst(target.revoked), target.watching);
  // The socket is gone, so the server writes nothing for this.
  return HttpServerResponse.empty();
});

const readText = (message: NodeHttp.IncomingMessage) =>
  Effect.callback<string | null>((resume) => {
    const chunks: Array<Buffer> = [];
    message.on("data", (chunk: Buffer) => chunks.push(chunk));
    message.once("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
    message.once("error", () => resume(Effect.succeed(null)));
    return Effect.sync(() => message.destroy());
  });

const proxyHttp = Effect.fn("HarnessStreamProxy.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamPath: string,
  target: HarnessService.HarnessStreamTarget,
) {
  // The stream page only fetches its own files; everything else goes over the websocket.
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const response = yield* Effect.callback<NodeHttp.IncomingMessage | null>((resume) => {
    const upstream = NodeHttp.request(
      {
        socketPath: target.socketPath,
        path: upstreamPath,
        method: request.method,
        headers: upstreamHeaders(request.headers, false),
      },
      (answer) => resume(Effect.succeed(answer)),
    );
    upstream.once("error", () => resume(Effect.succeed(null)));
    upstream.end();
    return Effect.sync(() => upstream.destroy());
  });
  if (response === null) {
    return HttpServerResponse.text("The session's stream is not answering", { status: 502 });
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (DROPPED_RESPONSE_HEADERS.has(name) || value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  headers["cache-control"] = "no-store, no-transform";
  // The page's URL holds the viewer token; no request from it may carry that elsewhere.
  headers["referrer-policy"] = "no-referrer";
  const status = response.statusCode ?? 502;
  // The page is the one file changed on its way through: it gets the script that keeps T3 Code's
  // shortcuts from the game.
  if (request.method === "GET" && /^text\/html\b/i.test(headers["content-type"] ?? "")) {
    const page = yield* readText(response);
    if (page === null) {
      return HttpServerResponse.text("The session's stream is not answering", { status: 502 });
    }
    return HttpServerResponse.text(withHarnessStreamKeys(page), {
      status,
      headers,
      contentType: headers["content-type"],
    });
  }
  return HttpServerResponse.stream(
    NodeStream.fromReadable<Uint8Array>({ evaluate: () => response }).pipe(
      Stream.interruptWhen(target.revoked),
    ),
    {
      status,
      headers,
      ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
    },
  );
});

const handler = Effect.fn("HarnessStreamProxy.handle")(function* (
  harness: HarnessService.HarnessService["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const parsed = parseStreamPath(url.value.pathname);
  if (parsed === null) return HttpServerResponse.text("Not Found", { status: 404 });
  // The viewer token is the credential: only a client session allowed to operate this
  // environment is given one, and it ends with that session or the harness session.
  const target = yield* harness.streamTarget(parsed.sessionId, parsed.token);
  if (Option.isNone(target)) return HttpServerResponse.text("Not Found", { status: 404 });
  // The page resolves its assets and its websocket against its own folder.
  if (parsed.rest === null) {
    return HttpServerResponse.redirect(`${url.value.pathname}/${url.value.search}`, {
      status: 302,
      headers: { "referrer-policy": "no-referrer", "cache-control": "no-store" },
    });
  }
  const upstreamPath = `${target.value.basePath}${parsed.rest}${url.value.search}`;
  if (request.headers.upgrade?.toLowerCase() === "websocket") {
    return yield* tunnelWebSocket(request, upstreamPath, target.value);
  }
  return yield* proxyHttp(request, upstreamPath, target.value);
});

// The service is the one the routes are given, not looked up per request.
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const harness = yield* HarnessService.HarnessService;
    return HttpRouter.add("*", `${HarnessService.HARNESS_STREAM_ROUTE_PREFIX}/*`, handler(harness));
  }),
);
