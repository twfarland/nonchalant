import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { Definition, RegistryHandle } from '@nonchalant/core'
import type { Exposable } from '@nonchalant/wire'

export interface ServeOpts<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }> {
  /** TCP port; 0 (default) picks an ephemeral one. Not with `server`. */
  port?: number
  /**
   * Interface to listen on. Default '127.0.0.1', so only this machine can
   * connect; a deployment sets '0.0.0.0' or '::' (or one interface's address)
   * explicitly. Not with `server`.
   */
  host?: string
  /**
   * The app's own HTTP or HTTPS server to share instead of listening on one of
   * the host's own. serve attaches its WebSocket upgrade (on `path` only) and
   * GET /schema to it; every other request and upgrade stays with the app's
   * handlers. The app binds and closes the server itself, so `port` and
   * `host` are refused alongside it, and close() releases only what serve
   * attached. Attach the app's request and upgrade handlers first: one
   * added after serve also receives GET /schema and the host's upgrades.
   */
  server?: HttpServer | HttpsServer
  /** WebSocket path. Default '/'. */
  path?: string
  /** Largest accepted client message in bytes; oversize closes the connection (ws code 1009). Default 1 MiB. */
  maxPayloadBytes?: number
  /**
   * Browser origins allowed to open a WebSocket. An array rejects clients with
   * no Origin header. Default: loopback origins (http(s)://localhost,
   * 127.x.x.x, [::1], any port) and clients that send no Origin, so a page on
   * another site cannot reach a host on this machine through its visitor's
   * browser. A deployment lists its real origins.
   */
  allowedOrigins?: readonly string[] | OriginPolicy
  /** Authenticate the schema request and WebSocket upgrade. Omit only for trusted/local use. */
  authorize?: (request: IncomingMessage) => boolean | Promise<boolean>
  /**
   * Build the Exposable this connection's lookups go through. Runs once per
   * accepted connection, after `authorize`, before any message is served —
   * closing over the request is how a session scopes, quotas, or audits
   * lookups without the host knowing what a session is. Throwing rejects the
   * upgrade (500). Default: every connection shares the registry unscoped.
   */
  scope?: (request: IncomingMessage, reg: RegistryHandle<S>) => Exposable | Promise<Exposable>
  /**
   * The message types that are calls, per schema name (`[]` for none): a cast
   * of a listed type is dropped and a call of any other type raises, so a
   * client cannot hand a body a call member with no one to reply to. Applies
   * to every connection whose gateway declares no `calls` of its own. A name
   * left out is unchecked — nothing at run time says which types are calls.
   */
  calls?: { readonly [K in keyof S]?: readonly string[] }
  /**
   * Cap on concurrently watched refs per connection; a lookup past it raises
   * to that client. Watched entries are never evicted, so this is what bounds
   * the memory one connection can hold. Default 1000; `Infinity` for no cap.
   */
  maxWatchesPerConnection?: number
  /**
   * Token bucket for one client's lookups: `max` per `perMs`, up to `burst`
   * (default `max`) at once. A client is the principal its `scope` names, or
   * else its remote address, and its bucket outlives any one connection, so
   * reconnecting does not refill it. A lookup with no token left raises to
   * that client with `retry: true`, and the reference client looks it up
   * again after a backoff. Default 100 per 10 s with a burst of 1000 or
   * `maxWatchesPerConnection`, whichever is larger, so a full watch cap (a
   * page load, or a reconnect's re-lookups) fits one burst.
   */
  lookupRate?: RateLimit
  /**
   * The same bucket shared by every connection, so many connections cannot
   * multiply the spawn rate. A lookup past it raises `host lookup rate
   * exceeded`. Default 1000 per second with a burst of 10 000.
   */
  totalLookupRate?: RateLimit
  /**
   * Most registry entries kept; past it the least recently looked-up
   * unwatched entries are disposed (watched ones never are). Default 10 000;
   * `Infinity` for no cap.
   */
  maxEntries?: number
  /**
   * Cap on one connection's calls delivered and not yet answered; a call past
   * it raises `call limit reached` with its id before reaching any process.
   * Bounds what one client can pile up behind a slow (or never-answering)
   * call. Default 256; `Infinity` for no cap.
   */
  maxCallsPerConnection?: number
  /**
   * Token bucket for one connection's casts and calls together. With no
   * token left a cast is dropped and a call raises `message rate exceeded`
   * with its id, so one client cannot flood a process other clients share.
   * Default 200 per second with a burst of 1000.
   */
  messageRate?: RateLimit
  /**
   * How long (ms) a call may wait for its answer; past it the call raises
   * `call timed out` with its id and is abandoned, freeing its slot under
   * `maxCallsPerConnection`. The process's own work goes on. Bounds a body
   * that never replies, such as a cast member sent as a call to a name with
   * no `calls` declared. Default 60 s; `Infinity` for a call that waits on a
   * person.
   */
  callTimeoutMs?: number
  /**
   * Ping each socket at this interval (ms) and terminate it after a missed
   * pong, so half-open connections release their watches. Default 30 s; 0 disables.
   */
  heartbeatMs?: number
  /**
   * Outbound bytes a socket may have queued before the host terminates it. A
   * client that stops reading would otherwise grow the host's memory without
   * bound; terminating is safe because reconnect is a re-lookup and a full
   * snapshot. Default 8 MiB.
   */
  maxBufferedBytes?: number
}

/** `max` tokens refill evenly over each `perMs`, up to `burst` (default `max`) held at once. */
export interface RateLimit {
  max: number
  perMs: number
  burst?: number
}

export type OriginPolicy = (
  origin: string | undefined,
  request: IncomingMessage,
) => boolean | Promise<boolean>

export interface HostHandle<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }> {
  /** Host-side access to the same processes clients see. */
  registry: RegistryHandle<S>
  /** The bound TCP port, read from the server's address. */
  readonly port: number
  /** ws://address:port/path for the bound address (IPv6 in brackets). */
  readonly url: string
  /** Live session (connection) count. */
  sessions(): number
  /** End every session and release what serve made or attached; a shared `server` keeps listening. */
  close(): Promise<void>
}
