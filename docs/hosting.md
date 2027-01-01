# Hosting safely

`@nonchalant/host` starts out configured for a local app. It listens on
loopback only, accepts browser pages served from this machine only, and asks
for no credentials. That way a local example needs no setup, and a host
nobody has configured can't be reached from the network.

That default is a safe starting point, not a deployment policy. A host that
other machines reach should set the interface it listens on, an origin
policy, and an authorization function:

```ts nocheck
import { serve } from '@nonchalant/host'

const host = await serve(definitions, {
  port: 4321,
  host: '0.0.0.0',
  allowedOrigins: ['https://app.example'],
  authorize: async (request) => Boolean(await sessionFromRequest(request)),
})
```

`allowedOrigins` checks the WebSocket handshake's `Origin` header. Its job is
to stop a page on another site from opening a socket to a host on its
visitor's machine. Without it, the host accepts pages whose origin is a
loopback address (`localhost`, `127.x.x.x` or `[::1]`, any port) and clients
that send no `Origin` at all, and refuses every other site with a 403. A
DNS-rebinding page keeps its own hostname as its origin, so it fails the same
check even when its name resolves to `127.0.0.1`.

An array suits browser-only applications, and it rejects clients that omit
the header. A callback receives `undefined` for clients without an origin,
which lets you decide explicitly about command-line, server, or native
clients:

```ts nocheck
allowedOrigins: (origin, request) =>
  origin === 'https://app.example' ||
  (origin === undefined && isTrustedService(request))
```

An origin is not an identity, though. Origin policy stops another website from
opening a socket with a visitor's ambient credentials, and that is all it
does. `authorize` is where a real credential is checked: the session, a bearer
token, client certificate details supplied by your proxy, or whatever else you
use. It also protects `GET /schema`.

Authorizing the connection is only the first layer. `authorize` accepts or
rejects a connection, but it doesn't pass an identity on to individual
processes. The schema limits which lookup names a client can use, not which
arguments, so an authenticated client could still send arguments that name
another user's data.

`scope` closes that gap. It builds a gateway for each accepted connection, so
the server, not the client, decides which processes the session can reach:

```ts nocheck
const host = await serve(definitions, {
  port: 4321,
  allowedOrigins: ['https://app.example'],
  authorize: async (request) => Boolean(await sessionFromRequest(request)),
  scope: async (request, reg) => {
    const session = await sessionFromRequest(request)
    if (session === null) throw new Error('unauthorized') // rejects the upgrade
    return {
      lookup: (name: string) => {
        if (name !== 'cart') throw new Error(`not exposed: ${name}`)
        // the server supplies the arguments, so a client cannot name another
        // user's cart, whatever it sends
        return reg.lookup('cart', { userId: session.userId })
      },
      principal: session.userId,
    }
  },
})
```

The gateway gives you one place to enforce tenancy, quotas, and auditing. It
can count lookups, record which resources a session touched, or hand policy
decisions to a process. Nonchalant doesn't define users, roles, or tokens, so
this is where yours plug in.

Without `scope`, every accepted connection shares the host's registry, and the
exposed processes have to check tenant, record, and operation access
themselves.

## Screening messages

A process's message type is a TypeScript type, and nothing checks it at run
time. That matters because of what a crash costs on a host. A reducer that
trusts its type (`msg.text.trim()`) throws on a hostile
`{ type: 'post', text: 5 }`, and a thrown reducer is a crashed process: every
client watching it goes stale, and its state is lost.

So the host screens in two stages. It delivers only messages that are objects
with a string `type`, and the gateway's `admit` screens the rest before
delivery:

<!-- ts-prelude
import { define } from '@nonchalant/core'
import type { Cast, Proc } from '@nonchalant/core'
import { serve } from '@nonchalant/host'
import type { IncomingMessage } from 'node:http'
declare const room: Proc<{ lines: string[] }, Cast<{ type: 'post'; from: string; text: string }>, { name: string }>
const definitions = { room: define(room) }
declare function sessionFromRequest(r: IncomingMessage): Promise<{ userId: string; team: string; displayName: string } | null>
-->
```ts
import type { Json } from '@nonchalant/core'

type Wire = { type: string } & { [key: string]: Json }

// rebuilt rather than passed through, so unknown fields never reach the room
const admitPost = (msg: Wire, from: string): Json | undefined =>
  msg.type === 'post' && typeof msg['text'] === 'string'
    ? { type: 'post', from, text: msg['text'] }
    : undefined

const host = await serve(definitions, {
  scope: async (request, reg) => {
    const session = await sessionFromRequest(request)
    if (session === null) throw new Error('unauthorized')
    return {
      lookup: (name: string) => {
        if (name !== 'room') throw new Error(`not exposed: ${name}`)
        return reg.lookup('room', { name: session.team })
      },
      admit: (_name, msg) => admitPost(msg, session.displayName),
      calls: { room: [] },
      principal: session.userId,
    }
  },
})
```

