# Phone gateway: one packet per decision

A phone without a connection can deliver an approval, an answer, Stop or a short message in one UDP
packet and get its result in another. That needs a gateway: a machine with a public address whose
web proxy forwards to a T3 server. Android builds from this repository use it; everything else keeps
using HTTPS. [Why it works this way](../internals/09_connection-runtime.md#slow-links-spend-packets-not-bytes).

On the gateway:

1. Stop the web proxy from using UDP on the HTTPS port. In Caddy's global options:

   ```caddyfile
   servers {
     protocols h1 h2
   }
   ```

2. Make the proxy announce the relay. The server hands out packet keys only where it sees this:

   ```caddyfile
   reverse_proxy 127.0.0.1:3774 {
     header_up x-t3-device-packets 1
   }
   ```

3. Allow UDP on the HTTPS port in the firewall.
4. Install [`device-packet-relay.py`](../../scripts/gateway/device-packet-relay.py) in
   `/usr/local/bin` and [its service](../../scripts/gateway/device-packet-relay.service) in
   `/etc/systemd/system`, then `systemctl enable --now device-packet-relay`.

A phone learns its key the next time it connects through the gateway. The port must be the one in the
phone's saved address, because the phone derives the packet's destination from that. The server
ignores packets whose time is more than five minutes off, so a phone with a wrong clock always waits
15 seconds and then uses HTTPS.

To turn it off, remove the header and stop the service. Phones that already have a key try packets for
15 seconds before each HTTPS request, until they are paired again.
