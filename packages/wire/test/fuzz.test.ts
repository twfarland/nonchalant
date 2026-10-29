// Property tests for M4: the codec under arbitrary input, patches across the
// codec, and random sessions over memoryPair asserting the model's
// invariants (spec/quint/wire.qnt) directly against the code.

import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { applyPatch, define, reconcile, registry } from '@nonchalant/core'
import type { Json, Process } from '@nonchalant/core'
import { connect } from '../src/client.ts'
import { expose } from '../src/host.ts'
import { decodeClient, decodeHost, encode, type HostMsg } from '../src/protocol.ts'
import { memoryPair, type Transport } from '../src/transport.ts'
import { hostView, logProc, type LogMsg, type Logs, type LogState } from './log.ts'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const quiesce = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await tick()
}

// values as the wire carries them: JSON has no -0
const json: fc.Arbitrary<Json> = fc.jsonValue().map((v) => JSON.parse(JSON.stringify(v)) as Json)

// ---------- the codec ----------

describe('decoding arbitrary input', () => {
  it('never throws on any string, and accepts only messages with a string ref', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.json(), fc.string({ unit: 'binary' })), (data) => {
        for (const m of [decodeClient(data), decodeHost(data)]) if (m !== null) expect(typeof m.ref).toBe('string')
      }),
      { numRuns: 2000 },
    )
  })

  it('a yield it accepts either applies to a JSON value or is refused whole, and never touches a prototype', () => {
    const envelope = fc.tuple(fc.string({ maxLength: 4 }), json).map(([ref, patch]) => JSON.stringify({ op: 'yield', ref, patch }))
    const opish = fc.array(
      fc.oneof(
        fc.tuple(fc.constantFrom('set', 'del', 'splice'), fc.constantFrom('', '/a', '/0', '/__proto__', '/a/~2', '/a/~1b', 'a'), json),
        fc.tuple(fc.constant('splice'), fc.constantFrom('', '/a'), fc.integer({ min: -2, max: 3 }), fc.integer({ min: -2, max: 3 }), fc.array(json, { maxLength: 2 })),
        fc.tuple(fc.constant('del'), fc.constantFrom('', '/a', '/0', '/constructor')),
      ),
      { maxLength: 4 },
    ).map((patch) => JSON.stringify({ op: 'yield', ref: 'r', patch }))
    fc.assert(
      fc.property(fc.oneof(envelope, opish), json, (data, prev) => {
        const m = decodeHost(data)
        if (m === null || m.op !== 'yield') return
        let next: Json
        try {
          next = applyPatch(prev, m.patch)
        } catch {
          return
        }
        expect(JSON.parse(JSON.stringify(next) ?? 'null')).toStrictEqual(next ?? null)
        expect(Object.keys(Object.prototype)).toStrictEqual([])
      }),
      { numRuns: 2000 },
    )
  })
})

describe('patches across the codec', () => {
  it('applying a decoded reconcile(prev, next) to prev gives next', () => {
    fc.assert(
      fc.property(json, json, (prev, next) => {
        const sent = encode({ op: 'yield', ref: 'r', patch: reconcile(prev, next) })
        const got = decodeHost(sent)
        expect(got?.op).toBe('yield')
        if (got?.op !== 'yield') return
        expect(applyPatch(prev, got.patch)).toStrictEqual(next)
      }),
      { numRuns: 2000 },
    )
  })

  it('a chain of patches through the codec composes, from a full snapshot onward', () => {
    fc.assert(
      fc.property(fc.array(json, { minLength: 1, maxLength: 6 }), (states) => {
        let held: Json = null
        let prev: Json | undefined
        for (const s of states) {
          const got = decodeHost(encode({ op: 'yield', ref: 'r', patch: reconcile(prev as Json, s) }))
          if (got?.op !== 'yield') throw new Error('a reconcile patch failed to decode')
          held = applyPatch(held, got.patch)
          prev = s
        }
        expect(held).toStrictEqual(states[states.length - 1])
      }),
      { numRuns: 1000 },
    )
  })
})

// ---------- random sessions ----------

const command = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ do: 'cast' as const }) },
  { weight: 2, arbitrary: fc.constant({ do: 'call' as const }) },
  { weight: 2, arbitrary: fc.constant({ do: 'drop' as const }) },
  { weight: 2, arbitrary: fc.constant({ do: 'heal' as const }) },
  // a partition healed before anything in flight lands: memoryPair's sharpest edge
  { weight: 1, arbitrary: fc.constant({ do: 'blip' as const }) },
  { weight: 2, arbitrary: fc.constant({ do: 'settle' as const }) },
  // let a few microtasks run, so the next command lands while messages are in flight
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 8 }).map((n) => ({ do: 'micro' as const, n })) },
  { weight: 1, arbitrary: fc.constant({ do: 'hostAdd' as const }) },
  { weight: 1, arbitrary: fc.constant({ do: 'hostCrash' as const }) },
  { weight: 1, arbitrary: fc.constant({ do: 'hostStop' as const }) },
  { weight: 1, arbitrary: fc.constant({ do: 'dispose' as const }) },
)

