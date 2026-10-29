// The reference adapters against the contract every adapter certifies with,
// and the contract against adapters that are wrong on purpose: a suite that
// cannot fail them would certify nothing.

import { describe, it, expect } from 'vitest'
import assert from 'node:assert/strict'
import type { Json } from '@nonchalant/core'
import { Fenced, memoryStore, memoryTxStore, type MemoryTx } from '../src/index.ts'
import { storeConformance, transactionalConformance } from '../src/conformance.ts'
import { dueKeys } from '../src/memory-store.ts'
import type { ConformanceStore, ConformanceTest, TxHarness } from '../src/conformance.ts'

storeConformance((now) => memoryStore(now), { describe, it, expect })
storeConformance((now) => memoryTxStore(now), { describe, it, expect })

const memoryHarness = (now: () => number): TxHarness<MemoryTx> => {
  const store = memoryTxStore(now)
  return { store, put: (tx, id, value) => tx.set('rows', id, value), get: (id) => store.table('rows').get(id) as number | undefined }
}
transactionalConformance(memoryHarness, { describe, it, expect })

// ---------- negative controls ----------

/** Run a whole suite outside the runner; resolves with the names of the tests it fails. */
const failures = async (register: (t: ConformanceTest) => void): Promise<string[]> => {
  const tests: [string, () => Promise<void>][] = []
  const path: string[] = []
  register({
    describe: (name, body) => {
      path.push(name)
      body()
      path.pop()
    },
    it: (name, body) => void tests.push([[...path, name].join(' > '), body]),
    expect: (actual) => ({
      toBe: (expected) => assert.ok(Object.is(actual, expected)),
      toStrictEqual: (expected) => assert.deepStrictEqual(actual, expected),
    }),
  })
  const failed: string[] = []
  for (const [name, body] of tests) await body().catch(() => failed.push(name))
  return failed
}

const storeFailures = (make: (now: () => number) => ConformanceStore): Promise<string[]> => failures((t) => storeConformance(make, t))
const txFailures = <Tx>(make: (now: () => number) => TxHarness<Tx>): Promise<string[]> => failures((t) => transactionalConformance(make, t))

type Flaw = 'due reads, awaits, then leases' | 'load clears the wake time'
/**
 * The reference adapter with its wake times moved to a table of its own, so
 * one rule about them can be broken on purpose. The racy `due` is the
 * SELECT-then-UPDATE an adapter writes without a transaction.
 */
const flawed = (flaw: Flaw) => (now: () => number): ConformanceStore => {
  const inner = memoryStore(now)
  const wakes = new Map<string, number>()
  return {
    ...inner,
    load: async (key) => {
      const loaded = await inner.load(key)
      if (flaw === 'load clears the wake time') wakes.delete(key)
      return loaded
    },
    append: async (key, epoch, msg, callId, wakeAt) => {
      const seq = await inner.append(key, epoch, msg, callId, wakeAt)
      if (wakeAt !== undefined && !wakes.has(key)) wakes.set(key, wakeAt)
      return seq
    },
    putStep: async (key, epoch, seq, index, name, result, wakeAt) => {
      await inner.putStep(key, epoch, seq, index, name, result, wakeAt)
      if (wakeAt !== undefined) wakes.set(key, wakeAt)
    },
    commit: async (key, epoch, c) => {
      await inner.commit(key, epoch, c)
      const left = (await inner.pending(key, c.cursor)).length > 0
      if (left && c.wakeAt !== undefined) wakes.set(key, c.wakeAt)
      else wakes.delete(key)
    },
    due: async (at, until, limit) => {
      const keys = dueKeys(wakes, at, limit)
      if (flaw === 'due reads, awaits, then leases') await undefined
      for (const key of keys) wakes.set(key, until)
      return keys
    },
  }
}

type TxFlaw = 'rows land before the record is checked' | 'fn runs before the epoch is compared' | 'reads the record, awaits, then runs fn'

