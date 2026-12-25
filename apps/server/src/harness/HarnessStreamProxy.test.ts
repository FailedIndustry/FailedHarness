// oxlint-disable effecttsgo/node-builtin-import -- the stand-in stream server listens on a real Unix socket.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import { HARNESS_STREAM_COMMAND } from "@t3tools/shared/harnessStreamKeys";

import * as HarnessService from "./HarnessService.ts";
import * as HarnessStreamProxy from "./HarnessStreamProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const SESSION = "11111111-2222-3333-4444-555555555555";
const TOKEN = "a".repeat(64);

/** A stream server that listens only on a Unix socket, as a session's does. */
const fixture = async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stream-"));
  const socketPath = NodePath.join(folder, "stream.sock");
  const requests: Array<{ url: string; headers: NodeHttp.IncomingHttpHeaders }> = [];
  const upstream = NodeHttp.createServer((request, response) => {
    requests.push({ url: request.url ?? "", headers: request.headers });
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "selkies=1",
      "x-frame-options": "DENY",
    });
    response.end(
      request.url?.endsWith("/page")
        ? "<!doctype html><html><head><title>Selkies</title></head><body></body></html>"
        : "<html>selkies</html>",
    );
  });
  await new Promise<void>((resolve) => upstream.listen(socketPath, resolve));
  const { handler, dispose } = HttpRouter.toWebHandler(
    HarnessStreamProxy.routeLayer.pipe(
      Layer.provideMerge(
        Layer.mock(HarnessService.HarnessService)({
          streamTarget: (sessionId, token) =>
            Effect.succeed(
              sessionId === SESSION && token === TOKEN
                ? Option.some({
                    socketPath,
                    basePath: `/api/harness/stream/${SESSION}/`,
                    revoked: Effect.never,
                    watching: (connection) => connection,
                  })
                : Option.none(),
            ),
        }),
      ),
    ),
    { disableLogger: true },
  );
  disposers.push(async () => {
    await dispose();
    await new Promise((resolve) => upstream.close(resolve));
    NodeFS.rmSync(folder, { recursive: true, force: true });
  });
  return { handler, requests, stopUpstream: () => new Promise((done) => upstream.close(done)) };
};

describe("harness stream proxy", () => {
  it("serves the session's stream page from its Unix socket, as the stream server itself and without T3 Code's credentials", async () => {
    const { handler, requests } = await fixture();
    const response = await handler(
      new Request(`http://t3.test/api/harness/stream/${SESSION}/${TOKEN}/assets/app.js?x=1`, {
        headers: {
          cookie: "t3_session=secret",
          authorization: "Bearer t3-token",
          origin: "http://t3.test",
          "accept-language": "en",
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<html>selkies</html>");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`/api/harness/stream/${SESSION}/assets/app.js?x=1`);
    expect(requests[0]!.headers.cookie).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBeUndefined();
    expect(requests[0]!.headers["accept-language"]).toBe("en");
    expect(requests[0]!.headers.host).toBe("localhost");
    expect(requests[0]!.headers.origin).toBe("http://localhost");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("puts the shortcut script first in the stream page's head, ahead of the page's own scripts", async () => {
    const { handler } = await fixture();
    const response = await handler(
      new Request(`http://t3.test/api/harness/stream/${SESSION}/${TOKEN}/page`),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const page = await response.text();
    expect(page.startsWith("<!doctype html><html><head><script>")).toBe(true);
    expect(page).toContain(HARNESS_STREAM_COMMAND);
    expect(page.endsWith("</script><title>Selkies</title></head><body></body></html>")).toBe(true);
  });

  it("answers an unknown session or viewer token with 404 and contacts nothing", async () => {
    const { handler, requests } = await fixture();
    for (const path of [
      `/api/harness/stream/${SESSION}/${"b".repeat(64)}/`,
      `/api/harness/stream/other/${TOKEN}/`,
      `/api/harness/stream/${SESSION}/`,
    ]) {
      const response = await handler(new Request(`http://t3.test${path}`));
      expect(response.status).toBe(404);
    }
    expect(requests).toEqual([]);
  });

  it("sends the page's own folder to its trailing slash, so its relative URLs resolve", async () => {
    const { handler, requests } = await fixture();
    const response = await handler(
      new Request(`http://t3.test/api/harness/stream/${SESSION}/${TOKEN}`),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/api/harness/stream/${SESSION}/${TOKEN}/`);
    expect(requests).toEqual([]);
  });

  it("says the stream is not answering when its server is gone, and refuses writes", async () => {
    const { handler, stopUpstream } = await fixture();
    const url = `http://t3.test/api/harness/stream/${SESSION}/${TOKEN}/`;
    expect((await handler(new Request(url, { method: "POST", body: "x" }))).status).toBe(405);
    await stopUpstream();
    expect((await handler(new Request(url))).status).toBe(502);
  });

  it("hands a websocket upgrade on with its own handshake, the stream server's Host and Origin, and no compression", () => {
    expect(
      HarnessStreamProxy.upstreamHeaders(
        {
          host: "t3.test",
          origin: "https://t3.test",
          cookie: "t3_session=secret",
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          "sec-websocket-extensions": "permessage-deflate",
        },
        true,
      ),
    ).toEqual({
      host: "localhost",
      origin: "http://localhost",
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    });
    // An ordinary request keeps none of the handshake, and no Origin it did not send.
    expect(
      HarnessStreamProxy.upstreamHeaders({ host: "t3.test", connection: "keep-alive" }, false),
    ).toEqual({ host: "localhost" });
  });

  it("splits a stream path into session, token and the rest", () => {
    expect(HarnessStreamProxy.parseStreamPath(`/api/harness/stream/s/t/a/b`)).toEqual({
      sessionId: "s",
      token: "t",
      rest: "a/b",
    });
    expect(HarnessStreamProxy.parseStreamPath(`/api/harness/stream/s/t/`)).toEqual({
      sessionId: "s",
      token: "t",
      rest: "",
    });
    expect(HarnessStreamProxy.parseStreamPath(`/api/harness/stream/s`)).toBeNull();
    expect(HarnessStreamProxy.parseStreamPath(`/api/other/s/t/`)).toBeNull();
  });
});