`admit(name, msg, { op })` receives the schema name the ref was looked up
under, the message, and whether it came as a `'cast'` or a `'call'`. It
returns the message to deliver, a replacement for it, or `undefined` to
refuse. A refused call rejects on the client with a `WireError`, and a refused
cast is dropped. A throwing `admit` counts as a refusal.

Returning a replacement is how a server stamps facts the client must not
choose, such as the sender of a chat line. They come from the session rather
than from the message.

### Casts and calls

A client also chooses whether a message arrives as a cast or a call, and the
two aren't interchangeable. A call member sent as a cast reaches a `case` that
calls `msg.reply`, with no one to reply to. A cast member sent as a call
reaches a `case` that never replies, so the call waits for an answer that
never comes.

`calls` settles this for a name. It lists, per schema name, the message types
the process answers as calls (its `Call<…>` members, or `[]` for none). For a
listed name, the host drops a cast of a call type, and answers a call of any
other type with a `WireError` (`message refused: not a call`), all before
`admit` runs. Pinned by `wire.edges.test.ts` (`declared calls refuse …`).

A name left out of `calls` isn't screened, because nothing at run time says
which of its types are calls. It isn't left open either:

- **A call member sent as a cast is harmless.** Every cast the host delivers
  carries an inert, non-enumerable `reply`, so the body finds one that does
  nothing instead of crashing the process. Pinned by `wire.edges.test.ts`
  (`with no declaration …`). A durable process gives its casts the same on
  replay (`findings.test.ts`, "castAsCall").
- **A cast member sent as a call ends.** It is still delivered, and the cast
  still applies, but nothing answers it, so `callTimeoutMs` raises
  `call timed out` to its caller. Pinned by `wire.edges.test.ts` (`a cast
  member sent as a call to a name with no declaration …`).

Declare `calls` for every name a client may reach, and neither case comes up.
A gateway declares them as its `calls`. With no `scope`, pass them to `serve`
as its `calls` option, which applies to every connection whose gateway
declares none (`host.test.ts`: `serve's calls keeps a call member …`).
`admit`'s `op` can make the same check by hand.

## Durable call ids

A durable process records each call's answer under the `callId` the caller
supplied, so a retry with the same id receives the recorded answer (see
[Processes on the server](server.md)). Over the wire the caller is a client,
and a client can pick any id. If ids were used as sent, a client that guessed
another user's `order-7` would read that user's result.

The host prevents this at the boundary. Before delivery, a string `callId` at
the top level of a call's message is rewritten into the connection's
principal namespace: `order-7` becomes `["alice","order-7"]`. The rewritten id
is what the process sees, and what it replies under.

The principal is the gateway's `principal` when `scope` returns one.
Otherwise the host generates a random principal for each connection, so no two
connections ever share an answer record. That default is safe, but it forgets
across reconnects: a client whose call was cut off by a disconnect retries on
a new connection, under a new principal, and the durable callee does the work
again. Set `principal` to the user's stable id whenever retries must land on
the same record, which for durable calls is almost always.

## Connection limits

A host serves clients it doesn't control, so each thing a client can make it
hold (watches, processes, calls, buffered output) has a bound. The defaults
are sized so an ordinary page load and reconnect fit within them. These apply
per connection, or per client where noted:

- **`maxWatchesPerConnection`** caps the number of refs a connection may
  watch, and lookups beyond the cap return an error. The default is 1000, the
  same as the lookup burst, so a page load fits; pass `Infinity` for no cap.
  Watched entries are never evicted, so without a cap one connection could
  hold processes open at the lookup rate for as long as it stays connected.
