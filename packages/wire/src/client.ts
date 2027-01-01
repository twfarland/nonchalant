// connect(transport) returns a Registry — the same interface as a local one
// (a name resolves identically at every distance; docs/concepts.md, "Wire").
//
// Each remote ref is a local *pump* process: host messages land in its
// mailbox, patches apply to a running snapshot, and every application is a
// yield — so the full Process face (sync reads with path-precise tracking,
// pending/stale/error, lossy iteration, dispose) is the ordinary local
// machinery. A process-level raise crashes the pump (readers keep the last
// value, stale: true); the pump restarts and waits, and the reconnect
// re-lookup delivers a full snapshot that diffs against the retained value —
// readers of unchanged paths sleep straight through the reconnect.
//
// cast/call on the facade are overridden to wire ops; pending calls reject on
// raise, done, disconnect, reopen, and dispose, and a call made while disconnected
// rejects immediately — the transport would drop it and no replay exists.
// Casts made while disconnected queue per ref (the newest `castQueue`) and are
// sent right after the re-lookup, so they reach the fresh watch in order. A
// lookup the host refuses as retryable (a rate limit) is sent again after a
// backoff, so refs past a burst catch up without waiting for a reconnect.
// Isomorphic and DOM-free.

import { spawn } from '@nonchalant/core'
import type { Definition, Json, Process, Registry } from '@nonchalant/core'
import { CAST_QUEUE, entryKey, enqueue, lookupMsg, raisedCallId, retryableRaise, type Entry } from './entry.ts'
import { encode, decodeHost, type ClientMsg, type HostMsg } from './protocol.ts'
import { pumpProc, WireError } from './pump.ts'
import type { Transport } from './transport.ts'
import { redialDelay } from './transports.ts'

export { WireError } from './pump.ts'

export interface Connection<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }>
  extends Registry<S> {
  /** Tear down: dispose every remote facade and release the transport. */
  close(): void
}

export interface ConnectOpts {
  /** Casts kept per ref while disconnected, for the re-lookup to send; past this the oldest is dropped. Default 64; 0 keeps none. */
  castQueue?: number
  /**
   * Base delay in ms before looking a ref up again after the host refused the
   * lookup as retryable (a rate limit): doubles per refusal in a row up to 8x,
   * jittered to 50–100%. Default 1000.
   */
  lookupRetry?: number
}

