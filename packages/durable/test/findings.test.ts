// Counterexamples the model in spec/durable.qnt found, each reproduced against
// the real wrapper. The model invariant each one broke is named in its
// describe; spec/README.md has the traces in words.

import { describe, it, expect, vi } from 'vitest'
import { define, registry, spawn } from '@nonchalant/core'
import type { Call, Cast } from '@nonchalant/core'
import { durable, memoryStore, type DurableProc, type Store } from '../src/index.ts'
import { settle } from './rig.ts'

type Ask = Call<{ type: 'ask'; callId: string }, string>
type Work = Cast<{ type: 'work' }>

/** Settles to the call's outcome, or 'pending' if it has none after the event loop has run dry. */
const outcome = async (p: Promise<string>): Promise<string> => {
  let seen = 'pending'
  p.then((v) => (seen = `answered ${v}`), (e: unknown) => (seen = `rejected ${String(e)}`))
  await settle(60)
  return seen
}

describe('replyAfterCommit, answerStable: a handler that replies twice', () => {
  const twice: DurableProc<number, Ask, void> = async function* (self, _args, d) {
    let n = d.seed
    yield n
    for await (const msg of self) {
      msg.reply('first')
      msg.reply('second')
      n++
      yield n
    }
  }

  it('records the answer the caller was told, so a retry hears the same one', async () => {
    const store = memoryStore()
    const p = spawn(durable(twice, { store, key: (): string => 'k', seed: 0 }), undefined)
    expect(await p.call({ type: 'ask', callId: 'c1' })).toBe('first')
    await settle()
    expect(await store.result('k', 'c1')).toBe('first')
    expect(await p.call({ type: 'ask', callId: 'c1' })).toBe('first')
    expect(p()).toBe(1)
    p[Symbol.dispose]()
  })
})

describe('replyAfterCommit: a call dead-lettered after it replied', () => {
  const replyThenThrow: DurableProc<number, Ask, void> = async function* (self) {
    yield 0
    for await (const msg of self) {
      msg.reply('told')
      throw new Error('boom')
    }
  }

  it('is not told an answer that nothing recorded', async () => {
    const store = memoryStore()
    const p = spawn(durable(replyThenThrow, { store, key: (): string => 'k', seed: 0, maxAttempts: 1 }), undefined)
    expect(await outcome(p.call({ type: 'ask', callId: 'c1' }))).toBe('rejected Error: boom')
    expect(await store.result('k', 'c1')).toBe(undefined)
    expect(store.dead('k')).toStrictEqual([{ seq: 1, msg: { type: 'ask', callId: 'c1' }, callId: 'c1', error: 'Error: boom' }])
    p[Symbol.dispose]()
  })
})

describe('noIdleWaiter: latest() passing over a call', () => {
  let release = (): void => {}
  const none: string[] = []
  const newest: DurableProc<string[], Work | Ask, void> = async function* (self, _args, d) {
    let s = d.seed
    yield s
    for await (const msg of self.latest()) {
      switch (msg.type) {
        case 'work':
          await d.step('slow', () => new Promise<number>((resolve) => (release = () => resolve(0))))
          s = [...s, 'work']
          break
        case 'ask':
          msg.reply('answered')
          s = [...s, 'ask']
          break
      }
      yield s
    }
  }

  it('rejects its caller once the skip commits, and a retry under the same id is handled', async () => {
    const store = memoryStore()
    const p = spawn(durable(newest, { store, key: (): string => 'k', seed: none }), undefined)
    await settle()
    p.cast({ type: 'work' }) // taken at once; the rest queue behind its step
    const skipped = p.call({ type: 'ask', callId: 'c1' })
    p.cast({ type: 'work' })
    await settle()
    release()
    await settle()
    release()

    expect(await outcome(skipped)).toBe('rejected Error: nonchalant/durable: call dropped — latest() passed over it')
    expect(await store.load('k').then((l) => l.cursor)).toBe(3)
    p[Symbol.dispose]()

    const back = spawn(durable(newest, { store, key: (): string => 'k', seed: none }), undefined)
    expect(await back.call({ type: 'ask', callId: 'c1' })).toBe('answered')
    await settle()
    expect(back()).toStrictEqual(['work', 'work', 'ask'])
    back[Symbol.dispose]()
  })
})