- **`lookupRate`** caps how fast one client may look processes up. Each
  distinct lookup may spawn a process, so without a rate a client could fill
  the registry by looking up `cart` with a thousand different arguments.

  The rate is a token bucket: `max` tokens refill evenly over each `perMs`,
  and up to `burst` of them can be held at once. The default is 100 per 10
  seconds, with a burst of 1000, or of `maxWatchesPerConnection` when that is
  larger. The burst is there for page loads and reconnects: a page that looks
  up a full watch cap of refs when it opens, or looks them all up again after
  a reconnect, gets them at once, and after that the client is held to 10
  lookups a second.

  A lookup with no token left raises with `retry: true`, and the client looks
  that ref up again after a backoff (1 s doubling to 8 s, jittered;
  `connect`'s `lookupRetry` sets the base). So refs past a burst catch up,
  rather than staying stale until the next reconnect (`wire.edges.test.ts`:
  `refs a rate limit refused catch up by backoff …`). A scoped gateway that
  derives arguments from the session removes the problem for its names
  entirely.

  The bucket belongs to the client, not the connection, so reconnecting
  doesn't refill it. Otherwise one client could drain `totalLookupRate`
  (below) for everyone by reconnecting after every burst. A client is the
  `principal` its `scope` returns, or else the connection's remote address,
  and all of a client's connections (two tabs, say) draw on the one bucket.
  The host keeps these buckets in a table capped at 10 000 clients. A bucket
  leaves the table once it has refilled, which loses nothing, since a new
  bucket starts full. Behind a reverse proxy every connection shares the
  proxy's address, so there `scope` should return a principal (the user's id,
  or the forwarded client address), or the whole site shares one bucket.
- **`maxCallsPerConnection`** (default 256) caps a connection's calls that
  have been delivered and not yet answered. A call past it raises
  `call limit reached` to that client before reaching any process, so one
  client can't pile up calls behind a slow process without bound.
- **`callTimeoutMs`** (default 60 s) bounds how long a call waits for its
  answer. A call still unanswered by then raises `call timed out` with its id
  and is abandoned, which frees its slot; the process's own work goes on. A
  call that waits on a person (an approval gate) needs a longer timeout, or
  `Infinity`.
- **`messageRate`** caps a connection's casts and calls together, as a token
  bucket: 200 per second with a burst of 1000 by default. Every cast and call
  spends a token. With none left, a cast is dropped and a call raises
  `message rate exceeded`. It is per connection, so size it for the busiest
  legitimate client (a drag that casts every frame, say).
- **`maxBufferedBytes`** (default 8 MiB) bounds what the host queues for a
  client that isn't reading. Past it, the host terminates the socket rather
  than grow its memory. Nothing is lost: the client reconnects, looks its refs
  up again, and receives full snapshots.
- **`heartbeatMs`** (default 30 seconds; `0` disables) pings each socket and
  terminates it after a missed pong. That releases the watches of half-open
  connections, instead of waiting for the operating system to notice them.

A per-connection limit multiplies with the number of connections, so the host
also applies these across all of them:

- **`totalLookupRate`** is the same kind of bucket, shared by every
  connection. The default is 1000 per second with a burst of 10 000, which
  admits a reconnect storm of a few thousand clients each looking up a handful
  of refs again. Lookups past it return `host lookup rate exceeded`. It counts
  every lookup, including lookups of processes that already exist, so size it
  for your reconnect peak.
- **`maxEntries`** caps the host registry (default 10 000). Past it, the least
  recently looked-up entries that nobody is watching are disposed, and a later
  lookup spawns them afresh. Watched entries are never evicted, so live
  processes can exceed the cap by the number clients hold open; set
  `maxWatchesPerConnection` to bound that too.

  A busy entry is kept as well: one holding unanswered calls or a
  `self.busy()` hold, which a durable process takes while a message is
  unacknowledged. An entry that is asleep, or a plain process busy only with a
  cast, is not. A plain process evicted this way loses its state, so a process
  whose state must outlive eviction should be durable: the respawn resumes
  from its journal, and a sleeping one comes back when a `scheduler` wakes it
  (see [Processes on the server](server.md)). Pass `Infinity` for no cap.

`packages/host/test/host.test.ts` checks the burst default, the watch cap
default, the call cap default, the message rate, that reconnecting doesn't
refill a client's bucket, that principals sharing an address keep separate
buckets, the shared bucket across several connections, and the registry cap.
`packages/host/test/units.test.ts` checks the bucket arithmetic and the
client table on their own.

`close()` ends every session and disposes every process in the host's
registry, so no eviction timer outlives the host (`close disposes every
process the host spawned, eviction timers and all`).

## Binding

`host` is the interface the host listens on. It defaults to `'127.0.0.1'`, so
only programs on the same machine can connect, a reverse proxy there
included. Set it when something else must reach the host: `'0.0.0.0'` (every
IPv4 interface) or `'::'` (every interface, IPv4 too on most systems) inside a
container or behind a proxy on another machine, or one interface's address to
serve on that network alone.

`host.url` and `host.port` are read from the address the server actually
bound, with an IPv6 address in brackets, so `'localhost'` reports whichever of
`127.0.0.1` or `[::1]` it resolved to. A port that is already taken rejects
`serve` with `EADDRINUSE`. `host.test.ts` checks each of these (the `binding`
tests), including that the default is unreachable from the machine's network
address.

