// The reference adapters: everything in Maps. They lose their contents with the
// process and keep the semantics exactly, which is what makes them the test rig
// — the crash-consistency property runs against these.

import type { Json } from '@nonchalant/core'
import { Fenced } from './store.ts'
import type { DeadLetter, Loaded, Logged, StepRecord, Store, TransactionalStore } from './store.ts'

interface Entry {
  snapshot: Json | undefined
  version: number
  cursor: number
  epoch: number
  next: number
  log: Logged[]
  steps: Map<number, StepRecord[]>
  results: Map<string, readonly [answer: Json, at: number]>
  dead: DeadLetter[]
}

export interface MemoryStore extends Store {
  /** How many keys this store holds — for tests that assert reclamation. */
  keys(): number
  /** The messages this key gave up on, oldest first. */
  dead(key: string): DeadLetter[]
  /** When this key next comes due, or undefined if it has no wake time — for tests that compare it. */
  wake(key: string): number | undefined
  /** Forget answers committed before `before` (by this store's clock): the retention window a real adapter runs as a TTL. */
  prune(before: number): void
}

// ---------- pure helpers ----------

/**
 * What a serializing store hands back: a copy, as JSON would make it. So a
 * caller that mutates a value after writing it, or one it read, changes
 * nothing stored, and a value JSON cannot hold rejects the write.
 */
const copy = (value: Json): Json => JSON.parse(JSON.stringify(value)) as Json

const copyOf = (value: Json | undefined): Json | undefined => (value === undefined ? undefined : copy(value))

/** Up to `limit` keys whose wake time is at or before `at`, earliest first; ties keep their given order. */
export const dueKeys = (wakes: Iterable<readonly [key: string, wake: number]>, at: number, limit: number): string[] =>
  [...wakes].filter(([, wake]) => wake <= at)
    .sort(([, a], [, b]) => a - b)
    .slice(0, limit)
    .map(([key]) => key)

/** The answers committed at or after `before`: what the retention window keeps. */
export const retained = <A>(results: ReadonlyMap<string, readonly [answer: A, at: number]>, before: number): Map<string, readonly [answer: A, at: number]> =>
  new Map([...results].filter(([, [, at]]) => at >= before))

// ---------- the store ----------

export function memoryStore(now: () => number = Date.now): MemoryStore {
  return build(now).store
}

function build(now: () => number): { store: MemoryStore; owned: (key: string, epoch: number) => Entry } {
  const keys = new Map<string, Entry>()
  // a key with no wake time has no row here
  const wakes = new Map<string, number>()
  // re-inserted, not updated: Map keeps insertion order, and same-time wakes go
  // to whichever was set earliest
  const setWake = (key: string, at: number): void => {
    wakes.delete(key)
    wakes.set(key, at)
  }
  const entry = (key: string): Entry => {
    let e = keys.get(key)
    if (e === undefined) {
      e = { snapshot: undefined, version: 0, cursor: 0, epoch: 0, next: 1, log: [], steps: new Map(), results: new Map(), dead: [] }
      keys.set(key, e)
    }
    return e
  }
  // a key never loaded has no epoch to match, so it refuses every write
  const owned = (key: string, epoch: number): Entry => {
    const e = keys.get(key)
    if (e === undefined || epoch !== e.epoch) throw new Fenced(key)
    return e
  }

  const store: MemoryStore = {
    load: async (key): Promise<Loaded> => {
      const e = entry(key)
      return { snapshot: copyOf(e.snapshot), version: e.version, cursor: e.cursor, epoch: ++e.epoch }
    },
    append: async (key, epoch, msg, callId, wakeAt) => {
      const e = owned(key, epoch)
      const stored = copy(msg)
      const seq = e.next++
      e.log.push(callId === undefined ? { seq, msg: stored } : { seq, msg: stored, callId })
      if (wakeAt !== undefined && !wakes.has(key)) setWake(key, wakeAt)
      return seq
    },
    pending: async (key, cursor) => (keys.get(key)?.log ?? []).filter((l) => l.seq > cursor).map((l) => ({ ...l, msg: copy(l.msg) })),
    putStep: async (key, epoch, seq, index, name, result, wakeAt) => {
      const e = owned(key, epoch)
      const stored = copy(result)
      const recorded = e.steps.get(seq) ?? []
      if (!recorded.some((s) => s.index === index)) e.steps.set(seq, [...recorded, { index, name, result: stored }])
      if (wakeAt !== undefined) setWake(key, wakeAt)
    },
    steps: async (key, seq) => (keys.get(key)?.steps.get(seq) ?? []).map((s) => ({ ...s, result: copy(s.result) })),
    commit: async (key, epoch, c) => {
      const e = owned(key, epoch)
      // every copy before any write: a value JSON cannot hold leaves the commit unlanded
      const snapshot = copyOf(c.snapshot)
      const results = c.results.map(([callId, answer]) => [callId, copy(answer)] as const)
      const dead = c.dead === undefined ? undefined : { ...c.dead, msg: copy(c.dead.msg) }
      e.snapshot = snapshot
      e.version = c.version
      e.cursor = c.cursor
      for (const [callId, answer] of results) e.results.set(callId, [answer, now()])
      if (dead !== undefined) e.dead.push(dead)
      e.log = e.log.filter((l) => l.seq > c.cursor)
      if (e.log.length > 0) setWake(key, c.wakeAt)
      else wakes.delete(key)
      for (const seq of [...e.steps.keys()]) if (seq <= c.cursor) e.steps.delete(seq)
    },
    result: async (key, callId) => {
      const answer = keys.get(key)?.results.get(callId)
      return answer === undefined ? undefined : copy(answer[0])
    },
    // selection and lease in one synchronous turn: nothing can interleave between them
    due: async (at, until, limit) => {
      const ready = dueKeys(wakes, at, limit)
      for (const key of ready) setWake(key, until)
      return ready
    },
    keys: () => keys.size,
    dead: (key) => (keys.get(key)?.dead ?? []).map((d) => ({ ...d, msg: copy(d.msg) })),
    wake: (key) => wakes.get(key),
    prune: (before) => {
      for (const e of keys.values()) e.results = retained(e.results, before)
    },
  }
  return { store, owned }
}