const Q = 2

describe('random sessions over memoryPair', () => {
  it('keep every M4 invariant, whatever the schedule', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { maxLength: 30 }), async (script) => {
        const link = memoryPair()
        const view = hostView()
        const reg = registry({ log: define(logProc(view)) })
        const sent: HostMsg[] = []
        const hostEnd: Transport = {
          send: (data) => {
            sent.push(decodeHost(data)!)
            link.host.send(data)
          },
          subscribe: (h) => link.host.subscribe(h),
        }
        const stopHost = expose(reg, hostEnd)
        const conn = connect<Logs>(link.client, { castQueue: Q })
        let facade: Process<LogState | undefined, LogMsg> = conn.lookup('log')
        let up = true
        let casts = 0
        // the casts made in each disconnected stretch, so overflow can be checked
        let stretch: number[] | null = null
        const stretches: number[][] = []
        const settled = new Map<number, number>()
        let calls = 0
        // a facade a done ended is no longer the one its name resolves to
        const live = (): boolean => conn.lookup('log') === facade

        try {
          await quiesce()
          for (const cmd of script) {
            switch (cmd.do) {
              case 'cast': {
                const id = ++casts
                if (!up) stretch!.push(id)
                facade.cast({ type: 'add', id })
                break
              }
              case 'call': {
                const id = ++calls
                settled.set(id, 0)
                const count = (): void => void settled.set(id, settled.get(id)! + 1)
                facade.call({ type: 'get' }).then(count, count)
                break
              }
              case 'drop':
                if (up) {
                  link.disconnect()
                  up = false
                  stretch = []
                  stretches.push(stretch)
                  await quiesce()
                  // staleWhileOut: no live facade presents a value as fresh
                  if (live()) expect(facade.stale || facade() === undefined).toBe(true)
                }
                break
              case 'heal':
                if (!up) {
                  link.reconnect()
                  up = true
                  stretch = null
                }
                break
              case 'blip':
                if (up) {
                  link.disconnect()
                  link.reconnect()
                }
                break
              case 'settle':
                await link.settle()
                await quiesce()
                break
              case 'micro':
                for (let i = 0; i < cmd.n; i++) await Promise.resolve()
                break
              case 'hostAdd':
                if (view.alive) reg.lookup('log').cast({ type: 'add', id: 0 })
                break
              case 'hostCrash':
                if (view.alive) reg.lookup('log').cast({ type: 'crash' })
                break
              case 'hostStop':
                if (view.alive) reg.lookup('log').cast({ type: 'stop' })
                break
              case 'dispose':
                ;(facade as unknown as Disposable)[Symbol.dispose]()
                facade = conn.lookup('log')
                break
            }

            // castsInOrder: a subsequence of those sent, in order, never twice
            view.received.forEach((id, i) => {
              expect(id).toBeGreaterThanOrEqual(1)
              expect(id).toBeLessThanOrEqual(casts)
              if (i > 0) expect(view.received[i - 1]!).toBeLessThan(id)
            })
          }

          // heal and look up afresh: a crashed process waits for a re-lookup, an ended one for a lookup
          if (up) link.disconnect()
          link.reconnect()
          await link.settle()
          await quiesce()
          // a stop or crash already on its way may land after the re-lookup: an
          // ended facade recovers by a new lookup, a crashed one by a reconnect
          for (let i = 0; i < 3 && (!live() || facade.stale); i++) {
            if (!live()) facade = conn.lookup('log')
            else {
              link.disconnect()
              link.reconnect()
            }
            await quiesce()
            await link.settle()
            await quiesce()
          }

          // callSettlesOnce, and none left pending
          for (const [id, n] of settled) expect(n, `call ${id}`).toBe(1)
          // queueBounded: from each stretch only its newest Q casts may arrive
          for (const s of stretches) {
            const newest = s.slice(-Q)
            for (const id of view.received) if (s.includes(id)) expect(newest).toContain(id)
          }
          // convergence
          expect(view.alive).toBe(true)
          expect(facade()).toStrictEqual({ log: view.log })
          expect(facade.stale).toBe(false)
          // one watch, on the live ref: a change reaches the client exactly once
          const mark = sent.length
          reg.lookup('log').cast({ type: 'add', id: 0 })
          await quiesce()
          await link.settle()
          expect(sent.slice(mark).map((m) => m.op)).toStrictEqual(['yield'])
          expect(facade()?.log).toStrictEqual(view.log)
        } finally {
          conn.close()
          stopHost()
          reg.evict('log')
        }
      }),
      { numRuns: 500 },
    )
  })
})