describe('fencedEnds: a superseded activation whose handler throws', () => {
  let fail = (): void => {}
  const flaky: DurableProc<number, Work, void> = async function* (self, _args, d) {
    yield d.seed
    for await (const _msg of self) {
      await d.step('effect', () => new Promise<number>((_, reject) => (fail = () => reject(new Error('gateway down')))))
    }
  }

  it('ends without crashing, so its supervisor does not restart it into a fight', async () => {
    const inner = memoryStore()
    let loads = 0
    const store: Store = { ...inner, load: (key) => (loads++, inner.load(key)) }
    const p = spawn(durable(flaky, { store, key: (): string => 'k', seed: 0, maxAttempts: 3 }), undefined, { restart: 'on-crash', maxRestarts: 3 })
    p.cast({ type: 'work' })
    await settle()
    const later = await inner.load('k') // another host claims the key mid-message
    fail()
    await settle()

    expect(p.error).toBeUndefined()
    expect(loads).toBe(1) // no restart came back to claim the key again
    expect(await inner.steps('k', 1)).toStrictEqual([]) // and the refused attempt wrote nothing
    expect((await inner.load('k')).epoch).toBe(later.epoch + 1)
    p[Symbol.dispose]()
  })

  for (const maxAttempts of [3, undefined]) {
    it(`does not crash when the refusal it met first was an append; it claims the key back once, for the cast (maxAttempts ${maxAttempts})`, async () => {
      const inner = memoryStore()
      let loads = 0
      const store: Store = { ...inner, load: (key) => (loads++, inner.load(key)) }
      const opts = maxAttempts === undefined ? {} : { maxAttempts }
      const p = spawn(durable(flaky, { store, key: (): string => 'k', seed: 0, ...opts }), undefined, { restart: 'on-crash', maxRestarts: 3 })
      p.cast({ type: 'work' })
      await settle()
      await inner.load('k')
      p.cast({ type: 'work' }) // its append is refused while the first message is still in flight
      await settle()
      fail()
      await settle()

      expect(p.error).toBeUndefined()
      expect(loads).toBe(2) // one reclaim, no supervisor restarts
      expect(await inner.pending('k', 0)).toHaveLength(2) // the refused cast is journaled behind the first
      p[Symbol.dispose]()
    })
  }
})

describe('localExactlyOnce (durable_tx.qnt): a write to the store’s own database from a plain step', () => {
  type Pay = Cast<{ type: 'pay'; id: string }>
  // the "database": a plain step cannot write it in the transaction that records the step
  const applied = new Map<string, number>()
  let parked: (() => void) | undefined
  const viaStep: DurableProc<number, Pay, { park: boolean }> = async function* (self, { park }, d) {
    let n = d.seed
    yield n
    for await (const msg of self) {
      if (park) await new Promise<void>((resolve) => (parked = resolve))
      await d.step('pay', () => (applied.set(msg.id, (applied.get(msg.id) ?? 0) + 1), 0))
      n++
      yield n
    }
  }

  it('is applied twice when the host dies between the write and its record', async () => {
    applied.clear()
    const inner = memoryStore()
    let died = false
    const store: Store = {
      ...inner,
      putStep: (...a) => {
        if (died) return inner.putStep(...a)
        died = true
        return Promise.reject(new Error('host died'))
      },
    }
    const first = spawn(durable(viaStep, { store, key: (): string => 'k', seed: 0 }), { park: false })
    first.cast({ type: 'pay', id: 'p1' })
    await settle()
    const second = spawn(durable(viaStep, { store, key: (): string => 'k', seed: 0 }), { park: false })
    await settle()
    expect(applied.get('p1')).toBe(2) // d.local in the same place writes once (local.test.ts)
    expect(second()).toBe(1)
    first[Symbol.dispose]()
    second[Symbol.dispose]()
  })

  it('is applied twice when a later activation supersedes one about to write (the shortest trace)', async () => {
    applied.clear()
    const store = memoryStore()
    const a = spawn(durable(viaStep, { store, key: (): string => 'k', seed: 0 }), { park: true })
    a.cast({ type: 'pay', id: 'p1' })
    await settle()
    const release = parked!
    const b = spawn(durable(viaStep, { store, key: (): string => 'k', seed: 0 }), { park: false }) // claims the key and replays p1
    await settle()
    release() // the superseded activation still runs the step it was about to run
    await settle()
    expect(applied.get('p1')).toBe(2)
    expect(a.error).toBeUndefined() // its record was refused, and it ended as fenced
    expect(b()).toBe(1)
    a[Symbol.dispose]()
    b[Symbol.dispose]()
  })
})

