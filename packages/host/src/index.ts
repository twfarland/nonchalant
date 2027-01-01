// The Node host serves a registry over WebSockets. Each connection gets its
// own expose() session — over the shared registry, or over the Exposable the
// `scope` option builds for that connection — and is torn down on disconnect.
// Watches release, then registry reference counts and eviction timers reclaim
// idle processes.
//
// GET /schema serves the name whitelist ({ protocol: 3, names }) — the typed
// contract itself lives in the shared TypeScript schema module; the registry
// rejects lookups outside it either way.
//
// Every connection is a principal: the one its scope names, or else one of its
// own. Client-chosen callIds are namespaced by it (see Exposable.principal).
// Lookup buckets are per client, not per connection (rate.ts).
//
// The host listens on a server of its own, or shares the app's (`server`):
// then it takes GET /schema and upgrades on its path, and hands every other
// request and upgrade to the app's handlers.

import { createServer, type IncomingMessage, type RequestListener } from 'node:http'
import type { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { registry, type Definition } from '@nonchalant/core'
import type { Exposable } from '@nonchalant/wire'
import { notFound, pathnameOf, rejectUpgrade, schemaRoute, screenUpgrade, wsUrl } from './http.ts'
import { resolveBind, resolveLimits } from './options.ts'
import { bucket, clientKey, keyedBuckets } from './rate.ts'
import { openSession, sessionGate } from './session.ts'
import type { HostHandle, ServeOpts } from './types.ts'

export type { HostHandle, OriginPolicy, RateLimit, ServeOpts } from './types.ts'

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void

/**
 * Replace the server's `event` listeners with `route`, which hands what it does
 * not take to those listeners (or to `none` when there were none). Every
 * listener receives every event, so taking a request away from the app's
 * handlers means standing in front of them. Returns the undo, which puts them
 * back ahead of any added since.
 */
function claim<A extends unknown[]>(
  server: EventEmitter,
  event: 'request' | 'upgrade',
  none: (...args: A) => void,
  route: (otherwise: (...args: A) => void) => (...args: A) => void,
): () => void {
  const previous = server.listeners(event) as ((...args: A) => void)[]
  const own = route(previous.length === 0 ? none : (...args) => {
    for (const listener of previous) listener.apply(server, args)
  })
  for (const listener of previous) server.off(event, listener)
  server.on(event, own)
  return () => {
    server.off(event, own)
    for (const listener of [...previous].reverse()) server.prependListener(event, listener)
  }
}

/** Start hosting `defs` over WebSockets. Resolves once listening; at once when sharing the app's `server`. */
export async function serve<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }>(
  defs: S,
  opts?: ServeOpts<S>,
): Promise<HostHandle<S>> {
  const limits = resolveLimits(opts)
  const bind = resolveBind(opts)
  const reg = registry(defs, { maxEntries: limits.maxEntries })
  const takeClient = keyedBuckets(limits.lookupRate)
  const takeTotal = bucket(limits.totalRate)
  const path = opts?.path ?? '/'
  const authorize = async (request: IncomingMessage): Promise<boolean> =>
    opts?.authorize === undefined || await opts.authorize(request)
  // resolved during the upgrade (before any frame can arrive) so an async
  // scope factory can never lose a client's first lookup
  const scopes = new WeakMap<IncomingMessage, Exposable>()

  const names = Object.keys(defs)
  const server = bind.kind === 'shared' ? bind.server : createServer()
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts?.maxPayloadBytes ?? 1 << 20 })

  const upgrade = (otherwise: UpgradeListener): UpgradeListener => (request, socket, head) => {
    const pathname = pathnameOf(request)
    if (pathname === null) {
      // a throw here would be uncaught in the server's listener, before any authorization
      rejectUpgrade(socket, 400)
      return
    }
    if (pathname !== path) {
      otherwise(request, socket, head)
      return
    }
    // node detaches its own error listener from an upgrading socket, so a
    // client resetting while authorize or scope runs would otherwise crash the host
    const onError = (): void => {
      socket.destroy()
    }
    socket.on('error', onError)
    void (async () => {
      const refused = await screenUpgrade(request, path, opts?.allowedOrigins, authorize)
      if (refused !== undefined) {
        rejectUpgrade(socket, refused)
        return
      }
      if (opts?.scope !== undefined) scopes.set(request, await opts.scope(request, reg))
      socket.off('error', onError)
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
    })().catch(() => rejectUpgrade(socket, 500))
  }
  const releaseRequests = claim<Parameters<RequestListener>>(server, 'request', notFound, (otherwise) =>
    schemaRoute(names, authorize, otherwise))
  const releaseUpgrades = claim<Parameters<UpgradeListener>>(server, 'upgrade', (_request, socket) =>
    rejectUpgrade(socket, 404), upgrade)

  const sessions = new Set<() => void>()
  wss.on('connection', (ws, request) => {
    const gate: Exposable = scopes.get(request) ?? reg
    const key = clientKey(gate.principal, request.socket.remoteAddress)
    const takeOwn = key === undefined ? bucket(limits.lookupRate) : () => takeClient(key, Date.now())
    const session = sessionGate(gate, takeOwn, takeTotal, opts?.calls as Exposable['calls'])
    openSession(ws, session, limits, sessions)
  })

  if (bind.kind === 'own') {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(bind.port, bind.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
  }

  // a shared server may be bound after serve resolves, so the address is read when asked
  const address = (): AddressInfo => {
    const bound = server.address()
    if (bound === null || typeof bound === 'string')
      throw new Error('nonchalant/host: the server is not listening on a TCP port')
    return bound
  }

  return {
    registry: reg,
    get port() {
      return address().port
    },
    get url() {
      return wsUrl(address(), path)
    },
    sessions: () => sessions.size,
    close: () =>
      new Promise<void>((resolve) => {
        releaseUpgrades()
        releaseRequests()
        for (const cleanup of [...sessions]) cleanup()
        for (const client of wss.clients) client.terminate()
        // the registry is serve's own: left alive, its processes and their
        // eviction timers would outlive the host and hold the event loop open
        const evictAll = reg.evict as unknown as (name: string) => void
        for (const name of names) evictAll(name)
        wss.close(() => {
          if (bind.kind === 'shared') resolve()
          else server.close(() => resolve())
        })
      }),
  }
}