Often the socket belongs on the app's own HTTP or HTTPS server, on the same
port as its pages and API. For that, pass the server instead of a port:

<!-- ts-prelude
import { define } from '@nonchalant/core'
import type { Cast, Proc } from '@nonchalant/core'
declare const room: Proc<{ lines: string[] }, Cast<{ type: 'post'; text: string }>, { name: string }>
const definitions = { room: define(room) }
declare function hasSession(cookie: string | undefined): Promise<boolean>
-->
```ts
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { serve } from '@nonchalant/host'

const app = createServer(
  { key: readFileSync('tls/key.pem'), cert: readFileSync('tls/cert.pem') },
  (_req, res) => res.end('the app'), // attach the app's handlers before serve
)
app.listen(443, '0.0.0.0')

const host = await serve(definitions, {
  server: app,
  path: '/live',
  allowedOrigins: ['https://app.example'],
  authorize: (request) => hasSession(request.headers.cookie),
})
```

With `server`, the host stands in front of the app's `request` and `upgrade`
handlers. It answers `GET /schema` and WebSocket upgrades on `path`, and
passes every other request and upgrade through, so the app's handlers never
see the host's traffic. Its upgrades still pass the same path, origin, and
authorization checks.

The app binds the server, so `port` and `host` are refused alongside
`server`, and `serve` resolves at once, before the server need be listening;
`host.url` throws until it is. `close()` removes only what `serve` attached
and ends its sessions, leaving the app's server listening with its own
handlers. A handler the app attaches after `serve` would receive the host's
traffic as well, so attach them first. `host.test.ts` checks this (the
`sharing an app server` tests).

For an internet-facing service, a few things belong outside the host.
Terminate TLS (`wss://`) at the reverse proxy, or with an HTTPS `server` as
above. Set request and connection limits at the reverse proxy. Keep
`maxPayloadBytes` appropriate for the application; the host defaults incoming
payloads to 1 MiB and closes an oversized connection with WebSocket code 1009.
And log rejected handshakes without logging credentials.

`examples/shared-cart/server.ts` and `examples/chat/server.ts` put all of this
together: an origin policy, a token or handshake-derived identity, a scope
that supplies arguments, an `admit` that validates every message, and a
principal.

## Threat model

The host stands between untrusted clients and the processes in a registry.

A client controls whether and from where it connects, the handshake's headers
and URL, and every frame after that: lookup names and arguments, cast and
call messages, `callId`s, and how fast it reads. The host must keep other
users' processes out of its reach, keep the processes it may reach alive, and
protect its own memory and event loop.

Each layer, with its default and the test that enforces it:

