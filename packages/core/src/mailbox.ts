// The mailbox: a FIFO queue of messages plus a FIFO of parked takers, and
// the `Self` face a generator iterates.

import type { Self } from './types.ts'

// ---------- fifo ----------

// FIFO with a moving head: O(1) amortized shift where Array#shift is O(n) at
// depth. Compacts once the consumed prefix is at least half the array.
export class Fifo<T> {
  private items: (T | undefined)[] = []
  private head = 0

  size(): number {
    return this.items.length - this.head
  }

  push(v: T): void {
    this.items.push(v)
  }

  peek(): T | undefined {
    return this.items[this.head]
  }

  shift(): T {
    const v = this.items[this.head] as T
    this.items[this.head++] = undefined // release for gc before compaction
    if (this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head)
      this.head = 0
    }
    return v
  }

  /** Remove one item by identity; false if it is not queued. O(n), for the rare withdrawal. */
  remove(v: T): boolean {
    const i = this.items.indexOf(v, this.head)
    if (i < 0) return false
    this.items.splice(i, 1)
    return true
  }

  drain(): T[] {
    const rest = this.items.slice(this.head) as T[]
    this.items = []
    this.head = 0
    return rest
  }
}

// ---------- mailbox ----------

export interface MailboxHooks<In> {
  bound?: number | undefined
  onDrop?: (msg: In) => void
  onDeliver?: () => void
  onIdle?: () => void
}

interface Taker<In> {
  resolve: (r: IteratorResult<In>) => void
  latest: boolean
}

export class Mailbox<In> {
  readonly queue = new Fifo<In>()
  private takers = new Fifo<Taker<In>>()
  private warned = false
  private drainScheduled = false
  private hooks: MailboxHooks<In>
  closed = false

  // no parameter property: the package ships erasable-syntax-only TS
  constructor(hooks: MailboxHooks<In>) {
    this.hooks = hooks
  }

  push(msg: In): void {
    if (this.closed) {
      this.hooks.onDrop?.(msg)
      return
    }
    const head = this.takers.peek()
    if (head !== undefined && !head.latest) {
      this.deliver(msg)
      return
    }
    this.queue.push(msg)
    // a waiting latest() taker gets the newest of the burst, not the first:
    // defer delivery one microtask so same-tick casts can supersede
    if (head !== undefined) this.scheduleDrain()
    const bound = this.hooks.bound
    if (bound !== undefined && this.queue.size() > bound) {
      const dropped = this.queue.shift()
      if (!this.warned) {
        this.warned = true
        console.warn(`nonchalant: mailbox overflow (bound ${bound}) — dropping oldest message`)
      }
      this.hooks.onDrop?.(dropped)
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return
    this.drainScheduled = true
    Promise.resolve().then(() => {
      this.drainScheduled = false
      const head = this.takers.peek()
      if (this.closed || this.queue.size() === 0 || head === undefined || !head.latest) return
      this.deliver(this.drainToNewest())
    })
  }

  // hand msg to the head taker, which the caller has checked is parked
  private deliver(msg: In): void {
    const taker = this.takers.shift()
    this.hooks.onDeliver?.()
    taker.resolve({ value: msg, done: false })
  }

  private drainToNewest(): In {
    const all = this.queue.drain()
    const msg = all.pop() as In
    for (const dropped of all) this.hooks.onDrop?.(dropped)
    return msg
  }

  /** `park` is handed the taker when the queue is empty, so its iterator can withdraw it. */
  take(latest: boolean, park?: (taker: Taker<In>) => void): Promise<IteratorResult<In>> {
    if (this.queue.size() > 0) {
      const msg = latest ? this.drainToNewest() : this.queue.shift()
      this.hooks.onDeliver?.()
      return Promise.resolve({ value: msg, done: false })
    }
    if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
    this.hooks.onIdle?.()
    return new Promise((resolve) => {
      const taker = { resolve, latest }
      this.takers.push(taker)
      park?.(taker)
    })
  }

  /** Unpark a taker its iterator has abandoned: it ends, and takes nothing more. */
  withdraw(taker: Taker<In>): void {
    if (this.takers.remove(taker)) taker.resolve({ value: undefined as never, done: true })
  }

  /** `wrap` runs around the resolution of parked takers (process: resume in scope). */
  close(wrap = (resolveTakers: () => void): void => resolveTakers()): void {
    if (this.closed) return
    this.closed = true
    const takers = this.takers.drain()
    wrap(() => {
      for (const taker of takers) taker.resolve({ value: undefined as never, done: true })
    })
    for (const msg of this.queue.drain()) this.hooks.onDrop?.(msg)
  }
}

// ---------- self ----------

// return() withdraws a parked next(), as the iterator protocol asks: an
// abandoned iterator must not take a message meant for whoever reads next
const reader = <In>(mailbox: Mailbox<In>, latest: boolean): AsyncIterator<In> => {
  let parked: Taker<In> | undefined
  const park = (t: Taker<In>): void => {
    parked = t
  }
  return {
    next: () => mailbox.take(latest, park),
    return: () => {
      if (parked !== undefined) mailbox.withdraw(parked)
      parked = undefined
      return Promise.resolve({ value: undefined as never, done: true })
    },
  }
}

export const selfFor = <In>(
  mailbox: Mailbox<In>,
  face: Pick<Self<In>, 'signal' | 'cast' | 'spawn' | 'busy'>,
): Self<In> => ({
  ...face,
  [Symbol.asyncIterator]: () => reader(mailbox, false),
  latest: (): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => reader(mailbox, true) }),
})