/**
 * A transactional adapter over the reference store whose local step is
 * written out by hand, so one rule of it can be broken on purpose. Its
 * "transaction" is a staged copy of the rows, applied once the step can be
 * recorded; the racy read is the SELECT-then-INSERT an adapter writes
 * outside a transaction.
 */
const flawedTx = (flaw: TxFlaw) => (now: () => number): TxHarness<Map<string, number>> => {
  const inner = memoryStore(now)
  const rows = new Map<string, number>()
  const epochs = new Map<string, number>()
  const records = new Map<string, Json>()
  const current = (key: string, epoch: number): void => {
    if (epochs.get(key) !== epoch) throw new Fenced(key)
  }
  return {
    store: {
      ...inner,
      load: async (key) => {
        const loaded = await inner.load(key)
        epochs.set(key, loaded.epoch)
        return loaded
      },
      stepTx: async (key, epoch, seq, index, name, fn) => {
        const staged = new Map(rows)
        const late = flaw === 'fn runs before the epoch is compared'
        if (!late) current(key, epoch)
        const at = `${key}#${seq}#${index}`
        const done = records.get(at)
        if (done !== undefined) return done
        if (flaw === 'reads the record, awaits, then runs fn') await undefined
        const result = fn(staged)
        if (late) current(key, epoch)
        if (flaw === 'rows land before the record is checked') for (const [id, v] of staged) rows.set(id, v)
        const recorded = JSON.parse(JSON.stringify(result)) as Json
        for (const [id, v] of staged) rows.set(id, v)
        records.set(at, recorded)
        await inner.putStep(key, epoch, seq, index, name, recorded)
        return recorded
      },
    },
    put: (tx, id, value) => void tx.set(id, value),
    get: (id) => rows.get(id),
  }
}

describe('the conformance suite', () => {
  it('passes the reference adapters when run outside the runner', async () => {
    expect(await storeFailures((now) => memoryStore(now))).toStrictEqual([])
    expect(await storeFailures((now) => memoryTxStore(now))).toStrictEqual([])
    expect(await txFailures(memoryHarness)).toStrictEqual([])
  })

  it('fails an adapter whose due reads and leases in two steps, on the overlapping-callers test alone', async () => {
    expect(await storeFailures(flawed('due reads, awaits, then leases'))).toStrictEqual([
      'Store conformance > wake times and due > hands a due key to only one of two overlapping callers, wherever the second starts',
    ])
  })

  it('fails an adapter that clears the wake time on load, on the load-leaves-wake test alone', async () => {
    expect(await storeFailures(flawed('load clears the wake time'))).toStrictEqual([
      'Store conformance > load > leaves the wake time alone: a key loaded and never committed is still due',
    ])
  })

  it('passes the hand-written transactional adapter with no flaw switched on', async () => {
    expect(await txFailures(flawedTx('none' as TxFlaw))).toStrictEqual([])
  })

  it('fails an adapter that lands fn’s rows before it knows the record can be written, on the at-commit test alone', async () => {
    expect(await txFailures(flawedTx('rows land before the record is checked'))).toStrictEqual([
      'TransactionalStore conformance > a result that cannot be recorded rolls back fn’s rows',
    ])
  })

  it('fails an adapter that runs fn before comparing the epoch, on the stale-epoch test alone', async () => {
    expect(await txFailures(flawedTx('fn runs before the epoch is compared'))).toStrictEqual([
      'TransactionalStore conformance > a stale epoch is refused with Fenced before fn runs, and changes nothing',
    ])
  })

  it('fails an adapter that reads the record outside its transaction, on the overlapping-calls test alone', async () => {
    expect(await txFailures(flawedTx('reads the record, awaits, then runs fn'))).toStrictEqual([
      'TransactionalStore conformance > two overlapping calls for one step run fn once and return the same record, wherever the second starts',
    ])
  })
})
