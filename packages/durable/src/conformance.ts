// The Store contract as tests an adapter runs against itself. What
// `durable()` and `scheduler()` rely on is here and nowhere else: pass these
// and the crash-consistency properties proved against `memoryStore` hold for
// your storage too. It takes the test runner's `describe`/`it`/`expect` as
// arguments, so it imports no test framework:
//
//   storeConformance((now) => myStore(now), { describe, it, expect })
//
// The two extras a real adapter runs out of band — listing dead letters and
// the answer-retention sweep — are part of the harness because their data is
// written through the port.
//
// A TransactionalStore runs `transactionalConformance` as well, with a harness
// that can write and read one row through its database:
//
//   transactionalConformance((now) => ({ store, put, get }), { describe, it, expect })

import type { Json } from '@nonchalant/core'
import { Fenced } from './store.ts'
import type { DeadLetter, Store, TransactionalStore } from './store.ts'

export interface ConformanceStore extends Store {
  /** The messages a key gave up on, oldest first. */
  dead(key: string): DeadLetter[] | Promise<DeadLetter[]>
  /** Forget answers committed before `before`, by the clock the store was made with. */
  prune(before: number): void | Promise<void>
}

export interface ConformanceTest {
  describe(name: string, body: () => void): void
  it(name: string, body: () => Promise<void>): void
  expect(actual: unknown): { toBe(expected: unknown): void; toStrictEqual(expected: unknown): void }
}

// ---------- shared moves ----------

const fenced = async (write: Promise<unknown>): Promise<boolean> => {
  try {
    await write
    return false
  } catch (e) {
    return e instanceof Fenced
  }
}

const commit = (store: Store, key: string, epoch: number, cursor: number, snapshot: Json | undefined): Promise<void> =>
  store.commit(key, epoch, { snapshot, version: 0, cursor, wakeAt: 0, results: [] })

// where the second of two callers starts: with the first, or that many
// microtask turns into it, so a read-modify-write with an await in the middle
// is caught wherever its gap falls
const GAPS = [0, 1, 2, 3, 4]

/** Run `op` twice, the second call starting `gap` microtask turns after the first. */
const overlapping = async <R>(op: () => Promise<R>, gap: number): Promise<[R, R]> => {
  const first = op()
  first.catch(() => {}) // awaited below; not unhandled while the second waits
  for (let i = 0; i < gap; i++) await undefined
  return Promise.all([first, op()])
}

// ---------- the contract ----------

/**
 * Register the Store conformance tests. `make` is called once per test with
 * the clock the store must stamp committed answers with; each call must
 * return an empty store.
 */
