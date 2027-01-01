// Transports carry opaque strings over anything ordered and reliable.
// The in-memory pair is the reference implementation and the test rig —
// it can partition and heal, which is how reconnect-as-full-patch is proven.

export interface TransportHandlers {
  message(data: string): void
  /** The transport (re)connected. connect() re-issues lookups here. */
  open?(): void
  /** The transport dropped. connect() marks entries stale here. */
  close?(): void
}

export interface Transport {
  send(data: string): void
  /** Register handlers; returns an unsubscribe. If already connected, `open` fires (async) on subscribe. */
  subscribe(handlers: TransportHandlers): () => void
}

export type LinkEnd = 'client' | 'host'

export interface MemoryPairOpts {
  /** Hold every message in flight until `deliver` or `settle` hands it over. Default false: each lands a microtask after it is sent. */
  manual?: boolean
  /** Start partitioned: nothing is open until the first `reconnect`. Default false. */
  disconnected?: boolean
}

export interface MemoryLink {
  client: Transport
  host: Transport
  /** Partition: in-flight and future messages are dropped; both ends see close. A heal never delivers what was in flight. */
  disconnect(): void
  /** Heal: both ends see open; the client is expected to re-lookup. */
  reconnect(): void
  /** Await delivery of everything currently in flight. */
  settle(): Promise<void>
  /** Manual mode: the messages in flight toward `to`, oldest first. */
  inFlight(to: LinkEnd): readonly string[]
  /** Manual mode: deliver the oldest message in flight toward `to`; false if there is none. */
  deliver(to: LinkEnd): boolean
}

interface Side {
  handlers: TransportHandlers | null
}

interface Flight {
  to: LinkEnd
  data: string
}

/** An in-memory transport pair with controllable partitions (async, ordered, lossless while connected). */
export function memoryPair(opts?: MemoryPairOpts): MemoryLink {
  const manual = opts?.manual === true
  let connected = opts?.disconnected !== true
  // a message lands only in the connection it was sent on
  let epoch = 0
  const sides: Record<LinkEnd, Side> = { client: { handlers: null }, host: { handlers: null } }
  let held: Flight[] = []
  let pending = 0
  let settlers: (() => void)[] = []

  const hand = (to: LinkEnd, data: string): void => {
    sides[to].handlers?.message(data)
  }

  const send = (to: LinkEnd, data: string): void => {
    if (!connected) return
    if (manual) {
      held.push({ to, data })
      return
    }
    const sentIn = epoch
    pending++
    queueMicrotask(() => {
      pending--
      if (connected && epoch === sentIn) hand(to, data)
      if (pending === 0) {
        const done = settlers
        settlers = []
        for (const s of done) s()
      }
    })
  }

  const makeEnd = (self: LinkEnd, other: LinkEnd): Transport => ({
    send: (data) => send(other, data),
    subscribe: (handlers) => {
      sides[self].handlers = handlers
      // a drop before the microtask runs means no open; a heal says open itself
      const openedIn = epoch
      if (connected)
        queueMicrotask(() => {
          if (connected && epoch === openedIn && sides[self].handlers === handlers) handlers.open?.()
        })
      return () => {
        if (sides[self].handlers === handlers) sides[self].handlers = null
      }
    },
  })

  const deliver = (to: LinkEnd): boolean => {
    const i = held.findIndex((f) => f.to === to)
    if (i < 0) return false
    const [f] = held.splice(i, 1)
    hand(to, f!.data)
    return true
  }

  return {
    client: makeEnd('client', 'host'),
    host: makeEnd('host', 'client'),
    disconnect: () => {
      if (!connected) return
      connected = false
      epoch++
      held = []
      sides.client.handlers?.close?.()
      sides.host.handlers?.close?.()
    },
    reconnect: () => {
      if (connected) return
      connected = true
      sides.client.handlers?.open?.()
      sides.host.handlers?.open?.()
    },
    settle: () => {
      if (manual) {
        for (let n = held.length; n > 0 && held.length > 0; n--) deliver(held[0]!.to)
        return Promise.resolve()
      }
      return pending === 0 ? Promise.resolve() : new Promise((resolve) => settlers.push(resolve))
    },
    inFlight: (to) => held.filter((f) => f.to === to).map((f) => f.data),
    deliver,
  }
}
