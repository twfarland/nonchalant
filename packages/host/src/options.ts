// serve()'s options, validated and defaulted up front: a nonsense limit is a
// startup error, never a host that quietly refuses (or admits) everything.

import type { Server } from 'node:http'
import type { RateLimit } from './types.ts'

export interface Limits {
  heartbeatMs: number
  maxWatches: number
  lookupRate: RateLimit
  totalRate: RateLimit
  maxBuffered: number
  maxEntries: number
  maxCalls: number
  messageRate: RateLimit
  callTimeout: number
}

export interface LimitOpts {
  heartbeatMs?: number
  maxWatchesPerConnection?: number
  lookupRate?: RateLimit
  totalLookupRate?: RateLimit
  maxBufferedBytes?: number
  maxEntries?: number
  maxCallsPerConnection?: number
  messageRate?: RateLimit
  callTimeoutMs?: number
}

// NaN or a zero window would make every refill NaN, and NaN < 1 never refuses
export const checkRate = (option: string, rate: RateLimit): RateLimit => {
  const burst = rate.burst ?? rate.max
  if (!Number.isInteger(rate.max) || rate.max < 0 || !(rate.perMs > 0) || !Number.isInteger(burst) || burst < 0)
    throw new Error(`nonchalant/host: ${option} needs non-negative integer max and burst and a positive perMs`)
  return rate
}

const countOrInfinity = (n: number): boolean => n === Infinity || (Number.isInteger(n) && n >= 0)

/** The limits serve() runs under; throws naming the first option that makes no sense. */
export function resolveLimits(opts: LimitOpts | undefined): Limits {
  const heartbeatMs = opts?.heartbeatMs ?? 30_000
  if (!Number.isFinite(heartbeatMs) || heartbeatMs < 0)
    throw new Error('nonchalant/host: heartbeatMs must be a finite non-negative duration')
  const maxWatches = opts?.maxWatchesPerConnection ?? 1_000
  if (!countOrInfinity(maxWatches))
    throw new Error('nonchalant/host: maxWatchesPerConnection must be a non-negative integer or Infinity')
  // at least a full watch cap, so a reconnect's re-lookups of every watched ref fit one burst
  const burst = Number.isFinite(maxWatches) ? Math.max(1_000, maxWatches) : 1_000
  const lookupRate = checkRate('lookupRate', opts?.lookupRate ?? { max: 100, perMs: 10_000, burst })
  const totalRate = checkRate('totalLookupRate', opts?.totalLookupRate ?? { max: 1_000, perMs: 1_000, burst: 10_000 })
  const maxBuffered = opts?.maxBufferedBytes ?? 8 << 20
  if (!(maxBuffered > 0))
    throw new Error('nonchalant/host: maxBufferedBytes must be positive')
  const maxEntries = opts?.maxEntries ?? 10_000
  if (!(maxEntries > 0) || (Number.isFinite(maxEntries) && !Number.isInteger(maxEntries)))
    throw new Error('nonchalant/host: maxEntries must be a positive integer or Infinity')
  const maxCalls = opts?.maxCallsPerConnection ?? 256
  if (!countOrInfinity(maxCalls))
    throw new Error('nonchalant/host: maxCallsPerConnection must be a non-negative integer or Infinity')
  const messageRate = checkRate('messageRate', opts?.messageRate ?? { max: 200, perMs: 1_000, burst: 1_000 })
  const callTimeout = opts?.callTimeoutMs ?? 60_000
  // a timer past 2^31 - 1 ms fires at once
  if (!(callTimeout === Infinity || (callTimeout > 0 && callTimeout <= 2 ** 31 - 1)))
    throw new Error('nonchalant/host: callTimeoutMs must be a positive duration of at most 2^31 - 1 ms, or Infinity')
  return { heartbeatMs, maxWatches, lookupRate, totalRate, maxBuffered, maxEntries, maxCalls, messageRate, callTimeout }
}

export interface BindOpts {
  port?: number
  host?: string
  server?: Server
}

/** Where serve() listens: a server of its own on `host`:`port`, or the app's server, already bound by the app. */
export type Bind =
  | { kind: 'own'; port: number; host: string }
  | { kind: 'shared'; server: Server }

export function resolveBind(opts: BindOpts | undefined): Bind {
  if (opts?.server !== undefined) {
    if (opts.port !== undefined || opts.host !== undefined)
      throw new Error('nonchalant/host: port and host belong to the server passed as server; omit them')
    return { kind: 'shared', server: opts.server }
  }
  const port = opts?.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error('nonchalant/host: port must be an integer from 0 to 65535')
  // loopback unless a deployment says otherwise: a host on every interface is
  // reachable from the network before any origin or authorize policy exists
  const host = opts?.host ?? '127.0.0.1'
  if (typeof host !== 'string' || host.trim() === '')
    throw new Error('nonchalant/host: host must be a non-empty address or hostname')
  return { kind: 'own', port, host }
}
