// The edges of a wire session: what a hostile or merely buggy client can do to
// a shared process (screening, callId namespacing, lookup rate), and what a
// client sees at the ends of a process's life (done, raise, dispose,
// disconnect).

import { describe, it, expect, vi } from 'vitest'
import { define, onProcessError, registry } from '@nonchalant/core'
import type { Call, Cast, Definition, Json, Proc } from '@nonchalant/core'
import { connect, WireError } from '../src/client.ts'
import { expose, type Exposable, type ExposeOpts } from '../src/host.ts'
import { decodeClient, decodeHost, encode, type ClientMsg, type HostMsg } from '../src/protocol.ts'
import { memoryPair, type Transport, type TransportHandlers } from '../src/transport.ts'
import { broadcastChannelTransport } from '../src/transports.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await tick()
  if (!cond()) throw new Error('condition never became true')
}

// ---------- a room that trusts its messages, as most reducers do ----------

type Line = { from: string; text: string }
type RoomMsg =
  | Cast<{ type: 'post'; from: string; text: string }>
  | Cast<{ type: 'close' }>
  | Call<{ type: 'count' }, number>
  | Call<{ type: 'receipt'; callId: string }, string>
  | Call<{ type: 'nothing' }, undefined>

const room: Proc<{ lines: Line[] }, RoomMsg, void> = async function* (self) {
  let lines: Line[] = []
  yield { lines }
  for await (const msg of self) {
    switch (msg.type) {
      case 'post':
        lines = [...lines, { from: msg.from, text: msg.text.trim() }] // throws on a non-string text
        break
      case 'close':
        return
      case 'count':
        msg.reply(lines.length)
        continue
      case 'receipt':
        msg.reply(msg.callId)
        continue
      case 'nothing':
        msg.reply(undefined)
        continue
    }
    yield { lines }
  }
}

type Rooms = { room: Definition<{ lines: Line[] }, RoomMsg, void> }

const setup = (gate?: (reg: Exposable) => Exposable, opts?: ExposeOpts) => {
  const link = memoryPair()
  const reg = registry({ room: define(room) })
  const stop = expose(gate === undefined ? reg : gate(reg), link.host, opts)
  const conn = connect<Rooms>(link.client)
  const teardown = (): void => {
    conn.close()
    stop()
    reg.evict('room')
  }
  return { link, reg, conn, teardown }
}

/** A raw client end: sends encoded frames and records every host message. */
const rawClient = (t: Transport) => {
  const received: HostMsg[] = []
  const unsubscribe = t.subscribe({
    message: (data) => {
      const m = decodeHost(data)
      if (m !== null) received.push(m)
    },
  })
  return { received, send: (frame: unknown) => t.send(JSON.stringify(frame)), unsubscribe }
}

// ---------- the host screens what it delivers ----------