describe('startedNeverSkipped: latest() after a restart', () => {
  type Job = Cast<{ type: 'job'; id: string }>
  const charged: string[] = []
  const shipped: string[] = []
  let parked = false
  const none: string[] = []
  const newest: DurableProc<string[], Job, { park: boolean; plain?: boolean }> = async function* (self, { park, plain }, d) {
    let s = d.seed
    yield s
    for await (const msg of plain === true ? self : self.latest()) {
      await d.step('charge', () => (charged.push(msg.id), 0))
      if (park) {
        parked = true
        await new Promise(() => {}) // the host dies here, charged and not shipped
      }
      await d.step('ship', () => (shipped.push(msg.id), 0))
      s = [...s, msg.id]
      yield s
    }
  }

  it('finishes the message an earlier activation started instead of passing over it', async () => {
    const store = memoryStore()
    const first = spawn(durable(newest, { store, key: (): string => 'k', seed: none }), { park: true })
    first.cast({ type: 'job', id: 'j1' })
    await settle()
    first.cast({ type: 'job', id: 'j2' }) // queued behind the one in flight
    await settle()
    expect(parked).toBe(true)
    first[Symbol.dispose]()

    const second = spawn(durable(newest, { store, key: (): string => 'k', seed: none }), { park: false })
    await settle()
    expect(second()).toStrictEqual(['j1', 'j2'])
    expect(charged).toStrictEqual(['j1', 'j2'])
    expect(shipped).toStrictEqual(['j1', 'j2'])
    second[Symbol.dispose]()
  })

  it('finishes the oldest started message first when two were started, one by latest() and one by a plain reader', async () => {
    charged.length = 0
    shipped.length = 0
    const store = memoryStore()
    const { epoch } = await store.load('k')
    await store.append('k', epoch, { type: 'job', id: 'j1' })
    await store.append('k', epoch, { type: 'job', id: 'j2' })
    const run = durable(newest, { store, key: (): string => 'k', seed: none })
    const byLatest = spawn(run, { park: true }) // takes j2, charges it, dies
    await settle()
    byLatest[Symbol.dispose]()
    const byPlain = spawn(run, { park: true, plain: true }) // takes j1, charges it, dies
    await settle()
    byPlain[Symbol.dispose]()

    const last = spawn(run, { park: false })
    await settle()
    expect(last()).toStrictEqual(['j1', 'j2'])
    expect(charged).toStrictEqual(['j2', 'j1'])
    expect(shipped).toStrictEqual(['j1', 'j2'])
    last[Symbol.dispose]()
  })
})

describe('no lost casts: an append the store refuses', () => {
  type Add = Cast<{ type: 'add'; n: number }>
  const sum: DurableProc<number[], Add, void> = async function* (self, _args, d) {
    let seen = d.seed
    yield seen
    for await (const msg of self) {
      seen = [...seen, msg.n]
      yield seen
    }
  }
  // the second append fails once, as a store that drops its connection would
  const flaky = (store: Store): Store => {
    let appends = 0
    return { ...store, append: (...a) => (++appends === 2 ? Promise.reject(new Error('store unavailable')) : store.append(...a)) }
  }

  it('hands the refused cast and every cast after it to the restarted instance, in order', async () => {
    const store = memoryStore()
    const p = spawn(durable(sum, { store: flaky(store), key: (): string => 'k', seed: [] }), undefined, { restart: 'on-crash', quiet: true })
    p.cast({ type: 'add', n: 1 })
    p.cast({ type: 'add', n: 2 })
    p.cast({ type: 'add', n: 3 })
    await settle(80)
    expect(p.error).toBeUndefined()
    expect(p()).toEqual([1, 2, 3])
    expect((await store.load('k')).snapshot).toEqual([1, 2, 3])
  })
})