export function connect<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }>(
  transport: Transport,
  opts?: ConnectOpts,
): Connection<S> {
  const cap = opts?.castQueue ?? CAST_QUEUE
  if (!(Number.isInteger(cap) && cap >= 0)) throw new Error('nonchalant/wire: castQueue needs a non-negative integer')
  const retryBase = opts?.lookupRetry ?? 1_000
  if (!(Number.isFinite(retryBase) && retryBase >= 0)) throw new Error('nonchalant/wire: lookupRetry needs a finite non-negative delay')
  const session =
    (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID?.() ??
    Math.random().toString(36).slice(2)
  const entries = new Map<string, Entry>()
  const byRef = new Map<string, Entry>()
  let refN = 0
  let callN = 0
  let connected = false

  const out = (msg: ClientMsg): void => transport.send(encode(msg))

  const cancelRetry = (entry: Entry): void => {
    if (entry.retry !== undefined) clearTimeout(entry.retry)
    entry.retry = undefined
  }

  const rejectCalls = (entry: Entry, err: unknown): void => {
    for (const call of entry.calls.values()) call.reject(err)
    entry.calls.clear()
  }

  // terminal for this facade; its name resolves afresh on the next lookup,
  // as a local registry forgets a settled entry
  const end = (entry: Entry, why: string): void => {
    entry.dead = true
    entry.queued = []
    cancelRetry(entry)
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
    byRef.delete(entry.ref)
    rejectCalls(entry, new WireError({ message: why }))
  }

  const sendLookup = (entry: Entry): void => {
    cancelRetry(entry)
    out(lookupMsg(entry))
    for (const msg of entry.queued.splice(0)) out({ op: 'cast', ref: entry.ref, msg })
  }

  const receive = (entry: Entry, m: HostMsg): void => {
    switch (m.op) {
      case 'reply': {
        const call = entry.calls.get(m.id)
        if (call !== undefined) {
          entry.calls.delete(m.id)
          call.resolve(m.value)
        }
        return
      }
      case 'raise': {
        const id = raisedCallId(m.error)
        if (id !== undefined) {
          const call = entry.calls.get(id)
          if (call !== undefined) {
            entry.calls.delete(id)
            call.reject(new WireError(m.error))
          }
          return
        }
        rejectCalls(entry, new WireError(m.error)) // a crashed process rejects its pending calls
        if (retryableRaise(m.error) && connected && entry.retry === undefined) {
          const delay = redialDelay(retryBase, entry.refusals++, Math.random())
          entry.retry = setTimeout(() => {
            entry.retry = undefined
            if (connected && !entry.dead) sendLookup(entry)
          }, delay)
        }
        entry.deliver(m)
        return
      }
      case 'done':
        end(entry, 'process ended')
        // a re-lookup sent on a reopen may be in flight behind this done, and
        // would leave the host watching a ref nobody holds; exit on an
        // unwatched ref is a no-op
        if (connected) out({ op: 'exit', ref: entry.ref })
        entry.deliver(m)
        return
      case 'yield':
        entry.refusals = 0
        entry.deliver(m)
        return
    }
  }

  const unsubscribe = transport.subscribe({
    message: (data) => {
      const m = decodeHost(data)
      if (m === null) return // not ours (bus chatter) or garbage
      const entry = byRef.get(m.ref)
      if (entry !== undefined) receive(entry, m)
    },
    open: () => {
      // an open with no close before it (a bus host that restarted and
      // announced) is a new connection: the calls sent on the old one will
      // never be answered. The pumps keep their snapshots: in-flight patches
      // still land on the base they were computed against, and the re-lookup's
      // full snapshot replaces the value whatever it was.
      if (connected)
        for (const entry of byRef.values()) rejectCalls(entry, new WireError({ message: 'transport reopened' }))
      connected = true
      for (const entry of byRef.values()) if (!entry.dead) sendLookup(entry) // reconnect = re-lookup; full patch follows
    },
    close: () => {
      connected = false
      for (const entry of byRef.values()) {
        cancelRetry(entry) // the reconnect looks up again
        rejectCalls(entry, new WireError({ message: 'transport disconnected' }))
        if (!entry.dead)
          entry.deliver({ op: 'raise', ref: entry.ref, error: { message: 'transport disconnected' } })
      }
    },
  })

  // the facade's cast, call, and dispose become wire ops on this entry's ref
  const wire = (entry: Entry): void => {
    const { ref } = entry
    const face = entry.facade as unknown as Record<PropertyKey, unknown>
    face['cast'] = (msg: Json): void => {
      if (entry.dead) return
      if (connected) out({ op: 'cast', ref, msg })
      else if (cap > 0) entry.queued = enqueue(entry.queued, msg, cap)
    }
    face['call'] = (msg: Json, opts?: { signal?: AbortSignal }): Promise<Json | undefined> =>
      new Promise((resolve, reject) => {
        const signal = opts?.signal
        if (signal?.aborted) {
          reject(signal.reason)
          return
        }
        if (entry.dead) {
          reject(new WireError({ message: 'process ended' }))
          return
        }
        if (!connected) {
          reject(new WireError({ message: 'transport disconnected' }))
          return
        }
        const id = ++callN
        // aborting forgets the id here; a reply that still arrives for it is dropped
        const abandon = (): void => {
          if (entry.calls.delete(id)) reject(signal!.reason)
        }
        signal?.addEventListener('abort', abandon, { once: true })
        entry.calls.set(id, {
          resolve: (v) => (signal?.removeEventListener('abort', abandon), resolve(v)),
          reject: (e) => (signal?.removeEventListener('abort', abandon), reject(e)),
        })
        out({ op: 'call', ref, id, msg })
      })
    const innerDispose = face[Symbol.dispose] as () => void
    const innerAsyncDispose = face[Symbol.asyncDispose] as () => Promise<void>
    const dispose = (): void => {
      if (!entry.dead) {
        entry.dead = true
        if (connected) out({ op: 'exit', ref })
      }
      end(entry, 'process disposed')
      innerDispose()
    }
    face[Symbol.dispose] = dispose
    face[Symbol.asyncDispose] = async (): Promise<void> => {
      dispose()
      await innerAsyncDispose()
    }
  }

  const lookup = (name: string, ...rest: unknown[]): Process<unknown, unknown> => {
    const args = rest[0] as Json | undefined
    const key = entryKey(name, args)
    const existing = entries.get(key)
    if (existing !== undefined) return existing.facade
    const ref = `${session}:${++refN}`
    // infinite, quiet restarts: each raise crashes the pump (stale reads, not an
    // onProcessError report — a disconnect is not a bug), each
    // reconnect re-lookup feeds the fresh instance a full snapshot
    const facade = spawn(pumpProc, undefined, { restart: 'on-crash', maxRestarts: Number.POSITIVE_INFINITY, quiet: true })
    const withMailbox = facade as unknown as { cast(m: HostMsg): void }
    const deliver = withMailbox.cast.bind(facade)
    const entry: Entry = { ref, key, name, args, facade: facade as Process<unknown, unknown>, deliver, calls: new Map(), queued: [], dead: false, refusals: 0, retry: undefined }
    entries.set(key, entry)
    byRef.set(ref, entry)
    wire(entry)
    if (connected) sendLookup(entry)
    return entry.facade
  }

  const close = (): void => {
    for (const entry of [...byRef.values()]) (entry.facade as unknown as Disposable)[Symbol.dispose]()
    unsubscribe()
  }

  return { lookup, close } as unknown as Connection<S>
}