describe('message screening', () => {
  it('a message that is not an object with a string type never reaches the process', async () => {
    const link = memoryPair()
    const reg = registry({ room: define(room) })
    const stop = expose(reg, link.host)
    const client = rawClient(link.client)
    const host = reg.lookup('room')

    client.send({ op: 'lookup', ref: 'r1', name: 'room', v: 3 })
    await until(() => client.received.length === 1)
    for (const msg of [null, 5, 'post', [{ type: 'close' }], { kind: 'close' }, { type: 7 }])
      client.send({ op: 'cast', ref: 'r1', msg })
    client.send({ op: 'cast', ref: 'r1' })
    client.send({ op: 'call', ref: 'r1', id: 1, msg: null })
    client.send({ op: 'call', ref: 'r1', id: 2 })
    await link.settle()
    await tick()

    expect(client.received.slice(1)).toStrictEqual([
      { op: 'raise', ref: 'r1', error: { message: 'invalid message: expected an object with a string type', id: 1 } },
      { op: 'raise', ref: 'r1', error: { message: 'invalid message: expected an object with a string type', id: 2 } },
    ])
    expect(host.error).toBeUndefined()
    client.unsubscribe()
    stop()
    reg.evict('room')
  })

  it('admit refuses a malformed message so one client cannot crash a room everyone watches', async () => {
    const admit = (_name: string, msg: { type: string } & { [key: string]: Json }): Json | undefined =>
      msg.type !== 'post' || (typeof msg['text'] === 'string' && typeof msg['from'] === 'string') ? msg : undefined
    const reg = registry({ room: define(room) })
    const aliceLink = memoryPair()
    const malloryLink = memoryPair()
    const stops = [
      expose({ ...reg, admit }, aliceLink.host),
      expose({ ...reg, admit }, malloryLink.host),
    ]
    const alice = connect<Rooms>(aliceLink.client).lookup('room')
    await until(() => alice() !== undefined)

    const mallory = rawClient(malloryLink.client)
    mallory.send({ op: 'lookup', ref: 'm1', name: 'room', v: 3 })
    await until(() => mallory.received.length === 1)
    mallory.send({ op: 'cast', ref: 'm1', msg: { type: 'post', from: 'm', text: 5 } })
    mallory.send({ op: 'call', ref: 'm1', id: 1, msg: { type: 'post', from: 'm' } })
    await until(() => mallory.received.length === 2)
    expect(mallory.received[1]).toStrictEqual({ op: 'raise', ref: 'm1', error: { message: 'message refused', id: 1 } })

    alice.cast({ type: 'post', from: 'alice', text: 'hi' })
    await until(() => alice()?.lines.length === 1)
    expect(alice.stale).toBe(false)
    expect(reg.lookup('room').error).toBeUndefined()
    mallory.unsubscribe()
    for (const stop of stops) stop()
    reg.evict('room')
  })

  it('admit can replace a message: the server stamps the sender, whatever the client claims', async () => {
    const { conn, teardown } = setup((reg) => ({
      ...reg,
      admit: (_name, msg) => (msg.type === 'post' ? { ...msg, from: 'alice' } : msg),
    }))
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    r.cast({ type: 'post', from: 'the-ceo', text: 'wire the money' })
    await until(() => r()?.lines.length === 1)
    expect(r()?.lines).toStrictEqual([{ from: 'alice', text: 'wire the money' }])
    teardown()
  })

  it('a refused or throwing admit rejects that call only', async () => {
    const { conn, teardown } = setup((reg) => ({
      ...reg,
      admit: (_name, msg) => {
        if (msg.type === 'nothing') throw new Error('not for you')
        return msg.type === 'receipt' ? undefined : msg
      },
    }))
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    await expect(r.call({ type: 'receipt', callId: 'x' })).rejects.toThrow('message refused')
    await expect(r.call({ type: 'nothing' })).rejects.toThrow('message refused')
    await expect(r.call({ type: 'count' })).resolves.toBe(0)
    expect(r.stale).toBe(false)
    teardown()
  })

  it('a gateway process without call answers a call with a raise for that id', async () => {
    const link = memoryPair()
    const reg = registry({ room: define(room) })
    const stop = expose({
      lookup: () => {
        const p = reg.lookup('room')
        return { [Symbol.asyncIterator]: () => p[Symbol.asyncIterator](), get error() { return p.error } }
      },
    }, link.host)
    const client = rawClient(link.client)
    client.send({ op: 'lookup', ref: 'r1', name: 'room', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 9, msg: { type: 'count' } })
    await until(() => client.received.length === 2)
    expect(client.received[1]).toStrictEqual({ op: 'raise', ref: 'r1', error: { message: 'not callable', id: 9 } })
    client.unsubscribe()
    stop()
    reg.evict('room')
  })
})

// ---------- cast and call are not interchangeable ----------

type TallyMsg =
  | Cast<{ type: 'bump' }>
  | Call<{ type: 'read' }, number>

/** Counts every message it is handed, whichever way it came. */
const tally: Proc<{ seen: number }, TallyMsg, void> = async function* (self) {
  let seen = 0
  yield { seen }
  for await (const msg of self) {
    seen++
    switch (msg.type) {
      case 'bump':
        break
      case 'read':
        msg.reply(seen)
        break
    }
    yield { seen }
  }
}

const tallyHostWith = (opts?: ExposeOpts, gate: (reg: Exposable) => Exposable = (reg) => reg) => {
  const link = memoryPair()
  const reg = registry({ tally: define(tally) })
  const stop = expose(gate(reg), link.host, opts)
  const client = rawClient(link.client)
  const teardown = (): void => {
    client.unsubscribe()
    stop()
    reg.evict('tally')
  }
  return { link, reg, client, teardown }
}

const tallyHost = (gate?: (reg: Exposable) => Exposable) => tallyHostWith(undefined, gate)