describe('evictionKeepsCasts: a registry evicting an instance whose append is in flight', () => {
  type Add = Cast<{ type: 'add'; n: number }>
  const sum: DurableProc<number[], Add, void> = async function* (self, _args, d) {
    let seen = d.seed
    yield seen
    for await (const msg of self) {
      seen = [...seen, msg.n]
      yield seen
    }
  }

  it('keeps the instance until the cast is journaled, so the next lookup applies it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const inner = memoryStore()
      let open = (): void => {}
      const gate = new Promise<void>((resolve) => (open = resolve))
      let loads = 0
      const store: Store = {
        ...inner,
        load: (key) => (loads++, inner.load(key)),
        append: async (...a) => (await gate, inner.append(...a)),
      }
      const reg = registry({ sum: define(durable(sum, { store, key: (): string => 'k', seed: [] }), { evict: 100 }) })
      const first = reg.lookup('sum')
      await settle()
      first.cast({ type: 'add', n: 1 })
      await settle()
      vi.advanceTimersByTime(150) // past the idle window, with the append still waiting on the store
      await settle()
      const again = reg.lookup('sum')
      await settle()
      open()
      await settle()

      expect(again).toBe(first)
      expect(loads).toBe(1)
      expect(again()).toStrictEqual([1])
      expect((await inner.load('k')).snapshot).toStrictEqual([1])
      first[Symbol.dispose]()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('lostCasts: a cast a superseded activation could not journal', () => {
  const counter: DurableProc<number, Work, void> = async function* (self, _args, d) {
    let n = d.seed
    yield n
    for await (const _msg of self) yield ++n
  }

  it('is journaled by the instance claiming the key back, not handed to onLost', async () => {
    const store = memoryStore()
    const lost: [string, unknown][] = []
    const p = spawn(durable(counter, { store, key: (): string => 'k', seed: 0, onLost: (key, msg) => void lost.push([key, msg]) }), undefined)
    await settle()
    await store.load('k') // another host claims the key
    p.cast({ type: 'work' })
    await settle()
    expect(lost).toStrictEqual([])
    expect(p.error).toBeUndefined()
    expect(p()).toBe(1)
    expect(await store.pending('k', 0)).toStrictEqual([]) // journaled and acknowledged
    expect((await store.load('k')).snapshot).toBe(1)
    p[Symbol.dispose]()
  })

  it('goes to onLost once the instance has claimed the key back maxReclaims times', async () => {
    const inner = memoryStore()
    let loads = 0
    // another host always wins the race for the key just before each cast lands
    const store: Store = {
      ...inner,
      load: (key) => (loads++, inner.load(key)),
      append: async (key, epoch, msg, callId, wakeAt) => {
        await inner.load(key)
        return inner.append(key, epoch, msg, callId, wakeAt)
      },
    }
    const lost: [string, unknown][] = []
    const p = spawn(durable(counter, { store, key: (): string => 'k', seed: 0, onLost: (key, msg) => void lost.push([key, msg]) }), undefined)
    await settle()
    p.cast({ type: 'work' })
    await settle()
    expect(loads).toBe(4) // the first activation and three reclaims
    expect(lost).toStrictEqual([['k', { type: 'work' }]])
    expect(p.error).toBeUndefined()
    p[Symbol.dispose]()
  })

  it('with maxReclaims 0, is handed to onLost rather than dropped in silence', async () => {
    const store = memoryStore()
    const lost: [string, unknown][] = []
    const p = spawn(durable(counter, { store, key: (): string => 'k', seed: 0, maxReclaims: 0, onLost: (key, msg) => void lost.push([key, msg]) }), undefined)
    await settle()
    await store.load('k')
    p.cast({ type: 'work' })
    await settle()
    expect(lost).toStrictEqual([['k', { type: 'work' }]])
    expect(await store.pending('k', 0)).toStrictEqual([])
    p[Symbol.dispose]()
  })
})

describe('castAsCall: a call member cast to a durable process', () => {
  type Msg = Call<{ type: 'ask'; callId: string }, number> | Cast<{ type: 'bump' }>
  const asker: DurableProc<number, Msg, void> = async function* (self, _args, d) {
    let n = d.seed
    yield n
    for await (const msg of self) {
      switch (msg.type) {
        case 'ask':
          msg.reply(n)
          break
        case 'bump':
          n++
          break
      }
      yield n
    }
  }

  it('finds an inert reply when first delivered and on replay, so it is handled rather than poisoning the key', async () => {
    const store = memoryStore()
    const open = () => spawn(durable(asker, { store, key: (): string => 'k', seed: 0, maxAttempts: 2 }), undefined)
    const p = open()
    const untyped = p.cast as unknown as (msg: { type: 'ask'; callId: string }) => void
    untyped({ type: 'ask', callId: 'c1' })
    p.cast({ type: 'bump' })
    await settle()
    expect(p.error).toBeUndefined()
    expect(p()).toBe(1)
    expect((await store.load('k')).cursor).toBe(2)
    expect(await store.result('k', 'c1')).toBeUndefined() // a cast's inert reply records nothing
    p[Symbol.dispose]()
  })
})
