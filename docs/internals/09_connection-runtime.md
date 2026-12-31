# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that resets only after a connection stays up;
  offline and auth failures wait for an explicit wakeup.
- Foregrounding, network changes, explicit retries, and offline reports probe the established
  session rather than blindly reconnecting (OS offline reports are often wrong, especially for
  loopback). Only a failed probe replaces the socket.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts. Cloud-account changes apply
  only to relay registrations and must never discard directly paired environments.

## HTTP authorization vs. socket lifetime

RPC sockets authenticate at upgrade, while HTTP requests pull current credentials from the
[authorization service](../../packages/client-runtime/src/authorization/service.ts). Never tear down
a healthy socket because an HTTP refresh failed—renewal failure belongs to the HTTP operation. Live
sockets whose access token nears expiry renew in place on the same session so open conversations are
not interrupted. Session listings retain unrevoked connected sessions after credential expiry so
active connections stay manageable without extending the credential's lifetime.

## Transport health and data freshness are separate

- An open socket does not mean the environment is usable. The RPC session waits for initial server
  configuration, and shell and thread subscriptions maintain their own sync state. Never label a
  failed subscription "reconnecting" when the transport is healthy.
- Cached projections stay readable offline, but must never imply a live connection or overwrite
  newer live data on reconnect.
- **Shell snapshots are intentionally partial.** Servers omit idle subagent children and older
  settled threads on demand; left-out rows load via thread-family, shelf, and search queries. A
  missing shell row therefore never proves a thread is deleted—code that deletes data or worktrees
  on absence must verify with the family or server first.

## Slow links spend packets, not bytes

A small message costs its packet, not its contents, so sending fewer packets matters more than
shorter ones. That holds only while compression can still see the previous copy: its window is
32 KB, and a longer text sent again costs all of it again. Do not assume compression: T3 Connect
sockets negotiate it, but temporary Cloudflare tunnels were seen dropping the offer, and then every
repeated byte is paid for. The `compressed` field of the
[connection log](../operations/04_observability.md) says what a real client got.
`vp run report:link` counts packets and bytes; see
[performance checks](16_performance-regressions.md#link-metrics).

- **The link is judged from work already on it.** Each end times the acknowledgements and answers
  it gets anyway and calls the link constrained from a 250 ms round trip. Nothing probes bandwidth,
  asks the user, or reads the OS network type, which says nothing about the path to the environment.
- **The server decides what to send as late as it can.** On a constrained link
  [`ClientLink`](../../apps/server/src/clientLink.ts) holds thread updates until the client has
  acknowledged the previous ones, and sidebar updates until something else leaves. Their sources
  keep merging while they wait, so a slow client gets fewer, newer updates instead of a queue of old
  ones. Buffering after that point would defeat it: put a new live stream's merge before the wait.
  Waiting one more round trip between sends was measured and only made clients staler.
- **Messages written together share a frame**, in both directions. Each end already decodes a JSON
  array of messages, so this needs no negotiation with older peers.
- **Traffic proves the link is alive.** Both ends ping only a silent socket. A constrained client
  with no request waiting pings later still, so an idle dead link can take 40 s to notice there.
- **Work nobody asked for stays off a constrained link.** Gate a new hover prefetch or periodic
  report with [`isEnvironmentLinkConstrained`](../../packages/client-runtime/src/environmentLink.ts).
- **A growing text is sent as what it gained.** Events keep carrying whole texts everywhere else.
  The server shortens them after coalescing, against what that subscription last delivered, and the
  RPC session restores them before anything reads the event or advances a cursor. A message and its
  timeline item share one base, because coalescing can deliver either of them first.
- **The mobile app asks for a [compact format](../../packages/shared/src/compactWire.ts).** Real
  threads send mostly ids and unchanged fields, not text. Both ends remember recent strings, layouts
  and records, so a message carries references and changed fields. It is schema-agnostic: contracts
  change as before, and only a change to the format itself needs a new `COMPACT_WIRE_VERSION`.
  Encode at the socket and nowhere earlier. The RPC server can serialize a message, hold it back and
  send a later one first, and a format with memory breaks when that happens. Clients still send JSON,
  and an old server simply answers in JSON.
- **On a constrained link the mobile app gets long tool inputs and reasoning as previews**, marked
  `detailOmitted`, and loads the rest when a row is opened or copied. Code that needs the whole
  input must fetch the item, not read the projection.
- **A reconnect names the config sections it holds** and receives only those that changed. The RPC
  session puts the snapshot back together, so nothing above it sees a partial config.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
- **On a phone, a decision is stored before it is sent.** Approvals, answers and Stop go to
  [the decision outbox](../../packages/client-runtime/src/state/decisionOutbox.ts), which can resend
  blindly: the server applies a command id once, refuses answers to closed requests, and drops a
  Stop meant for an earlier run. Stop must therefore name the run the user saw. Web keeps failing at
  once, because its user is still there to retry.
- **The device exchange is one HTTP request, not a socket.** Opening a socket costs about 25 KB, so
  decisions go up, and a brief of what needs the user comes back, over `/api/device/exchange`. The
  brief describes the current state within one packet, so its cost does not grow with what was
  missed. A choice may only appear in it together with the full text it answers.
- **Where a gateway relays UDP, the exchange is one sealed packet each way.** Over HTTPS about 32
  packets cross for a decision that fits in one: they open the connection, check the address, fetch a
  ticket and close. A [key both ends share](../../packages/shared/src/devicePacket.ts) makes all of
  that derivable. Only the server can seal the answer, so it also proves the address; the command id
  makes a resend safe, so nothing else acknowledges; a wrong packet gets silence, and HTTPS says why.
  The server derives the key from the session id and stores nothing. It checks the session for every
  packet, so revoking the session is what revokes the key. The nonce carries the send time, and an
  old packet gets silence: a command id stops a second delivery, not a first one that someone held
  back until its owner gave up. The gateway reads the HTTPS it forwards, so the server
  [seals the key](../../packages/shared/src/devicePacketPass.ts) to one the phone names in its signed
  DPoP proof. A bearer session therefore gets none, and neither does a browser, because a script in
  the page could keep the key after the page is gone. The cost is no forward secrecy: a
  recording can be opened by whoever later steals the phone's key or the server's secret. Keep the
  format to one request and one answer. Anything that needs a second packet belongs on the socket.
- **The operating system runs the app's code to send; it is not handed a prepared request.** DPoP
  proofs expire within minutes, so a request signed for a later background upload would be refused.
  A launch made for background work holds the sockets until the app is shown or a queued message
  needs one.