describe('cast and call', () => {
  it('declared calls refuse a call member sent as a cast and raise for a cast member sent as a call', async () => {
    const { reg, link, client, teardown } = tallyHost((reg) => ({ ...reg, calls: { tally: ['read'] } }))
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'read' } })
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'bump' } })
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'bump' } })
    client.send({ op: 'call', ref: 'r1', id: 2, msg: { type: 'read' } })
    await link.settle()
    await until(() => client.received.length === 5)
    expect(client.received.slice(1).filter((m) => m.op !== 'yield')).toStrictEqual([
      { op: 'raise', ref: 'r1', error: { message: 'message refused: not a call', id: 1 } },
      { op: 'reply', ref: 'r1', id: 2, value: 2 },
    ])
    expect(reg.lookup('tally')()).toStrictEqual({ seen: 2 })
    teardown()
  })

  it('with no declaration, a call member sent as a cast finds an inert reply instead of crashing the process', async () => {
    const { reg, link, client, teardown } = tallyHost()
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'read' } })
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'read' } })
    await link.settle()
    await until(() => client.received.some((m) => m.op === 'reply'))
    expect(client.received.filter((m) => m.op === 'reply' || m.op === 'raise')).toStrictEqual([{ op: 'reply', ref: 'r1', id: 1, value: 2 }])
    expect(reg.lookup('tally').error).toBeUndefined()
    teardown()
  })

  it('a cast member sent as a call is abandoned when the client lets the ref go, so it no longer holds the process', async () => {
    const log: string[] = []
    const watched: Proc<{ seen: number }, TallyMsg, void> = async function* (self, args) {
      try {
        yield* tally(self, args)
      } finally {
        log.push('disposed')
      }
    }
    const link = memoryPair()
    const reg = registry({ tally: define(watched, { evict: 20 }) })
    const stop = expose(reg, link.host)
    const client = rawClient(link.client)
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'bump' } }) // bump never replies
    await link.settle()
    client.send({ op: 'exit', ref: 'r1' })
    await link.settle()
    await new Promise((r) => setTimeout(r, 60))
    expect(log).toEqual(['disposed'])
    client.unsubscribe()
    stop()
  })

  it('a cast member sent as a call to a name with no declaration raises at callTimeout; the cast still applies', async () => {
    const { link, client, teardown } = tallyHostWith({ callTimeout: 20 })
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'bump' } }) // bump never replies
    await link.settle()
    await until(() => client.received.some((m) => m.op === 'raise'))
    expect(client.received.filter((m) => m.op === 'raise')).toStrictEqual([{ op: 'raise', ref: 'r1', error: { message: 'call timed out', id: 1 } }])
    client.send({ op: 'call', ref: 'r1', id: 2, msg: { type: 'read' } })
    await until(() => client.received.some((m) => m.op === 'reply'))
    expect(client.received.find((m) => m.op === 'reply')).toStrictEqual({ op: 'reply', ref: 'r1', id: 2, value: 2 }) // the bump and the read
    teardown()
  })

  it('declarations cover only the names they list, and an inherited key declares nothing', async () => {
    const { link, client, teardown } = tallyHost((reg) => ({ ...reg, calls: { other: ['bump'] } }))
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'read' } })
    await link.settle()
    await until(() => client.received.some((m) => m.op === 'reply'))
    expect(client.received.find((m) => m.op === 'reply')).toStrictEqual({ op: 'reply', ref: 'r1', id: 1, value: 1 })
    teardown()
  })

  it('admit is told whether a message came as a cast or a call', async () => {
    const ops: string[] = []
    const { link, client, teardown } = tallyHost((reg) => ({
      ...reg,
      admit: (_name, msg, how) => {
        ops.push(`${how.op} ${msg.type}`)
        return how.op === 'call' && msg.type === 'bump' ? undefined : msg
      },
    }))
    client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'bump' } })
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'bump' } })
    await link.settle()
    await until(() => client.received.some((m) => m.op === 'raise'))
    expect(ops).toStrictEqual(['cast bump', 'call bump'])
    expect(client.received.find((m) => m.op === 'raise')).toStrictEqual({ op: 'raise', ref: 'r1', error: { message: 'message refused', id: 1 } })
    teardown()
  })
})

// ---------- replies the wire cannot carry ----------

type OddMsg =
  | Call<{ type: 'big' }, bigint>
  | Call<{ type: 'loop' }, object>
  | Call<{ type: 'fine' }, number>

const odd: Proc<number, OddMsg, void> = async function* (self) {
  yield 0
  for await (const msg of self) {
    switch (msg.type) {
      case 'big':
        msg.reply(10n)
        break
      case 'loop': {
        const o: { self?: object } = {}
        o.self = o
        msg.reply(o)
        break
      }
      case 'fine':
        msg.reply(1)
        break
    }
  }
}

describe('replies that are not JSON', () => {
  it('reject that call with a raise for its id, and the session keeps serving', async () => {
    const link = memoryPair()
    const reg = registry({ odd: define(odd) })
    const stop = expose(reg, link.host)
    const r = connect<{ odd: Definition<number, OddMsg, void> }>(link.client).lookup('odd')
    await until(() => r() !== undefined)
    await expect(r.call({ type: 'big' })).rejects.toThrow(/BigInt/)
    await expect(r.call({ type: 'loop' })).rejects.toThrow(/circular/)
    await expect(r.call({ type: 'fine' })).resolves.toBe(1)
    expect(r.stale).toBe(false)
    ;(r as unknown as Disposable)[Symbol.dispose]()
    stop()
    reg.evict('odd')
  })
})

