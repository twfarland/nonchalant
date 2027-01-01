// The reference host half: expose a local registry over a transport. Uses only
// the public Process face — each watched ref is one async iteration over the
// process (lossy latest is exactly right for state sync: patches are computed
// between consecutively *observed* snapshots, so they always compose).
//
// The first yield after any lookup is a full snapshot (ops against an empty
// previous state) — which is why reconnect is not a special case: the client
// re-looks-up and receives the full state as an ordinary patch.
//
// lookup goes through the registry's typed schema — the schema is the
// security whitelist; nothing outside it can be spawned remotely. Messages are
// screened before delivery: one malformed message from one client must not be
// able to crash a process every other client is watching.

import type { Json } from '@nonchalant/core'
import { encode, decodeClient, PROTOCOL, type HostMsg } from './protocol.ts'
import { errorJson, refusalJson, retryable, screen } from './screen.ts'
import type { Transport } from './transport.ts'
import { openWatch, type HostProcess, type Watch } from './watch.ts'

export interface Exposable {
  lookup(name: string, ...args: unknown[]): unknown
  /**
   * Screen a client message for the process looked up under `name` before it
   * is delivered: return it, or a replacement (say, with the sender stamped
   * from the session), to deliver; return undefined or throw to refuse it. A
   * refused call is rejected; a refused cast is dropped. Runs after the host's
   * own check that a message is an object with a string `type`, and after
   * `calls`; `how.op` says whether it came as a cast or a call.
   */
  admit?(name: string, msg: { type: string } & { [key: string]: Json }, how: { op: 'cast' | 'call' }): Json | undefined
  /**
   * The message types each name answers as calls (its `Call<…>` members).
   * For a name listed here, a cast of a call type is dropped and a call of
   * any other type raises with its id, so a client cannot hand a body a call
   * member with no one to reply to (a crash, for a body that replies), or pin
   * a call no case will ever answer. A name not listed is unchecked: nothing
   * at run time says which of its types are calls.
   */
  calls?: { readonly [name: string]: readonly string[] }
  /**
   * Who this session acts for. A string `callId` in a call's message is
   * rewritten into this principal's namespace before delivery, so a durable
   * callee's recorded answers are keyed per principal and one client cannot
   * read another's result by reusing its id. Omit to deliver ids untouched.
   */
  principal?: string
}

export interface ExposeOpts {
  /**
   * Cap on concurrently watched refs for this session. A lookup past the cap
   * answers with a raise instead of retaining another process; a re-lookup on
   * an existing ref replaces its watch and is always allowed. Omit for no cap.
   */
  maxWatches?: number
  /**
   * Cap on this session's lookups, as a token bucket: `max` tokens refill
   * evenly over each `perMs`, up to `burst` (default `max`) held at once, and
   * the bucket starts full. Each distinct lookup may spawn a process, so this
   * bounds how fast one session can grow the registry; a lookup with no token
   * left raises with `retry: true`. Omit for no cap.
   */
  lookupRate?: Rate
  /**
   * Cap on this session's calls delivered and not yet answered. A call past
   * it raises with its id before reaching the process, so one client cannot
   * pile up unanswered calls without bound. Omit for no cap.
   */
  maxCalls?: number
  /**
   * Cap on this session's casts and calls together, as a token bucket like
   * `lookupRate`. With no token left a cast is dropped and a call raises with
   * its id, so one client cannot flood a process everyone shares. Omit for no cap.
   */
  messageRate?: Rate
  /**
   * Milliseconds a call may wait for its answer. A call still unanswered then
   * raises with its id and is abandoned (the process's own work goes on), so
   * a body that never replies (a cast member sent as a call to a name that
   * declares no `calls`) cannot hold the caller or its slot under `maxCalls`.
   * Omit for no limit, which a call waiting on a person needs.
   */
  callTimeout?: number
}

/** `max` tokens refill evenly over each `perMs`, up to `burst` (default `max`) held at once. */
export interface Rate {
  max: number
  perMs: number
  burst?: number
}

// NaN or a zero window would make every refill NaN, and NaN < 1 never refuses
const checkRate = (option: string, rate: Rate | undefined): void => {
  if (rate !== undefined && !(Number.isInteger(rate.max) && rate.max >= 0 && rate.perMs > 0 && Number.isInteger(rate.burst ?? rate.max) && (rate.burst ?? rate.max) >= 0))
    throw new Error(`nonchalant/wire: ${option} needs non-negative integer max and burst and a positive perMs`)
}

/** A token bucket on the wall clock, full at the start: each take spends one token if there is one. No rate, no limit. */
const bucket = (rate: Rate | undefined): (() => boolean) => {
  if (rate === undefined) return () => true
  const burst = rate.burst ?? rate.max
  let tokens = burst
  let refilledAt = Date.now()
  return () => {
    const now = Date.now()
    // a clock that steps back refills nothing
    tokens = Math.min(burst, tokens + (Math.max(0, now - refilledAt) * rate.max) / rate.perMs)
    refilledAt = now
    if (tokens < 1) return false
    tokens--
    return true
  }
}

/** A reply as the wire carries it, or, when its value is not JSON (a BigInt, a cycle), a raise rejecting the call. */
const encodeReply = (ref: string, id: number, value: unknown): string => {
  try {
    return encode({ op: 'reply', ref, id, value: value as Json })
  } catch (e) {
    return encode({ op: 'raise', ref, error: errorJson(e, id) })
  }
}