| layer | default | what it stops | enforced by |
|---|---|---|---|
| `host` | `'127.0.0.1'` | Connections from any other machine. | `host.test.ts`: `listens on loopback only by default, and url names the bound address` |
| request target | must parse as a URL | A request line such as `GET http://[` crashing the host before any check runs. An upgrade is refused with 400; any other request goes to the app's handlers (404 on the host's own server). | `host.test.ts`: `a request target that is not a URL is a 400 for an upgrade …`; `units.test.ts`: `pathnameOf` |
| `allowedOrigins` | loopback pages and no-Origin clients | A page on another site (or a rebinding one) opening a socket from its visitor's browser. | `host.test.ts`: `with no allowedOrigins, accepts loopback pages and clients without an Origin, and refuses other sites`; `units.test.ts`: `loopbackOrigin` |
| `authorize` | none | Connections and `GET /schema` without a credential. A throwing `authorize` is a 500, and a client that drops mid-check can't crash the host. | `host.test.ts`: `checks browser origins and authorization before accepting a connection`, `an authorize that throws is a 500 …`, `a client that resets its socket while authorize is pending does not crash the host` |
| `scope` | every connection shares the registry | A client naming another user's process: the server chooses the arguments. | `host.test.ts`: `scope gives each connection its own lookup gateway closed over the request` |
| message check and `admit` | objects with a string `type` only; no `admit` | A malformed message crashing a process everyone watches; a client stamping facts (a sender) it must not choose. | `packages/wire/test/wire.edges.test.ts`: `a message that is not an object with a string type never reaches the process`, `admit refuses a malformed message …`, `admit can replace a message …` |
| `calls` | unchecked (casts carry an inert `reply`; `callTimeoutMs` ends an unanswered call) | A call member sent as a cast crashing a body that replies to it; a cast member sent as a call waiting for a reply that never comes. | `packages/wire/test/wire.edges.test.ts`: `declared calls refuse a call member sent as a cast …`, `admit is told whether a message came as a cast or a call` |
| `principal` | a random one per connection | One client reading, or colliding with, another's durable call answers by reusing a `callId`. | `host.test.ts`: `client callIds are namespaced per connection unless scope names a principal` |
| `lookupRate`, `totalLookupRate` | 100 per 10 s (burst 1000, or the watch cap if larger) per client; 1000 per s (burst 10 000) in all | A client, or many, filling the registry with spawns. Refusals are retryable, so refs past a burst catch up by backoff. | `host.test.ts`: `the default per-connection burst …`, `reconnecting does not refill …`, `totalLookupRate bounds …`; `wire.edges.test.ts`: `refs a rate limit refused catch up by backoff …` |
| `maxWatchesPerConnection` | 1000 | One connection pinning processes open without bound. | `host.test.ts`: `caps a connection at 1000 watched refs by default; the 1001st raises` |
| `maxCallsPerConnection` | 256 | One connection piling up unanswered calls. | `host.test.ts`: `caps a connection at 256 unanswered calls by default; the 257th raises with its id` |
| `callTimeoutMs` | 60 s | A body that never replies (a cast member sent as a call) holding its caller and a call slot. | `host.test.ts`: `callTimeoutMs raises for a call nobody answers, and frees its slot`; `wire.edges.test.ts`: `a call unanswered past callTimeout raises with its id …` |
| `messageRate` | 200 per s (burst 1000) per connection | One connection flooding a shared process with casts and calls. | `host.test.ts`: `messageRate raises for a call past a connection's burst …`; `wire.edges.test.ts`: `messageRate drops a cast and raises for a call …` |
| reply encoding | a reply that isn't JSON raises to its caller | A process replying with a BigInt or a cycle, leaving the call hanging and an unhandled rejection in the host. | `wire.edges.test.ts`: `replies that are not JSON reject that call with a raise for its id …` |
| `maxEntries` | 10 000 | Unwatched processes accumulating. | `host.test.ts`: `maxEntries evicts the least recently looked-up unwatched entry` |
| `maxPayloadBytes` | 1 MiB | One frame exhausting memory on the way in. | `host.test.ts`: `a message over maxPayloadBytes closes the connection with 1009` |
| `maxBufferedBytes` | 8 MiB | A client that stops reading growing the host's outbound queue. | `host.test.ts`: `a client that stops reading is terminated …` |
| `heartbeatMs` | 30 s | Half-open connections holding watches. | `host.test.ts`: `heartbeat leaves responsive connections alone and reclaims half-open ones` |

Some things the host deliberately leaves to other layers:

- **It doesn't cap connections or handshakes.** Each idle connection costs a
  session and a heartbeat timer. Limit connections per client address at the
  reverse proxy or load balancer.
- **It doesn't time out `authorize` or `scope`.** A socket waits for as long
  as they take, so give a session lookup its own timeout.
- **It knows no identities.** Behind a proxy, an address-keyed lookup bucket
  is shared by everyone, so return a `principal` from `scope` there.
- **Loopback is not a user boundary.** On a machine shared by several users,
  any of them can connect to a loopback host, so set `authorize` there too.
- **`GET /schema` lists the definition names** to anyone who passes
  `authorize`. With no `authorize`, that is anyone who can connect.

By deployment shape:

- **A local app** (a dev server, a desktop app's backend). The defaults are
  the policy: loopback only, loopback pages only. Set `authorize` if the
  machine has other users or the processes hold anything private.
- **Behind a reverse proxy.** On the same machine, keep the loopback default
  so only the proxy can connect. In a container or on another machine, set
  `host: '0.0.0.0'` and keep the port off the public network. Set
  `allowedOrigins` to the site's real origins (the proxy passes `Origin`
  through), `authorize`, and a `scope` that returns a `principal`, since every
  connection arrives from the proxy's address. TLS and connection limits live
  at the proxy.
- **Internet-facing, no proxy.** Set `host`, `allowedOrigins`, `authorize`,
  and `scope` with `principal`, `admit`, and `calls`, as
  `examples/shared-cart/server.ts` does. Terminate TLS with an HTTPS `server`,
  and bound connection counts in the operating system or a firewall, since the
  host doesn't.

Leaks under sustained load are measured by `bench/soak.ts`, which runs the
chat and shared-cart hosts under synthetic client churn and samples the heap:

```sh
node --experimental-strip-types --no-warnings --expose-gc --conditions=source bench/soak.ts --duration 24h
```