export function storeConformance(
  make: (now: () => number) => ConformanceStore | Promise<ConformanceStore>,
  { describe, it, expect }: ConformanceTest,
): void {
  let clock = 0
  const fresh = async (): Promise<ConformanceStore> => {
    clock = 0
    return make(() => clock)
  }

  describe('Store conformance', () => {
    // ---------- load ----------

    describe('load', () => {
      it('an unknown key loads empty', async () => {
        const store = await fresh()
        const { epoch, ...rest } = await store.load('k')
        expect(rest).toStrictEqual({ snapshot: undefined, version: 0, cursor: 0 })
        expect(typeof epoch).toBe('number')
      })

      it('every load hands out an epoch above all before it, concurrent loads included', async () => {
        const store = await fresh()
        const first = (await store.load('k')).epoch
        const both = (await Promise.all([store.load('k'), store.load('k')])).map((l) => l.epoch)
        const last = (await store.load('k')).epoch
        expect(both[0] !== both[1] && Math.min(...both) > first && last > Math.max(...both)).toBe(true)
      })

      it('returns what was committed, and loading changes none of it', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.commit('k', epoch, { snapshot: { n: [1, 'two', null, true] }, version: 3, cursor: seq, wakeAt: 0, results: [] })
        const once = await store.load('k')
        const twice = await store.load('k')
        expect({ ...once, epoch: 0 }).toStrictEqual({ snapshot: { n: [1, 'two', null, true] }, version: 3, cursor: seq, epoch: 0 })
        expect({ ...twice, epoch: 0 }).toStrictEqual({ ...once, epoch: 0 })
      })

      it('keeps a null snapshot apart from none', async () => {
        const store = await fresh()
        const a = await store.load('a')
        await commit(store, 'a', a.epoch, 0, null)
        const b = await store.load('b')
        await commit(store, 'b', b.epoch, 0, undefined)
        expect((await store.load('a')).snapshot).toBe(null)
        expect((await store.load('b')).snapshot).toBe(undefined)
      })

      // a woken activation that dies before it commits must be woken again
      it('leaves the wake time alone: a key loaded and never committed is still due', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 100, 100)
        await store.load('k')
        expect(await store.due(100, 100, 10)).toStrictEqual(['k'])
      })
    })

    // ---------- append and pending ----------

    describe('append and pending', () => {
      it('hands out increasing sequence numbers above 0 and replays in that order', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, { type: 'a' })
        const two = await store.append('k', epoch, { type: 'b' }, 'call-1')
        const three = await store.append('k', epoch, 3)
        expect(one > 0 && two > one && three > two).toBe(true)
        expect(await store.pending('k', 0)).toStrictEqual([
          { seq: one, msg: { type: 'a' } },
          { seq: two, msg: { type: 'b' }, callId: 'call-1' },
          { seq: three, msg: 3 },
        ])
        expect((await store.pending('k', one)).map((l) => l.seq)).toStrictEqual([two, three])
      })

      it('keeps concurrent appends distinct and in sequence order', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seqs = await Promise.all(Array.from({ length: 10 }, (_, i) => store.append('k', epoch, i)))
        const logged = await store.pending('k', 0)
        expect(new Set(seqs).size).toBe(10)
        expect(logged.map((l) => l.seq)).toStrictEqual([...seqs].sort((a, b) => a - b))
      })

      it('never reuses a sequence number, across commits and activations', async () => {
        const store = await fresh()
        const first = await store.load('k')
        const one = await store.append('k', first.epoch, 'a')
        await commit(store, 'k', first.epoch, one, 1)
        const second = await store.load('k')
        const two = await store.append('k', second.epoch, 'b')
        expect(two > one).toBe(true)
        expect(await store.pending('k', one)).toStrictEqual([{ seq: two, msg: 'b' }])
      })

      it('keeps keys apart', async () => {
        const store = await fresh()
        const a = await store.load('a')
        const b = await store.load('b')
        await store.append('a', a.epoch, 'for a')
        await store.append('b', b.epoch, 'for b')
        expect((await store.pending('a', 0)).map((l) => l.msg)).toStrictEqual(['for a'])
        expect((await store.pending('b', 0)).map((l) => l.msg)).toStrictEqual(['for b'])
      })
    })

    // ---------- steps ----------

    describe('steps', () => {
      it('records effects and failed attempts per message, in the order written', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, 'a')
        const two = await store.append('k', epoch, 'b')
        await store.putStep('k', epoch, one, 0, 'charge', { id: 'r1' })
        await store.putStep('k', epoch, one, -1, 'attempt', 'Error: boom')
        await store.putStep('k', epoch, one, 1, 'ship', null)
        await store.putStep('k', epoch, two, 0, 'other', 2)
        expect(await store.steps('k', one)).toStrictEqual([
          { index: 0, name: 'charge', result: { id: 'r1' } },
          { index: -1, name: 'attempt', result: 'Error: boom' },
          { index: 1, name: 'ship', result: null },
        ])
        expect(await store.steps('k', two)).toStrictEqual([{ index: 0, name: 'other', result: 2 }])
        expect(await store.steps('k', two + 1)).toStrictEqual([])
      })

      // a replay reads the first record, so a second may not replace it; a replayed sleep re-asserts its deadline this way
      it('keeps the first record at an index already recorded, and still applies the later wake time', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 1000, 1000)
        await store.putStep('k', epoch, seq, -1, 'attempt', 'Error: boom', 0)
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 2000, 1000)
        await store.putStep('k', epoch, seq, -1, 'attempt', 'Error: again')
        expect(await store.steps('k', seq)).toStrictEqual([
          { index: 0, name: 'nap:deadline', result: 1000 },
          { index: -1, name: 'attempt', result: 'Error: boom' },
        ])
        expect(await store.due(999, 999, 10)).toStrictEqual([])
        expect(await store.due(1000, 1000, 10)).toStrictEqual(['k'])
      })
    })

    // ---------- values ----------

    describe('values are stored as JSON', () => {
      it('a value mutated after it is written, or after it is read, reads back as written', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const msg = { items: [1] }
        const result = { ids: ['r1'] }
        const seq = await store.append('k', epoch, msg, 'c1')
        await store.putStep('k', epoch, seq, 0, 'charge', result)
        msg.items.push(2)
        result.ids.push('r2')
        const [logged] = await store.pending('k', 0)
        const [step] = await store.steps('k', seq)
        ;(logged?.msg as { items: number[] }).items.push(3)
        ;(step?.result as { ids: string[] }).ids.push('r3')
        expect(await store.pending('k', 0)).toStrictEqual([{ seq, msg: { items: [1] }, callId: 'c1' }])
        expect(await store.steps('k', seq)).toStrictEqual([{ index: 0, name: 'charge', result: { ids: ['r1'] } }])

        const snapshot = { n: [1] }
        const answer = { ok: [true] }
        const dead = { seq, msg: { items: [1] }, callId: 'c1', error: 'Error: x' }
        await store.commit('k', epoch, { snapshot, version: 0, cursor: seq, results: [['c1', answer]], dead, wakeAt: 0 })
        snapshot.n.push(2)
        answer.ok.push(false)
        dead.msg.items.push(2)
        ;((await store.load('k')).snapshot as { n: number[] }).n.push(3)
        ;((await store.result('k', 'c1')) as { ok: boolean[] }).ok.push(false)
        ;((await store.dead('k'))[0]?.msg as { items: number[] }).items.push(3)
        expect((await store.load('k')).snapshot).toStrictEqual({ n: [1] })
        expect(await store.result('k', 'c1')).toStrictEqual({ ok: [true] })
        expect(await store.dead('k')).toStrictEqual([{ seq, msg: { items: [1] }, callId: 'c1', error: 'Error: x' }])
      })

      it('a value JSON holds loosely reads back as JSON would give it', async () => {
        const store = await fresh()
        const loose = { a: 1, gone: undefined, nan: Number.NaN, inf: Number.POSITIVE_INFINITY, list: [undefined, 2], when: new Date(0) } as unknown as Json
        const asJson = { a: 1, nan: null, inf: null, list: [null, 2], when: '1970-01-01T00:00:00.000Z' }
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, loose)
        await store.putStep('k', epoch, seq, 0, 'loose', loose)
        expect((await store.pending('k', 0))[0]?.msg).toStrictEqual(asJson)
        expect((await store.steps('k', seq))[0]?.result).toStrictEqual(asJson)
        await store.commit('k', epoch, { snapshot: loose, version: 0, cursor: seq, results: [['c1', loose]], wakeAt: 0 })
        expect((await store.load('k')).snapshot).toStrictEqual(asJson)
        expect(await store.result('k', 'c1')).toStrictEqual(asJson)
      })

      it('a value JSON cannot hold rejects the write, and the write changes nothing', async () => {
        const store = await fresh()
        const bad = { n: 1n } as unknown as Json
        const rejects = async (write: Promise<unknown>): Promise<boolean> => write.then(() => false, () => true)
        const { epoch } = await store.load('k')
        expect(await rejects(store.append('k', epoch, bad))).toBe(true)
        expect(await store.pending('k', 0)).toStrictEqual([])
        const seq = await store.append('k', epoch, 'm')
        expect(await rejects(store.putStep('k', epoch, seq, 0, 'bad', bad, 100))).toBe(true)
        expect(await store.steps('k', seq)).toStrictEqual([])
        expect(await rejects(store.commit('k', epoch, { snapshot: 1, version: 0, cursor: seq, results: [['c1', bad]], wakeAt: 0 }))).toBe(true)
        expect(await store.result('k', 'c1')).toBe(undefined)
        expect(await store.due(100, 100, 10)).toStrictEqual([])
        expect({ ...(await store.load('k')), epoch: 0 }).toStrictEqual({ snapshot: undefined, version: 0, cursor: 0, epoch: 0 })
        expect(await store.pending('k', 0)).toStrictEqual([{ seq, msg: 'm' }])
      })
    })

    // ---------- commit ----------

    describe('commit', () => {
      it('acknowledges the message: the cursor moves and pending starts after it', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, 'a')
        const two = await store.append('k', epoch, 'b')
        await commit(store, 'k', epoch, one, { n: 1 })
        expect((await store.load('k')).cursor).toBe(one)
        expect(await store.pending('k', one)).toStrictEqual([{ seq: two, msg: 'b' }])
      })

      it('deletes the log and the steps up to the cursor, and keeps the rest', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, 'a')
        const two = await store.append('k', epoch, 'b')
        await store.putStep('k', epoch, one, 0, 'first', 1)
        await store.putStep('k', epoch, two, 0, 'second', 2)
        await commit(store, 'k', epoch, one, 1)
        expect(await store.pending('k', 0)).toStrictEqual([{ seq: two, msg: 'b' }])
        expect(await store.steps('k', one)).toStrictEqual([])
        expect(await store.steps('k', two)).toStrictEqual([{ index: 0, name: 'second', result: 2 }])
      })

      it('records the answers given, per key, and nothing for a call never answered', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'a')
        const answers: [string, Json][] = [['c1', 'receipt'], ['c2', { ok: true }], ['c3', null], ['c4', 0], ['c5', false]]
        await store.commit('k', epoch, { snapshot: 1, version: 0, cursor: seq, wakeAt: 0, results: answers })
        for (const [callId, answer] of answers) expect(await store.result('k', callId)).toStrictEqual(answer)
        expect(await store.result('k', 'c6')).toBe(undefined)
        expect(await store.result('other', 'c1')).toBe(undefined)
      })

      it('keeps answers after later commits', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, 'a')
        await store.commit('k', epoch, { snapshot: 1, version: 0, cursor: one, wakeAt: 0, results: [['c1', 'first']] })
        const two = await store.append('k', epoch, 'b')
        await store.commit('k', epoch, { snapshot: 2, version: 0, cursor: two, wakeAt: 0, results: [] })
        expect(await store.result('k', 'c1')).toBe('first')
      })

      it('writes a dead letter with the snapshot it was given, and lists dead letters in order', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, { type: 'bad' }, 'call-9')
        await store.commit('k', epoch, { snapshot: { before: true }, version: 0, cursor: one, wakeAt: 0, results: [], dead: { seq: one, msg: { type: 'bad' }, callId: 'call-9', error: 'Error: one' } })
        const two = await store.append('k', epoch, 'worse')
        await store.commit('k', epoch, { snapshot: { before: true }, version: 0, cursor: two, wakeAt: 0, results: [], dead: { seq: two, msg: 'worse', error: 'Error: two' } })
        expect(await store.dead('k')).toStrictEqual([
          { seq: one, msg: { type: 'bad' }, callId: 'call-9', error: 'Error: one' },
          { seq: two, msg: 'worse', error: 'Error: two' },
        ])
        expect(await store.dead('other')).toStrictEqual([])
        expect({ ...(await store.load('k')), epoch: 0 }).toStrictEqual({ snapshot: { before: true }, version: 0, cursor: two, epoch: 0 })
      })
    })

    // ---------- epoch fencing ----------

    describe('epoch fencing', () => {
      it('refuses every write under a superseded epoch with Fenced, and changes nothing', async () => {
        const store = await fresh()
        const old = await store.load('k')
        const seq = await store.append('k', old.epoch, 'kept')
        await store.putStep('k', old.epoch, seq, 0, 'kept', 1, 500)
        const current = await store.load('k')

        expect(await fenced(store.append('k', old.epoch, 'stale'))).toBe(true)
        expect(await fenced(store.putStep('k', old.epoch, seq, 1, 'stale', 2, 100))).toBe(true)
        expect(await fenced(store.commit('k', old.epoch, {
          snapshot: 'stale', version: 9, cursor: seq, wakeAt: 0, results: [['c', 'stale']], dead: { seq, msg: 'kept', error: 'stale' },
        }))).toBe(true)

        expect(await store.pending('k', 0)).toStrictEqual([{ seq, msg: 'kept' }])
        expect(await store.steps('k', seq)).toStrictEqual([{ index: 0, name: 'kept', result: 1 }])
        expect(await store.result('k', 'c')).toBe(undefined)
        expect(await store.dead('k')).toStrictEqual([])
        expect(await store.due(499, 499, 10)).toStrictEqual([]) // the stale wake did not land either
        expect({ ...(await store.load('k')), epoch: 0 }).toStrictEqual({ snapshot: undefined, version: 0, cursor: 0, epoch: 0 })
        expect(current.epoch > old.epoch).toBe(true)
      })

      it('accepts writes under the newest epoch', async () => {
        const store = await fresh()
        await store.load('k')
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 's', 1)
        await commit(store, 'k', epoch, seq, 1)
        expect((await store.load('k')).cursor).toBe(seq)
      })

      it('refuses every write to a key that was never loaded, under any epoch, and changes nothing', async () => {
        const store = await fresh()
        for (const epoch of [0, 1]) {
          expect(await fenced(store.append('never', epoch, 'm', undefined, 100))).toBe(true)
          expect(await fenced(store.putStep('never', epoch, 1, 0, 's', 1, 100))).toBe(true)
          expect(await fenced(store.commit('never', epoch, { snapshot: 'x', version: 0, cursor: 1, results: [['c', 1]], wakeAt: 100 }))).toBe(true)
        }
        expect(await store.due(100, 100, 10)).toStrictEqual([])
        expect(await store.result('never', 'c')).toBe(undefined)
        expect({ ...(await store.load('never')), epoch: 0 }).toStrictEqual({ snapshot: undefined, version: 0, cursor: 0, epoch: 0 })
        expect(await store.pending('never', 0)).toStrictEqual([])
      })
    })

    // ---------- wake times and due ----------

    describe('wake times and due', () => {
      it('a step with a wake time makes its key due at that time, not before', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 1000, 1000)
        expect(await store.due(999, 999, 10)).toStrictEqual([])
        expect(await store.due(1000, 1000, 10)).toStrictEqual(['k'])
      })

      it('leases what it hands out: hidden until `until`, then due again', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 100, 100)
        expect(await store.due(100, 600, 10)).toStrictEqual(['k'])
        expect(await store.due(599, 1000, 10)).toStrictEqual([])
        expect(await store.due(600, 1000, 10)).toStrictEqual(['k'])
      })

      it('hands a due key to only one of two overlapping callers, wherever the second starts', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        for (const gap of GAPS) {
          await store.putStep('k', epoch, seq, gap, 'nap:deadline', 100, 100)
          const [a, b] = await overlapping(() => store.due(100, 1000, 10), gap)
          expect([...a, ...b]).toStrictEqual(['k'])
        }
      })

      it('lists earliest first, at most `limit`', async () => {
        const store = await fresh()
        for (const [key, at] of [['c', 300], ['a', 100], ['b', 200]] as const) {
          const { epoch } = await store.load(key)
          const seq = await store.append(key, epoch, 'm')
          await store.putStep(key, epoch, seq, 0, 'nap:deadline', at, at)
        }
        expect(await store.due(1000, 5000, 2)).toStrictEqual(['a', 'b'])
        expect(await store.due(1000, 5000, 2)).toStrictEqual(['c'])
      })

      it('a later wake time replaces an earlier one; a step without one leaves it alone', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm')
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 100, 100)
        await store.putStep('k', epoch, seq, 1, 'nap2:deadline', 800, 800)
        await store.putStep('k', epoch, seq, 2, 'plain', 1)
        expect(await store.due(799, 799, 10)).toStrictEqual([])
        expect(await store.due(800, 800, 10)).toStrictEqual(['k'])
      })

      it('commit clears the wake time, dead-lettering included', async () => {
        const store = await fresh()
        for (const key of ['ok', 'dead']) {
          const { epoch } = await store.load(key)
          const seq = await store.append(key, epoch, 'm')
          await store.putStep(key, epoch, seq, 0, 'nap:deadline', 100, 100)
          await store.commit(key, epoch, key === 'ok'
            ? { snapshot: 1, version: 0, cursor: seq, wakeAt: 0, results: [] }
            : { snapshot: 1, version: 0, cursor: seq, wakeAt: 0, results: [], dead: { seq, msg: 'm', error: 'x' } })
        }
        expect(await store.due(10_000, 10_000, 10)).toStrictEqual([])
      })

      it('an append makes a key with no wake time due at its wakeAt, and never moves one already set', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        await store.append('k', epoch, 'm1', undefined, 500)
        await store.append('k', epoch, 'm2', undefined, 900) // later: leaves 500
        expect(await store.due(499, 499, 10)).toStrictEqual([])
        expect(await store.due(500, 2000, 10)).toStrictEqual(['k'])
        await store.append('k', epoch, 'm3', undefined, 100) // earlier: leaves the lease at 2000
        expect(await store.due(1999, 1999, 10)).toStrictEqual([])
        expect(await store.due(2000, 2000, 10)).toStrictEqual(['k'])
      })

      it('an append leaves a wake time set by a step', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const seq = await store.append('k', epoch, 'm', undefined, 500)
        await store.putStep('k', epoch, seq, 0, 'nap:deadline', 3000, 3000)
        await store.append('k', epoch, 'call', 'c1', 600)
        expect(await store.due(2999, 2999, 10)).toStrictEqual([])
        expect(await store.due(3000, 3000, 10)).toStrictEqual(['k'])
      })

      it('a commit with messages left moves the wake time to its wakeAt; with none left it clears it', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        const one = await store.append('k', epoch, 'm1', undefined, 100)
        const two = await store.append('k', epoch, 'm2', undefined, 100)
        await store.commit('k', epoch, { snapshot: 1, version: 0, cursor: one, results: [], wakeAt: 700 })
        expect(await store.due(699, 699, 10)).toStrictEqual([])
        expect(await store.due(700, 700, 10)).toStrictEqual(['k'])
        await store.commit('k', epoch, { snapshot: 2, version: 0, cursor: two, results: [], wakeAt: 800 })
        expect(await store.due(10_000, 10_000, 10)).toStrictEqual([])
      })

      it('a key with no wake time is never due', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        await store.append('k', epoch, 'm')
        expect(await store.due(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 10)).toStrictEqual([])
      })
    })

    // ---------- answer retention ----------

    describe('answer retention', () => {
      it('prune forgets answers committed before the cutoff and keeps the rest', async () => {
        const store = await fresh()
        const { epoch } = await store.load('k')
        await store.commit('k', epoch, { snapshot: null, version: 0, cursor: 0, wakeAt: 0, results: [['old', 1]] })
        clock = 100
        await store.commit('k', epoch, { snapshot: null, version: 0, cursor: 0, wakeAt: 0, results: [['new', 2]] })
        await store.prune(50)
        expect(await store.result('k', 'old')).toBe(undefined)
        expect(await store.result('k', 'new')).toBe(2)
      })
    })
  })
}