/** Serve a registry over a transport; returns a disposer that releases every watch. */
export function expose(reg: Exposable, transport: Transport, opts?: ExposeOpts): () => void {
  const watches = new Map<string, Watch>()
  const out = (msg: HostMsg): void => transport.send(encode(msg))
  checkRate('lookupRate', opts?.lookupRate)
  checkRate('messageRate', opts?.messageRate)
  const maxCalls = opts?.maxCalls ?? Infinity
  if (!(maxCalls === Infinity || (Number.isInteger(maxCalls) && maxCalls >= 0)))
    throw new Error('nonchalant/wire: maxCalls needs a non-negative integer or Infinity')
  const callTimeout = opts?.callTimeout ?? Infinity
  // a timer past 2^31 - 1 ms fires at once
  if (!(callTimeout === Infinity || (callTimeout > 0 && callTimeout <= 2 ** 31 - 1)))
    throw new Error('nonchalant/wire: callTimeout needs a positive number of milliseconds, at most 2^31 - 1, or Infinity')
  const takeLookup = bucket(opts?.lookupRate)
  const takeMessage = bucket(opts?.messageRate)
  let callsInFlight = 0

  const stopWatch = (ref: string): void => {
    const w = watches.get(ref)
    if (w === undefined) return
    watches.delete(ref)
    w.stop()
  }

  const refuseLookup = (v: unknown): string | Error | undefined => {
    if (v !== PROTOCOL) return `protocol mismatch: host speaks ${PROTOCOL}, lookup carried ${JSON.stringify(v ?? null)}`
    if (opts?.maxWatches !== undefined && watches.size >= opts.maxWatches) return 'watch limit reached'
    if (!takeLookup()) return retryable('lookup rate exceeded')
    return undefined
  }

  // the watch's own end (done or raise) is reported only while it is still the ref's current watch
  const finish = (ref: string) => (w: Watch, last: HostMsg): void => {
    if (watches.get(ref) !== w) return
    out(last)
    watches.delete(ref)
  }

  const startWatch = (ref: string, name: string, args: unknown, v: unknown): void => {
    stopWatch(ref) // re-lookup on an existing ref restarts from a full snapshot
    let proc: HostProcess
    try {
      const refused = refuseLookup(v)
      if (refused !== undefined) throw typeof refused === 'string' ? new Error(refused) : refused
      proc = (args === undefined ? reg.lookup(name) : reg.lookup(name, args)) as HostProcess
    } catch (e) {
      out({ op: 'raise', ref, error: refusalJson(e) })
      return
    }
    watches.set(ref, openWatch(ref, name, proc, out, finish(ref)))
  }

  const stopAll = (): void => {
    for (const ref of [...watches.keys()]) stopWatch(ref)
  }

  const unsubscribe = transport.subscribe({
    message: (data) => {
      const msg = decodeClient(data)
      if (msg === null) return // not ours (bus transport chatter) or garbage
      switch (msg.op) {
        case 'lookup':
          startWatch(msg.ref, msg.name, msg.args, msg.v)
          return
        case 'cast': {
          if (!takeMessage()) return // fire-and-forget: nowhere to report
          const w = watches.get(msg.ref)
          if (w === undefined || w.proc.cast === undefined) return // fire-and-forget: nowhere to report
          const m = screen(msg.msg, w.name, 'cast', reg)
          if (!(m instanceof Error)) w.proc.cast(inert(m))
          return
        }
        case 'call': {
          const { ref, id } = msg
          const w = watches.get(ref)
          const m = !takeMessage()
            ? new Error('message rate exceeded')
            : w === undefined
              ? new Error('no such process')
              : callsInFlight >= maxCalls
                ? new Error('call limit reached')
                : screen(msg.msg, w.name, 'call', reg)
          if (m instanceof Error || w?.proc.call === undefined) {
            out({ op: 'raise', ref, error: errorJson(m instanceof Error ? m : new Error('not callable'), id) })
            return
          }
          // the client is gone once the watch stops, or has waited its time out:
          // an answer nobody will read must not hold the process busy, or pile up
          // across reconnects
          const abandon = new AbortController()
          const gone = (): void => abandon.abort(w.calls.reason)
          w.calls.addEventListener('abort', gone, { once: true })
          const timer = callTimeout === Infinity ? undefined : setTimeout(() => abandon.abort(new Error('call timed out')), callTimeout)
          let answer: Promise<unknown>
          try {
            answer = w.proc.call(m, { signal: abandon.signal })
          } catch (e) {
            answer = Promise.reject(e) // a gateway's call that throws at once still answers this id
          }
          callsInFlight++
          answer
            .finally(() => {
              callsInFlight--
              clearTimeout(timer)
              w.calls.removeEventListener('abort', gone)
            })
            .then(
              (value) => transport.send(encodeReply(ref, id, value)),
              (e) => out({ op: 'raise', ref, error: errorJson(e, id) }),
            )
            // a transport that throws on send, or an error whose String() throws: nothing is left to tell the client
            .catch(() => {})
          return
        }
        case 'exit':
          stopWatch(msg.ref) // releases this watch; registry refcounting decides disposal
          return
      }
    },
    close: stopAll,
  })

  return () => {
    stopAll()
    unsubscribe()
  }
}

/**
 * A cast as delivered: given a `reply` that does nothing, not enumerable, so
 * a call member a client sent as a cast (names that declare no `calls` are
 * not screened for it) finds one instead of crashing a process others share.
 * Not enumerable, so it is not journaled, spread, or told apart from a call:
 * a call's `reply` is its own enumerable property.
 */
export function inert(msg: Json): Json {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || Object.hasOwn(msg, 'reply')) return msg
  return Object.defineProperty({ ...msg }, 'reply', { value: (): void => {}, enumerable: false })
}