// ---------- callIds are namespaced by principal ----------

describe('principal namespacing', () => {
  it('a client-chosen callId reaches the process inside its principal namespace', async () => {
    const alice = setup((reg) => ({ ...reg, principal: 'alice' }))
    const r = alice.conn.lookup('room')
    await until(() => r() !== undefined)
    await expect(r.call({ type: 'receipt', callId: 'order-7' })).resolves.toBe('["alice","order-7"]')
    alice.teardown()
  })

  it('two principals reusing one callId reach two different ids', async () => {
    const reg = registry({ room: define(room) })
    const ids: string[] = []
    for (const principal of ['alice', 'mallory']) {
      const link = memoryPair()
      const stop = expose({ ...reg, principal }, link.host)
      const conn = connect<Rooms>(link.client)
      const r = conn.lookup('room')
      await until(() => r() !== undefined)
      ids.push(await r.call({ type: 'receipt', callId: 'order-7' }))
      conn.close()
      stop()
    }
    expect(ids).toStrictEqual(['["alice","order-7"]', '["mallory","order-7"]'])
    reg.evict('room')
  })

  it('the namespace is injective: principal and id cannot be recombined into a collision', async () => {
    const reg = registry({ room: define(room) })
    const ids: string[] = []
    for (const [principal, callId] of [['a:b', 'c'], ['a', 'b:c']] as const) {
      const link = memoryPair()
      const stop = expose({ ...reg, principal }, link.host)
      const conn = connect<Rooms>(link.client)
      const r = conn.lookup('room')
      await until(() => r() !== undefined)
      ids.push(await r.call({ type: 'receipt', callId }))
      conn.close()
      stop()
    }
    expect(ids[0]).not.toBe(ids[1])
    reg.evict('room')
  })

  it('without a principal, callIds pass through untouched', async () => {
    const { conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    await expect(r.call({ type: 'receipt', callId: 'order-7' })).resolves.toBe('order-7')
    teardown()
  })
})

// ---------- lookup rate ----------

// ---------- what one connection may send ----------

type LatchMsg =
  | Call<{ type: 'wait' }, number>
  | Cast<{ type: 'open' }>

/** Holds every wait until an open, then answers each with how many were waiting. */
const latch: Proc<number, LatchMsg, void> = async function* (self) {
  let waiting: ((n: number) => void)[] = []
  yield 0
  for await (const msg of self) {
    switch (msg.type) {
      case 'wait':
        waiting = [...waiting, msg.reply]
        continue
      case 'open':
        for (const reply of waiting) reply(waiting.length)
        waiting = []
        continue
    }
  }
}

describe('message limits', () => {
  it('refuses nonsense limits: a fractional or negative call cap, a rate that could never limit', () => {
    const reg = registry({ latch: define(latch) })
    const link = memoryPair()
    for (const maxCalls of [-1, 1.5, Number.NaN]) expect(() => expose(reg, link.host, { maxCalls })).toThrow(/maxCalls/)
    for (const messageRate of [{ max: 2, perMs: 0 }, { max: 1.5, perMs: 10 }, { max: 1, perMs: 10, burst: -1 }])
      expect(() => expose(reg, link.host, { messageRate })).toThrow(/messageRate/)
  })

  it('refuses a call timeout that is not a positive duration a timer can hold', () => {
    const reg = registry({ latch: define(latch) })
    const link = memoryPair()
    for (const callTimeout of [0, -1, Number.NaN, 2 ** 31]) expect(() => expose(reg, link.host, { callTimeout })).toThrow(/callTimeout/)
    expose(reg, link.host, { callTimeout: Infinity })()
  })

  it('a call unanswered past callTimeout raises with its id, frees its slot, and a late answer is never sent', async () => {
    const link = memoryPair()
    const reg = registry({ latch: define(latch) })
    const stop = expose(reg, link.host, { maxCalls: 1, callTimeout: 20 })
    const client = rawClient(link.client)
    client.send({ op: 'lookup', ref: 'r1', name: 'latch', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'wait' } })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(client.received.slice(1)).toStrictEqual([{ op: 'raise', ref: 'r1', error: { message: 'call timed out', id: 1 } }])

    client.send({ op: 'call', ref: 'r1', id: 2, msg: { type: 'wait' } }) // the timed-out call's slot is free
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'open' } })
    await until(() => client.received.length === 3)
    await link.settle()
    await tick()
    expect(client.received.slice(2)).toStrictEqual([{ op: 'reply', ref: 'r1', id: 2, value: 2 }]) // id 1's late answer is dropped
    client.unsubscribe()
    stop()
    reg.evict('latch')
  })

  it('a call answered in time clears its timer: no raise follows the reply', async () => {
    const link = memoryPair()
    const reg = registry({ latch: define(latch) })
    const stop = expose(reg, link.host, { callTimeout: 30 })
    const client = rawClient(link.client)
    client.send({ op: 'lookup', ref: 'r1', name: 'latch', v: 3 })
    await until(() => client.received.length === 1)
    client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'wait' } })
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'open' } })
    await until(() => client.received.length === 2)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(client.received.slice(1)).toStrictEqual([{ op: 'reply', ref: 'r1', id: 1, value: 1 }])
    client.unsubscribe()
    stop()
    reg.evict('latch')
  })

  it('a call past maxCalls in flight raises with its id; answered calls free their slots', async () => {
    const link = memoryPair()
    const reg = registry({ latch: define(latch) })
    const stop = expose(reg, link.host, { maxCalls: 2 })
    const client = rawClient(link.client)
    client.send({ op: 'lookup', ref: 'r1', name: 'latch', v: 3 })
    await until(() => client.received.length === 1)
    for (const id of [1, 2, 3]) client.send({ op: 'call', ref: 'r1', id, msg: { type: 'wait' } })
    await until(() => client.received.length === 2)
    expect(client.received[1]).toStrictEqual({ op: 'raise', ref: 'r1', error: { message: 'call limit reached', id: 3 } })

    client.send({ op: 'cast', ref: 'r1', msg: { type: 'open' } })
    await until(() => client.received.length === 4)
    expect(client.received.slice(2)).toStrictEqual([
      { op: 'reply', ref: 'r1', id: 1, value: 2 },
      { op: 'reply', ref: 'r1', id: 2, value: 2 },
    ])
    for (const id of [4, 5]) client.send({ op: 'call', ref: 'r1', id, msg: { type: 'wait' } })
    await link.settle()
    await tick()
    expect(client.received).toHaveLength(4) // both fit again
    client.send({ op: 'cast', ref: 'r1', msg: { type: 'open' } })
    await until(() => client.received.length === 6)
    client.unsubscribe()
    stop()
    reg.evict('latch')
  })

  it('messageRate drops a cast and raises for a call once its bucket is empty, and refills with time', async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const { reg, link, client, teardown } = tallyHostWith({ messageRate: { max: 2, perMs: 1_000 } })
      client.send({ op: 'lookup', ref: 'r1', name: 'tally', v: 3 })
      await until(() => client.received.length === 1)
      for (let i = 0; i < 3; i++) client.send({ op: 'cast', ref: 'r1', msg: { type: 'bump' } })
      client.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'read' } })
      await link.settle()
      await until(() => client.received.some((m) => m.op === 'raise'))
      expect(client.received.find((m) => m.op === 'raise')).toStrictEqual({
        op: 'raise', ref: 'r1', error: { message: 'message rate exceeded', id: 1 },
      })
      await until(() => reg.lookup('tally')()?.seen === 2)
      await tick()
      expect(reg.lookup('tally')()).toStrictEqual({ seen: 2 })

      now += 500
      client.send({ op: 'call', ref: 'r1', id: 2, msg: { type: 'read' } })
      await until(() => client.received.some((m) => m.op === 'reply'))
      expect(client.received.find((m) => m.op === 'reply')).toStrictEqual({ op: 'reply', ref: 'r1', id: 2, value: 3 })
      teardown()
    } finally {
      clock.mockRestore()
    }
  })
})