// ---------- the transactional contract ----------

/** What the transactional suite needs: the store, and one way to write and read a row through it. */
export interface TxHarness<Tx> {
  store: TransactionalStore<Tx>
  /** Write row `id` through `tx`, inside the step's transaction. */
  put(tx: Tx, id: string, value: number): void
  /** Row `id` as committed, read outside any transaction; undefined if it was never written. */
  get(id: string): number | undefined | Promise<number | undefined>
}

/**
 * Register the `stepTx` conformance tests, for an adapter that is a
 * `TransactionalStore`; run `storeConformance` on it as well. Each crash
 * point inside a local step is a test: before its transaction, inside `fn`
 * when it throws, at commit (a result the store cannot record), and after
 * commit before the result returns (a later activation asks again).
 */
export function transactionalConformance<Tx>(
  make: (now: () => number) => TxHarness<Tx> | Promise<TxHarness<Tx>>,
  { describe, it, expect }: ConformanceTest,
): void {
  const fresh = async (): Promise<TxHarness<Tx> & { calls: number; key: string; epoch: number; seq: number; step: (index: number, value: number, result?: unknown) => Promise<Json> }> => {
    const h = await make(() => 0)
    const { epoch } = await h.store.load('k')
    const seq = await h.store.append('k', epoch, 'm')
    const run = {
      ...h,
      calls: 0,
      key: 'k',
      epoch,
      seq,
      /** Step `index` of the message, writing row `r${index}` = value and returning `result` (default { wrote: value }). */
      step: (index: number, value: number, result: unknown = { wrote: value }) =>
        h.store.stepTx('k', run.epoch, seq, index, `write ${index}`, (tx) => {
          run.calls++
          h.put(tx, `r${index}`, value)
          return result as Json
        }),
    }
    return run
  }

  const rejection = async (p: Promise<unknown>): Promise<unknown> => {
    try {
      await p
      return undefined
    } catch (e) {
      return e
    }
  }

  describe('TransactionalStore conformance', () => {
    it('runs fn once, and lands its rows and the step record together', async () => {
      const t = await fresh()
      expect(await t.step(0, 7)).toStrictEqual({ wrote: 7 })
      expect(t.calls).toBe(1)
      expect(await t.get('r0')).toBe(7)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([{ index: 0, name: 'write 0', result: { wrote: 7 } }])
    })

    it('records a local step among the plain ones, in the order written', async () => {
      const t = await fresh()
      await t.store.putStep('k', t.epoch, t.seq, 0, 'charge', 'r1')
      await t.step(1, 1)
      await t.store.putStep('k', t.epoch, t.seq, 2, 'ship', null)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([
        { index: 0, name: 'charge', result: 'r1' },
        { index: 1, name: 'write 1', result: { wrote: 1 } },
        { index: 2, name: 'ship', result: null },
      ])
    })

    // the crash before the transaction: nothing of the step exists, so the next activation runs it once
    it('a step never begun leaves nothing, and the next activation runs fn once', async () => {
      const t = await fresh()
      t.epoch = (await t.store.load('k')).epoch
      expect(await t.step(0, 3)).toStrictEqual({ wrote: 3 })
      expect(t.calls).toBe(1)
      expect(await t.get('r0')).toBe(3)
    })

    it('fn throwing rolls back its rows, records nothing, and rejects with its own error', async () => {
      const t = await fresh()
      const boom = new Error('boom')
      const e = await rejection(t.store.stepTx('k', t.epoch, t.seq, 0, 'write 0', (tx) => {
        t.put(tx, 'r0', 5)
        throw boom
      }))
      expect(e).toBe(boom)
      expect(await t.get('r0')).toBe(undefined)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([])
      expect(await t.step(0, 6)).toStrictEqual({ wrote: 6 }) // the redelivery runs it afresh
      expect(await t.get('r0')).toBe(6)
    })

    // the crash at commit: the record cannot be written, so the transaction does not commit
    it('a result that cannot be recorded rolls back fn’s rows', async () => {
      const t = await fresh()
      expect((await rejection(t.step(0, 5, 10n))) !== undefined).toBe(true)
      expect(await t.get('r0')).toBe(undefined)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([])
    })

    // the crash after commit, before the result returned: a later activation asks again
    it('after commit, a later activation gets the record back without calling fn', async () => {
      const t = await fresh()
      await t.step(0, 7)
      t.epoch = (await t.store.load('k')).epoch
      expect(await t.step(0, 8)).toStrictEqual({ wrote: 7 })
      expect(t.calls).toBe(1)
      expect(await t.get('r0')).toBe(7)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([{ index: 0, name: 'write 0', result: { wrote: 7 } }])
    })

    it('a stale epoch is refused with Fenced before fn runs, and changes nothing', async () => {
      const t = await fresh()
      await t.store.putStep('k', t.epoch, t.seq, 0, 'nap:deadline', 500, 500)
      const stale = t.epoch
      await t.store.load('k')
      t.epoch = stale
      expect(await rejection(t.step(1, 9)) instanceof Fenced).toBe(true)
      expect(t.calls).toBe(0)
      expect(await t.get('r1')).toBe(undefined)
      expect(await t.store.steps('k', t.seq)).toStrictEqual([{ index: 0, name: 'nap:deadline', result: 500 }])
      expect(await t.store.due(499, 499, 10)).toStrictEqual([])
    })

    it('two overlapping calls for one step run fn once and return the same record, wherever the second starts', async () => {
      const t = await fresh()
      for (const gap of GAPS) {
        const [a, b] = await overlapping(() => t.step(gap, gap + 1), gap)
        expect([a, b]).toStrictEqual([{ wrote: gap + 1 }, { wrote: gap + 1 }])
        expect(await t.get(`r${gap}`)).toBe(gap + 1)
      }
      expect(t.calls).toBe(GAPS.length)
    })
  })
}
