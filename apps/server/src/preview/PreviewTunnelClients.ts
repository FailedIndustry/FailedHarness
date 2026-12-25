// The tunnel carries raw bytes, so a request it brings to this server's own port cannot carry the
// tunnel's credential. The connection is the credential instead: this server dialled it, so it
// knows which loopback source port belongs to which authenticated session.
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export class PreviewTunnelClients extends Context.Service<
  PreviewTunnelClients,
  {
    /** Records a connection this server opened to its own port for a tunnel session. */
    readonly admit: (
      connection: NodeNet.Socket,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => void;
    /** The scopes behind a request's peer, when that peer is a connection a tunnel still holds. */
    readonly scopesOf: (peer: {
      readonly remoteAddress?: string | undefined;
      readonly remotePort?: number | undefined;
    }) => ReadonlyArray<AuthEnvironmentScope> | undefined;
  }
>()("t3/preview/PreviewTunnelClients") {}

// A dual-stack listener reports an IPv4 peer in its IPv6-mapped form.
const endpointKey = (address: string | undefined, port: number | undefined) =>
  address === undefined || port === undefined
    ? undefined
    : `${address.replace(/^::ffff:/i, "")} ${port}`;

const make = () => {
  const clients = new Map<
    string,
    { readonly connection: NodeNet.Socket; readonly scopes: ReadonlyArray<AuthEnvironmentScope> }
  >();
  return PreviewTunnelClients.of({
    admit: (connection, scopes) => {
      const key = endpointKey(connection.localAddress, connection.localPort);
      if (key === undefined) return;
      clients.set(key, { connection, scopes });
      connection.once("close", () => {
        if (clients.get(key)?.connection === connection) clients.delete(key);
      });
    },
    scopesOf: (peer) => {
      const key = endpointKey(peer.remoteAddress, peer.remotePort);
      const client = key === undefined ? undefined : clients.get(key);
      // `destroyed` turns true before the port is released, so a later owner of it never matches.
      return client && !client.connection.destroyed ? client.scopes : undefined;
    },
  });
};

export const layer = Layer.sync(PreviewTunnelClients, make);
