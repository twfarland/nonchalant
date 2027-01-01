// What a partition does to messages already in flight, and to a session that
// heals before they would have landed. Found by the M4 model
// (spec/quint/wire.qnt, instance `leaky`): a message sent before a drop must
// never reach the connection that replaces it.

import { describe, it, expect } from 'vitest'
import { define, registry } from '@nonchalant/core'
import { connect } from '../src/client.ts'
import { expose } from '../src/host.ts'
import { decodeHost } from '../src/protocol.ts'
import { memoryPair, type Transport } from '../src/transport.ts'
import { hostView, logProc, type Logs } from './log.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await tick()
  if (!cond()) throw new Error('condition never became true')
}

describe('memoryPair partitions', () => {
  it('drops a message in flight at the drop, even when the link heals before it would land', async () => {
    const link = memoryPair()
    const atHost: string[] = []
    const atClient: string[] = []
    link.host.subscribe({ message: (d) => atHost.push(d) })
    link.client.subscribe({ message: (d) => atClient.push(d) })
    link.client.send('before')
    link.host.send('before')
    link.disconnect()
    link.reconnect()
    link.client.send('after')
    await link.settle()
    expect(atHost).toStrictEqual(['after'])
    expect(atClient).toStrictEqual([])
  })

  it('the open a subscribe queues does not fire after a drop, or twice after a drop healed at once', async () => {
    const dropped = memoryPair()
    let opens = 0
    dropped.client.subscribe({ message: () => {}, open: () => opens++ })
    dropped.disconnect()
    await tick()
    expect(opens).toBe(0)

    const healed = memoryPair()
    healed.client.subscribe({ message: () => {}, open: () => opens++ })
    healed.disconnect()
    healed.reconnect() // says open itself
    await tick()
    expect(opens).toBe(1)
  })

  it('a done in flight across a drop healed at once does not end the facade that looked up again', async () => {
    const link = memoryPair()
    const reg = registry({ log: define(logProc(hostView())) })
    // the host end drops and heals the link the moment it has sent a done
    const host: Transport = {
      send: (data) => {
        link.host.send(data)
        if (decodeHost(data)?.op === 'done') {
          link.disconnect()
          link.reconnect()
        }
      },
      subscribe: (h) => link.host.subscribe(h),
    }
    const stop = expose(reg, host)
    const conn = connect<Logs>(link.client)
    const r = conn.lookup('log')
    r.cast({ type: 'add', id: 1 })
    await until(() => r()?.log.length === 1)

    reg.lookup('log').cast({ type: 'stop' })
    await until(() => r()?.log.length === 0)
    await link.settle()

    // the re-lookup reached a fresh process; the old one's done never arrived
    expect(conn.lookup('log')).toBe(r)
    expect(r()).toStrictEqual({ log: [] })
    expect(r.stale).toBe(false)
    await expect(r.call({ type: 'get' })).resolves.toBe(0)
    conn.close()
    stop()
    reg.evict('log')
  })
})

describe('manual memoryPair', () => {
  it('holds each message until delivered, oldest first, per direction', async () => {
    const link = memoryPair({ manual: true })
    const atHost: string[] = []
    const atClient: string[] = []
    link.host.subscribe({ message: (d) => atHost.push(d) })
    link.client.subscribe({ message: (d) => atClient.push(d) })
    link.client.send('c1')
    link.host.send('h1')
    link.client.send('c2')
    await tick()
    expect([atHost, atClient]).toStrictEqual([[], []])
    expect(link.inFlight('host')).toStrictEqual(['c1', 'c2'])
    expect(link.inFlight('client')).toStrictEqual(['h1'])
    expect(link.deliver('host')).toBe(true)
    expect(atHost).toStrictEqual(['c1'])
    await link.settle()
    expect([atHost, atClient]).toStrictEqual([['c1', 'c2'], ['h1']])
    expect(link.deliver('client')).toBe(false)
  })

  it('a drop discards what is held; a pair started disconnected opens only on reconnect', async () => {
    const link = memoryPair({ manual: true, disconnected: true })
    let opens = 0
    const atHost: string[] = []
    link.host.subscribe({ message: (d) => atHost.push(d), open: () => opens++ })
    link.client.send('lost')
    await tick()
    expect([opens, link.inFlight('host').length]).toStrictEqual([0, 0])
    link.reconnect()
    expect(opens).toBe(1)
    link.client.send('held')
    link.disconnect()
    link.reconnect()
    expect(link.deliver('host')).toBe(false)
    expect(atHost).toStrictEqual([])
  })
})

describe('the disconnected cast queue', () => {
  it('castQueue sets how many casts a ref keeps while disconnected, and 0 keeps none', async () => {
    for (const [cap, kept] of [[1, [3]], [0, []]] as const) {
      const link = memoryPair()
      const view = hostView()
      const reg = registry({ log: define(logProc(view)) })
      const stop = expose(reg, link.host)
      const conn = connect<Logs>(link.client, { castQueue: cap })
      const r = conn.lookup('log')
      await until(() => r() !== undefined)
      link.disconnect()
      for (const id of [1, 2, 3]) r.cast({ type: 'add', id })
      link.reconnect()
      await link.settle()
      await tick()
      expect(view.received).toStrictEqual(kept)
      conn.close()
      stop()
      reg.evict('log')
    }
  })

  it('refuses a castQueue that is negative or not an integer', () => {
    const link = memoryPair()
    for (const castQueue of [-1, 1.5, Number.NaN]) expect(() => connect(link.client, { castQueue })).toThrow('castQueue')
  })
})