type NumberedMsg = Cast<{ type: 'noop' }>
const numbered: Proc<{ n: number }, NumberedMsg, { n: number }> = async function* (self, { n }) {
  yield { n }
  for await (const _ of self) continue
}
type Numbered = { numbered: Definition<{ n: number }, NumberedMsg, { n: number }> }

describe('retrying refused lookups', () => {
  it('refs a rate limit refused catch up by backoff, on first load and after a reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const link = memoryPair()
      const reg = registry({ numbered: define(numbered) })
      const stop = expose(reg, link.host, { lookupRate: { max: 1, perMs: 1_000 } })
      const lookups: string[] = []
      const conn = connect<Numbered>({
        send: (data) => {
          if (decodeClient(data)?.op === 'lookup') lookups.push(decodeClient(data)!.ref)
          link.client.send(data)
        },
        subscribe: (h) => link.client.subscribe(h),
      }, { lookupRetry: 100 })
      const refs = [1, 2, 3, 4].map((n) => conn.lookup('numbered', { n }))
      const fresh = (): boolean => refs.every((r, i) => r()?.n === i + 1 && !r.stale)

      await vi.advanceTimersByTimeAsync(0)
      expect(refs.filter((r) => r() !== undefined)).toHaveLength(1) // the burst is one token
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fresh()).toBe(true)

      link.disconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(refs.every((r) => r.stale)).toBe(true)
      link.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(refs.filter((r) => !r.stale)).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fresh()).toBe(true)

      const settled = lookups.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(lookups).toHaveLength(settled) // nothing retries once every ref is watched
      conn.close()
      stop()
      reg.evict('numbered')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refusal that is not retryable waits for a reconnect, as before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const link = memoryPair()
      const reg = registry({ numbered: define(numbered) })
      const stop = expose(reg, link.host, { maxWatches: 1 })
      const lookups: string[] = []
      const conn = connect<Numbered>({
        send: (data) => {
          if (decodeClient(data)?.op === 'lookup') lookups.push(decodeClient(data)!.ref)
          link.client.send(data)
        },
        subscribe: (h) => link.client.subscribe(h),
      }, { lookupRetry: 100 })
      conn.lookup('numbered', { n: 1 })
      const second = conn.lookup('numbered', { n: 2 })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(lookups).toHaveLength(2)
      expect(second()).toBeUndefined()
      conn.close()
      stop()
      reg.evict('numbered')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a lookupRetry that is negative or not finite', () => {
    const link = memoryPair()
    for (const lookupRetry of [-1, Number.NaN, Infinity])
      expect(() => connect(link.client, { lookupRetry })).toThrow(/lookupRetry/)
  })

  it('disposing a ref cancels its pending retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const link = memoryPair()
      const reg = registry({ numbered: define(numbered) })
      const stop = expose(reg, link.host, { lookupRate: { max: 1, perMs: 1_000 } })
      const lookups: string[] = []
      const conn = connect<Numbered>({
        send: (data) => {
          if (decodeClient(data)?.op === 'lookup') lookups.push(decodeClient(data)!.ref)
          link.client.send(data)
        },
        subscribe: (h) => link.client.subscribe(h),
      }, { lookupRetry: 100 })
      conn.lookup('numbered', { n: 1 })
      const second = conn.lookup('numbered', { n: 2 })
      await vi.advanceTimersByTimeAsync(0)
      ;(second as unknown as Disposable)[Symbol.dispose]()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(lookups).toHaveLength(2)
      conn.close()
      stop()
      reg.evict('numbered')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('lookup rate', () => {
  it('refuses a rate that could never limit: zero window, NaN, or a negative burst', () => {
    const link = memoryPair()
    const reg = registry({ room: define(room) })
    for (const lookupRate of [
      { max: 2, perMs: 0 },
      { max: Number.NaN, perMs: 1_000 },
      { max: 2, perMs: 1_000, burst: -1 },
      { max: 1.5, perMs: 1_000 },
    ]) expect(() => expose(reg, link.host, { lookupRate })).toThrow(/lookupRate/)
  })

  it('a lookup with no token left raises; a full period refills max tokens', async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const link = memoryPair()
      const reg = registry({ room: define(room) })
      const stop = expose(reg, link.host, { lookupRate: { max: 2, perMs: 1_000 } })
      const client = rawClient(link.client)
      for (const ref of ['r1', 'r2', 'r3']) client.send({ op: 'lookup', ref, name: 'room', v: 3 })
      await until(() => client.received.length === 3)
      expect(client.received.map((m) => `${m.op} ${m.ref}`).sort()).toStrictEqual(['raise r3', 'yield r1', 'yield r2'])
      expect(client.received.find((m) => m.op === 'raise')).toStrictEqual({
        op: 'raise', ref: 'r3', error: { message: 'lookup rate exceeded', retry: true },
      })

      now += 1_000
      client.send({ op: 'lookup', ref: 'r4', name: 'room', v: 3 })
      await until(() => client.received.length === 4)
      expect(client.received[3]?.op).toBe('yield')
      client.unsubscribe()
      stop()
      reg.evict('room')
    } finally {
      clock.mockRestore()
    }
  })

  it('burst admits a page load beyond max at once, then tokens refill at max per perMs', async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const link = memoryPair()
      const reg = registry({ room: define(room) })
      const stop = expose(reg, link.host, { lookupRate: { max: 2, perMs: 1_000, burst: 5 } })
      const client = rawClient(link.client)
      const ops = async (refs: string[]): Promise<string[]> => {
        const from = client.received.length
        for (const ref of refs) client.send({ op: 'lookup', ref, name: 'room', v: 3 })
        await until(() => client.received.length === from + refs.length)
        return client.received.slice(from).map((m) => `${m.op} ${m.ref}`).sort()
      }

      expect(await ops(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])).toStrictEqual([
        'raise a6', 'yield a1', 'yield a2', 'yield a3', 'yield a4', 'yield a5',
      ])
      now += 500 // half a period: one token back
      expect(await ops(['b1', 'b2'])).toStrictEqual(['raise b2', 'yield b1'])
      now += 60_000 // a long idle refills only up to burst
      expect(await ops(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])).toStrictEqual([
        'raise c6', 'yield c1', 'yield c2', 'yield c3', 'yield c4', 'yield c5',
      ])
      client.unsubscribe()
      stop()
      reg.evict('room')
    } finally {
      clock.mockRestore()
    }
  })
})