// ---------- the transactional store ----------

/** What a `memoryTxStore` local step writes through: JSON rows, by table and id. */
export interface MemoryTx {
  get(table: string, id: string): Json | undefined
  set(table: string, id: string, row: Json): void
  delete(table: string, id: string): void
  /** A table's rows, in the order they were first written. */
  rows(table: string): [id: string, row: Json][]
}

export interface MemoryTxStore extends MemoryStore, TransactionalStore<MemoryTx> {
  /** A table's committed rows — for tests and checkers, outside any transaction. */
  table(name: string): Map<string, Json>
}

type Tables = Map<string, Map<string, Json>>

/** A transaction over `tables`: reads see its own writes, and nothing lands until `apply`. */
const transaction = (tables: Tables): { tx: MemoryTx; apply: () => void } => {
  const staged = new Map<string, Map<string, Json | undefined>>()
  const writes = (table: string): Map<string, Json | undefined> => {
    let t = staged.get(table)
    if (t === undefined) staged.set(table, (t = new Map()))
    return t
  }
  const read = (table: string, id: string): Json | undefined => {
    const t = staged.get(table)
    return t !== undefined && t.has(id) ? t.get(id) : tables.get(table)?.get(id)
  }
  const tx: MemoryTx = {
    get: (table, id) => {
      const row = read(table, id)
      return row === undefined ? undefined : copy(row)
    },
    set: (table, id, row) => void writes(table).set(id, copy(row)),
    delete: (table, id) => void writes(table).set(id, undefined),
    rows: (table) => {
      const ids = new Set([...(tables.get(table)?.keys() ?? []), ...(staged.get(table)?.keys() ?? [])])
      return [...ids].flatMap((id): [string, Json][] => {
        const row = read(table, id)
        return row === undefined ? [] : [[id, copy(row)]]
      })
    },
  }
  const apply = (): void => {
    for (const [name, rows] of staged) {
      let t = tables.get(name)
      if (t === undefined) tables.set(name, (t = new Map()))
      for (const [id, row] of rows) {
        if (row === undefined) t.delete(id)
        else t.set(id, row)
      }
    }
  }
  return { tx, apply }
}

/**
 * The reference transactional adapter: `memoryStore` plus a few in-memory
 * tables that a local step writes in the same synchronous turn as its record.
 */
export function memoryTxStore(now: () => number = Date.now): MemoryTxStore {
  const { store, owned } = build(now)
  const tables: Tables = new Map()
  return {
    ...store,
    stepTx: async (key, epoch, seq, index, name, fn) => {
      const e = owned(key, epoch)
      const done = e.steps.get(seq)?.find((s) => s.index === index)
      if (done !== undefined) return copy(done.result)
      const { tx, apply } = transaction(tables)
      // fn's rows and the record land together: a throw from fn, or a result
      // that cannot be written down, leaves both behind
      const result = copy(fn(tx))
      apply()
      e.steps.set(seq, [...(e.steps.get(seq) ?? []), { index, name, result }])
      return copy(result)
    },
    table: (name) => new Map(tables.get(name)),
  }
}
