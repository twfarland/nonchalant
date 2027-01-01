// A process body is never part of whatever reader spawned or looked it up,
// and disposal answers every call at once, whatever the body is doing.

import { describe, it, expect } from 'vitest'
import { spawn, effect, flush, registry, define } from '../src/index.ts'
import { source } from '../src/graph.ts'
import type { Call, Self } from '../src/index.ts'

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('spawning from inside an effect', () => {
  it('leaves the body’s reads out of the effect’s dependencies', () => {
    const other = source({ n: 1 })
    let runs = 0
    effect(() => {
      runs++
      if (runs === 1)
        spawn(async function* (self: Self<never>) {
          yield other().n
          for await (const _ of self) void _
        }, undefined)
    })
    other.publish({ n: 2 })
    flush()
    expect(runs).toBe(1)
  })

  it('leaves the effects the body creates owned by no one, so the caller re-running keeps them', async () => {
    const trigger = source({ n: 0 })
    const inner = source({ n: 0 })
    let innerRuns = 0
    effect(() => {
      void trigger().n
      if (innerRuns === 0)
        spawn(async function* (self: Self<never>) {
          effect(() => {
            void inner().n
            innerRuns++
          })
          yield 0
          for await (const _ of self) void _
        }, undefined)
    })
    trigger.publish({ n: 1 })
    flush()
    inner.publish({ n: 1 })
    flush()
    expect(innerRuns).toBe(2)
  })

  it('looks a registry entry up from an effect without the entry’s body tracking into it', async () => {
    const other = source({ n: 1 })
    const reg = registry({
      counter: define(async function* (self: Self<never>) {
        yield other().n
        for await (const _ of self) void _
      }),
    })
    let runs = 0
    effect(() => {
      runs++
      reg.lookup('counter', undefined)
    })
    other.publish({ n: 2 })
    flush()
    expect(runs).toBe(1)
  })
})

describe('disposing a process holding a call it took', () => {
  type Msg = Call<{ type: 'get' }, number>

  it('lets the body answer while it unwinds', async () => {
    let release: () => void = () => {}
    const p = spawn(async function* (self: Self<Msg>) {
      for await (const msg of self) {
        await new Promise<void>((r) => (release = r))
        msg.reply(7)
      }
    }, undefined, { initial: 0 })
    const answer = p.call({ type: 'get' })
    await tick()
    p[Symbol.dispose]()
    release()
    expect(await answer).toBe(7)
  })

  it('rejects the call once a body that honours its signal unwinds without answering', async () => {
    const p = spawn(async function* (self: Self<Msg>) {
      for await (const _msg of self) {
        void _msg
        await new Promise((_, reject) => self.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      }
    }, undefined, { initial: 0 })
    const outcome = p.call({ type: 'get' }).then(() => 'resolved', (e: Error) => e.message)
    await tick()
    p[Symbol.dispose]()
    expect(await outcome).toBe('nonchalant: process disposed')
  })
})

describe('a call abandoned through its signal', () => {
  type Msg = Call<{ type: 'get' }, number>
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  it('rejects with the signal’s reason, and the body’s later reply goes nowhere', async () => {
    let answer: (() => void) | undefined
    const p = spawn(async function* (self: Self<Msg>) {
      for await (const msg of self) answer = () => msg.reply(1)
    }, undefined, { initial: 0 })
    const ctl = new AbortController()
    const outcome = p.call({ type: 'get' }, { signal: ctl.signal }).then(() => 'resolved', (e: Error) => e.message)
    await tick()
    ctl.abort(new Error('caller gone'))
    expect(await outcome).toBe('caller gone')
    answer?.()
    p[Symbol.dispose]()
  })

  it('rejects at once when the signal is already aborted, and the message is never sent', async () => {
    let taken = 0
    const p = spawn(async function* (self: Self<Msg>) {
      for await (const _msg of self) taken++
    }, undefined, { initial: 0 })
    const outcome = p.call({ type: 'get' }, { signal: AbortSignal.abort(new Error('late')) }).then(() => 'resolved', (e: Error) => e.message)
    expect(await outcome).toBe('late')
    await tick()
    expect(taken).toBe(0)
    p[Symbol.dispose]()
  })

  it('stops holding the process busy, so an idle registry entry is evicted once its unanswered call is abandoned', async () => {
    const log: string[] = []
    const reg = registry({
      silent: define(async function* (self: Self<Msg>) {
        try {
          yield 0
          for await (const _msg of self) void _msg // never answers
        } finally {
          log.push('disposed')
        }
      }, { evict: 20 }),
    })
    const ctl = new AbortController()
    void reg.lookup('silent', undefined).call({ type: 'get' }, { signal: ctl.signal }).catch(() => {})
    await sleep(60)
    expect(log).toEqual([]) // the unanswered call holds it
    ctl.abort(new Error('caller gone'))
    await sleep(60)
    expect(log).toEqual(['disposed'])
  })
})
