// One accepted WebSocket = one expose() session: the socket as a transport
// with backpressure, the lookup path through the per-client and host-wide
// buckets, and the heartbeat that reclaims half-open connections.

import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { expose, retryable, type Exposable, type Transport } from '@nonchalant/wire'
import type { RateLimit } from './types.ts'

export const wsTransport = (ws: WebSocket, maxBuffered: number): Transport => ({
  send: (data) => {
    if (ws.readyState !== ws.OPEN) return
    if (ws.bufferedAmount > maxBuffered) ws.terminate() // fires 'close', which runs cleanup
    else ws.send(data)
  },
  subscribe: (handlers) => {
    const onMessage = (data: unknown): void => handlers.message(String(data))
    const onClose = (): void => handlers.close?.()
    ws.on('message', onMessage)
    ws.on('close', onClose)
    queueMicrotask(() => handlers.open?.())
    return () => {
      ws.off('message', onMessage)
      ws.off('close', onClose)
    }
  },
})

/** Ping every `ms`; a socket that missed the last pong is terminated. Returns the stopper. */
export const heartbeat = (ws: WebSocket, ms: number): (() => void) => {
  let alive = true
  ws.on('pong', () => {
    alive = true
  })
  const timer = setInterval(() => {
    if (!alive) {
      ws.terminate() // fires 'close', which runs cleanup
      return
    }
    alive = false
    ws.ping()
  }, ms)
  return () => clearInterval(timer)
}

/**
 * The Exposable a connection's expose() serves: `gate`'s lookups behind this
 * client's bucket and then the host-wide one, the gate's admit and call
 * declarations, and a principal for every connection — the gate's, or else
 * one of its own.
 */
export const sessionGate = (
  gate: Exposable,
  takeClient: () => boolean,
  takeTotal: () => boolean,
  calls?: Exposable['calls'],
): Exposable => {
  const session: Exposable = {
    lookup: (name, ...args) => {
      // retryable: the client looks up again after a backoff, so refs past a burst (a reconnect's re-lookups) catch up
      if (!takeClient()) throw retryable('lookup rate exceeded')
      if (!takeTotal()) throw retryable('host lookup rate exceeded')
      return gate.lookup(name, ...args)
    },
    principal: gate.principal ?? randomUUID(),
  }
  const admit = gate.admit?.bind(gate)
  if (admit !== undefined) session.admit = admit
  const declared = gate.calls ?? calls
  if (declared !== undefined) session.calls = declared
  return session
}

export interface SessionOpts {
  maxBuffered: number
  maxWatches: number
  heartbeatMs: number
  maxCalls: number
  messageRate: RateLimit
  callTimeout: number
}

/** Serve `session` on `ws` until it closes. Its cleanup is in `live` exactly while it runs. */
export function openSession(ws: WebSocket, session: Exposable, opts: SessionOpts, live: Set<() => void>): void {
  // a client protocol violation (oversize payload, bad frame) must drop that
  // connection, not crash the host via an unhandled 'error' event
  ws.on('error', () => ws.terminate())
  const stop = expose(session, wsTransport(ws, opts.maxBuffered), {
    maxWatches: opts.maxWatches,
    maxCalls: opts.maxCalls,
    messageRate: opts.messageRate,
    callTimeout: opts.callTimeout,
  })
  const stopBeat = opts.heartbeatMs > 0 ? heartbeat(ws, opts.heartbeatMs) : undefined
  const cleanup = (): void => {
    stopBeat?.()
    live.delete(cleanup)
    stop()
  }
  live.add(cleanup)
  ws.on('close', cleanup)
}
