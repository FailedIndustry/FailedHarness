import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

// React Native takes the headers in an argument of its own, which the DOM types do not have.
const ReactNativeWebSocket = globalThis.WebSocket as unknown as new (
  url: string,
  protocols: string | Array<string> | undefined,
  options: { readonly headers: Readonly<Record<string, string>> | undefined },
) => globalThis.WebSocket;

export const layer = Layer.succeed(Socket.WebSocketConstructor, (url, options) =>
  typeof options === "object" && !Array.isArray(options)
    ? new ReactNativeWebSocket(url, options.protocols, { headers: options.headers })
    : new globalThis.WebSocket(url, options),
);