// ---------- the client at the ends of a process's life ----------

describe('client lifecycle edges', () => {
  it('a call that replies with no value settles with undefined', async () => {
    const { conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    await expect(r.call({ type: 'nothing' })).resolves.toBeUndefined()
    teardown()
  })

  it('done ends the facade: calls reject, casts drop, and the next lookup starts afresh', async () => {
    const { conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    r.cast({ type: 'post', from: 'a', text: 'last words' })
    r.cast({ type: 'close' })
    await expect(r.call({ type: 'count' })).rejects.toThrow('process ended')
    await expect(r.call({ type: 'count' })).rejects.toThrow('process ended')
    expect(r()?.lines).toHaveLength(1) // the last value is kept
    r.cast({ type: 'post', from: 'a', text: 'into the void' })

    const again = conn.lookup('room')
    expect(again).not.toBe(r)
    await until(() => again() !== undefined)
    expect(again()?.lines).toStrictEqual([])
    await expect(again.call({ type: 'count' })).resolves.toBe(0)
    ;(r as unknown as Disposable)[Symbol.dispose]() // disposing the ended facade leaves the new one alone
    expect(conn.lookup('room')).toBe(again)
    teardown()
  })

  it('an open with no close before it rejects pending calls and looks every ref up again', async () => {
    const sent: ClientMsg[] = []
    let handlers: TransportHandlers | undefined
    const t: Transport = {
      send: (data) => sent.push(decodeClient(data)!),
      subscribe: (h) => {
        handlers = h
        return () => {}
      },
    }
    const conn = connect<Rooms>(t)
    const r = conn.lookup('room')
    handlers!.open!()
    const ref = sent[0]!.ref
    handlers!.message(encode({ op: 'yield', ref, patch: [['set', '', { lines: [] }]] }))
    await until(() => r() !== undefined)
    const pending = r.call({ type: 'count' })
    handlers!.open!()
    await expect(pending).rejects.toThrow('transport reopened')
    expect(sent.map((m) => m.op)).toStrictEqual(['lookup', 'call', 'lookup'])
    expect(sent[2]!.ref).toBe(ref)
    expect(r()).toStrictEqual({ lines: [] }) // the value is kept until the fresh snapshot replaces it
    handlers!.message(encode({ op: 'yield', ref, patch: [['set', '', { lines: [{ from: 'a', text: 'b' }] }]] }))
    await until(() => r()?.lines.length === 1)
    expect(r.stale).toBe(false)
    conn.close()
  })

  it('a done that overtakes a reopen\'s re-lookup is answered with exit, so the host is left watching nothing', async () => {
    const link = memoryPair({ manual: true })
    const reg = registry({ room: define(room) })
    const stop = expose(reg, link.host)
    let handlers: TransportHandlers | undefined
    const conn = connect<Rooms>({
      send: (data) => link.client.send(data),
      subscribe: (h) => {
        handlers = h
        return link.client.subscribe(h)
      },
    })
    await tick()
    const r = conn.lookup('room')
    link.deliver('host')
    await tick()
    link.deliver('client')
    await until(() => r() !== undefined)

    reg.lookup('room').cast({ type: 'close' })
    await until(() => link.inFlight('client').length === 1) // the done
    handlers!.open!() // the re-lookup goes out behind it
    link.deliver('host')
    await tick()
    link.deliver('client') // the done ends the facade; the client answers with exit
    await tick()
    expect(link.inFlight('host').map((d) => decodeClient(d)?.op)).toStrictEqual(['exit'])
    await link.settle() // the exit, and the fresh watch's snapshot, which lands on no entry
    reg.lookup('room').cast({ type: 'post', from: 'host', text: 'anyone?' })
    await tick()
    expect(link.inFlight('client')).toStrictEqual([])
    conn.close()
    stop()
    reg.evict('room')
  })

  it.skipIf(typeof globalThis.BroadcastChannel === 'undefined')(
    'a bus host that restarts and announces rejects the calls its predecessor never answered',
    async () => {
      const name = `nc-test-${Math.random().toString(36).slice(2)}`
      const first = broadcastChannelTransport(name)
      const reg = registry({ tally: define(tally) })
      const stopFirst = expose(reg, first)
      const clientT = broadcastChannelTransport(name)
      const conn = connect<{ tally: Definition<{ seen: number }, TallyMsg, void> }>(clientT)
      const r = conn.lookup('tally')
      await until(() => r() !== undefined)
      // a cast member sent as a call: the old host delivers it and nothing ever replies
      const unanswered = (r as unknown as { call(m: Json): Promise<unknown> }).call({ type: 'bump' })
      await until(() => r()?.seen === 1)
      stopFirst()
      first.close()

      const second = broadcastChannelTransport(name)
      const stopSecond = expose(reg, second)
      second.announce()
      await expect(unanswered).rejects.toThrow('transport reopened')
      r.cast({ type: 'bump' })
      await until(() => r()?.seen === 2)
      conn.close()
      stopSecond()
      second.close()
      clientT.close()
      reg.evict('tally')
    },
  )

  it('a call on a disposed facade rejects without touching the wire', async () => {
    const { link, conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    ;(r as unknown as Disposable)[Symbol.dispose]()
    const sent = vi.spyOn(link.client, 'send')
    await expect(r.call({ type: 'count' })).rejects.toBeInstanceOf(WireError)
    expect(sent).toHaveBeenCalledTimes(0)
    teardown()
  })

  it('asyncDispose sends exit, rejects pending calls, and resolves once the facade has settled', async () => {
    const link = memoryPair()
    const reg = registry({ room: define(room) })
    const stop = expose(reg, link.host)
    const frames: string[] = []
    const t: Transport = {
      send: (data) => {
        frames.push(data)
        link.client.send(data)
      },
      subscribe: (h) => link.client.subscribe(h),
    }
    const conn = connect<Rooms>(t)
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    await (r as unknown as AsyncDisposable)[Symbol.asyncDispose]()
    expect(frames.map((f) => decodeClient(f)?.op)).toStrictEqual(['lookup', 'exit'])
    await expect(r.call({ type: 'count' })).rejects.toThrow('process ended')
    conn.close()
    stop()
    reg.evict('room')
  })

  it('a disconnect marks refs stale without reporting a process crash', async () => {
    const { link, conn, teardown } = setup()
    const seen: unknown[] = []
    const off = onProcessError((error) => seen.push(error))
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    link.disconnect()
    await until(() => r.stale)
    link.reconnect()
    await until(() => !r.stale)
    expect(seen).toEqual([])
    off()
    teardown()
  })

  it('casts made while disconnected are sent after the re-lookup, in order', async () => {
    const { link, reg, conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    link.disconnect()
    await until(() => r.stale)
    r.cast({ type: 'post', from: 'a', text: 'one' })
    r.cast({ type: 'post', from: 'a', text: 'two' })
    link.reconnect()
    await until(() => r()?.lines.length === 2)
    expect(r()?.lines.map((l) => l.text)).toStrictEqual(['one', 'two'])
    expect(reg.lookup('room')()?.lines).toHaveLength(2) // delivered exactly once
    teardown()
  })

  it('the disconnected cast queue keeps the newest 64', async () => {
    const { link, conn, teardown } = setup()
    const r = conn.lookup('room')
    await until(() => r() !== undefined)
    link.disconnect()
    for (let i = 0; i < 70; i++) r.cast({ type: 'post', from: 'a', text: String(i) })
    link.reconnect()
    await until(() => r()?.lines.length === 64)
    await link.settle()
    expect(r()?.lines.map((l) => l.text)).toStrictEqual(Array.from({ length: 64 }, (_, i) => String(i + 6)))
    teardown()
  })

  it('a cast made before the transport first opens is delivered after the lookup', async () => {
    const { conn, teardown } = setup()
    const r = conn.lookup('room') // the memory transport opens a microtask later
    r.cast({ type: 'post', from: 'a', text: 'early' })
    await until(() => r()?.lines.length === 1)
    teardown()
  })

  it('without crypto.randomUUID refs still get a per-session prefix', async () => {
    vi.stubGlobal('crypto', undefined)
    try {
      const link = memoryPair()
      const frames: string[] = []
      link.host.subscribe({ message: (d) => frames.push(d) })
      const a = connect<Rooms>(link.client)
      a.lookup('room')
      await until(() => frames.length === 1)
      const ref = (decodeClient(frames[0] ?? '') as { ref: string }).ref
      expect(ref).toMatch(/^[0-9a-z]+:1$/)
      a.close()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
