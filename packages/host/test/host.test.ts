// End-to-end over real sockets: the Node host serving a registry, clients on
// the reconnecting WebSocket transport. This is also where webSocketTransport
// earns its test coverage (deferred from M6).

import { describe, it, expect, vi } from 'vitest'
import { define, effect } from '@nonchalant/core'
import type { Call, Cast, Definition, Proc } from '@nonchalant/core'
import { connect, webSocketTransport } from '@nonchalant/wire'
import { createServer, type RequestListener } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { WebSocket, WebSocketServer } from 'ws'
import { serve } from '../src/index.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const until = async (cond: () => boolean, tries = 200): Promise<void> => {
  for (let i = 0; i < tries && !cond(); i++) await tick()
  if (!cond()) throw new Error('condition never became true')
}

// Resolves once the host has answered a frame sent now. Frames on one socket
// arrive in order, so anything this socket sent earlier (a pong, say) has been
// handled by then. The probe is a call on a ref nobody watches: it costs no
// lookup and the host answers it at once.
let probes = 0
const roundTrip = (ws: WebSocket): Promise<void> =>
  new Promise((resolve) => {
    const ref = `probe-${++probes}`
    const onMessage = (data: unknown): void => {
      if ((JSON.parse(String(data)) as { ref?: string }).ref !== ref) return
      ws.off('message', onMessage)
      resolve()
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ op: 'call', ref, id: 1, msg: { type: 'probe' } }))
  })

type CartState = { items: string[]; total: number }
type CartMsg =
  | Cast<{ type: 'add'; item: string; price: number }>
  | Call<{ type: 'checkout' }, { ok: boolean; count: number }>

const cart: Proc<CartState, CartMsg, { userId: string }> = async function* (self) {
  let s: CartState = { items: [], total: 0 }
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'add':
        s = { items: [...s.items, msg.item], total: s.total + msg.price }
        yield s
        break
      case 'checkout':
        msg.reply({ ok: true, count: s.items.length })
        s = { items: [], total: 0 }
        yield s
        break
    }
  }
}

type Shop = { cart: Definition<CartState, CartMsg, { userId: string }> }

describe('node host over real websockets', () => {
  it('checks browser origins and authorization before accepting a connection', async () => {
    const host = await serve<Shop>(
      { cart: define(cart) },
      {
        allowedOrigins: ['https://shop.example'],
        authorize: async (request) => request.headers.authorization === 'Bearer test-token',
      },
    )

    const status = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(host.url, { headers })
        let settled = false
        const finish = (code: number): void => {
          if (settled) return
          settled = true
          resolve(code)
        }
        ws.on('open', () => {
          finish(101)
          ws.close()
        })
        ws.on('unexpected-response', (_request, response) => {
          response.resume()
          finish(response.statusCode ?? 0)
        })
        ws.on('error', (error) => {
          if (!settled) reject(error)
        })
      })

    await expect(fetch(`http://127.0.0.1:${host.port}/schema`)).resolves.toHaveProperty('status', 401)
    await expect(
      fetch(`http://127.0.0.1:${host.port}/schema`, {
        headers: { authorization: 'Bearer test-token' },
      }),
    ).resolves.toHaveProperty('status', 200)
    await expect(
      status({ origin: 'https://attacker.example', authorization: 'Bearer test-token' }),
    ).resolves.toBe(403)
    await expect(status({ origin: 'https://shop.example' })).resolves.toBe(401)
    await expect(status({ origin: 'https://shop.example', authorization: 'Bearer test-token' })).resolves.toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('passes missing origins to a custom origin policy for non-browser clients', async () => {
    let seenOrigin: string | undefined = 'not-called'
    const host = await serve<Shop>(
      { cart: define(cart) },
      {
        allowedOrigins: (origin) => {
          seenOrigin = origin
          return origin === undefined
        },
      },
    )
    const ws = new WebSocket(host.url)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve)
      ws.on('error', reject)
    })
    expect(seenOrigin).toBeUndefined()
    ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('serves lookups, casts, calls; sessions share processes; schema endpoint lists names', async () => {
    const host = await serve<Shop>({ cart: define(cart) })

    // schema serving: the name whitelist
    const schema = (await (await fetch(`http://127.0.0.1:${host.port}/schema`)).json()) as {
      protocol: number
      names: string[]
    }
    expect(schema).toStrictEqual({ protocol: 3, names: ['cart'] })

    const t1 = webSocketTransport(host.url)
    const t2 = webSocketTransport(host.url)
    const c1 = connect<Shop>(t1)
    const c2 = connect<Shop>(t2)
    const cartA = c1.lookup('cart', { userId: 'u1' })
    const cartB = c2.lookup('cart', { userId: 'u1' })

    await until(() => cartA() !== undefined && cartB() !== undefined)
    expect(host.sessions()).toBe(2)

    // a cast from one tab is visible in the other — same named process
    cartA.cast({ type: 'add', item: 'boots', price: 120 })
    await until(() => cartB()?.total === 120)
    expect(cartB()?.items).toEqual(['boots'])

    // call round-trips over the socket
    await expect(cartA.call({ type: 'checkout' })).resolves.toStrictEqual({ ok: true, count: 1 })
    await until(() => cartB()?.total === 0)

    // remote reads stay path-precise across a real socket
    let itemRuns = 0
    const stop = effect(() => {
      itemRuns++
      void cartB()?.items.length
    })
    cartA.cast({ type: 'add', item: 'hat', price: 5 }) // touches items AND total
    await until(() => cartB()?.total === 5)
    const runsAfterAdd = itemRuns
    expect(runsAfterAdd).toBeGreaterThan(1)
    stop()

    c1.close()
    c2.close()
    t1.close()
    t2.close()
    await until(() => host.sessions() === 0)
    await host.close()
  }, 15000)

  it('disconnect marks readers stale; the host session is reclaimed', async () => {
    const host = await serve<Shop>({ cart: define(cart) })
    const t = webSocketTransport(host.url)
    const conn = connect<Shop>(t)
    const rcart = conn.lookup('cart', { userId: 'u2' })
    await until(() => rcart() !== undefined)
    expect(host.sessions()).toBe(1)

    t.close() // simulate the tab losing its connection for good
    await until(() => rcart.stale)
    expect(rcart()).toStrictEqual({ items: [], total: 0 }) // value survives the partition
    await until(() => host.sessions() === 0)

    conn.close()
    await host.close()
  }, 15000)

  it('scope gives each connection its own lookup gateway closed over the request', async () => {
    const host = await serve<Shop>(
      { cart: define(cart) },
      {
        scope: (request, reg) => {
          // identity comes from the handshake — a client cannot name another
          // user's cart, whatever arguments it sends
          const userId = new URL(request.url ?? '/', 'http://localhost').searchParams.get('user') ?? 'anonymous'
          return {
            lookup: (name) => {
              if (name !== 'cart') throw new Error(`not exposed: ${name}`)
              return reg.lookup('cart', { userId })
            },
          }
        },
      },
    )

    const t1 = webSocketTransport(`${host.url}?user=alice`)
    const t2 = webSocketTransport(`${host.url}?user=bob`)
    const t3 = webSocketTransport(`${host.url}?user=alice`)
    const c1 = connect<Shop>(t1)
    const c2 = connect<Shop>(t2)
    const c3 = connect<Shop>(t3)
    // all three send the same args; the server-side scope decides what they reach
    const cartA = c1.lookup('cart', { userId: 'ignored' })
    const cartB = c2.lookup('cart', { userId: 'ignored' })
    const cartA2 = c3.lookup('cart', { userId: 'ignored' })
    await until(() => cartA() !== undefined && cartB() !== undefined && cartA2() !== undefined)

    cartA.cast({ type: 'add', item: 'boots', price: 120 })
    await until(() => cartA2()?.total === 120) // same identity, same process
    expect(cartB()?.items).toEqual([]) // another identity never sees it

    // a name outside the gateway raises to that client only
    const bad = (c1 as unknown as { lookup(name: string): { error: unknown } }).lookup('other')
    await until(() => bad.error !== undefined)

    c1.close()
    c2.close()
    c3.close()
    t1.close()
    t2.close()
    t3.close()
    await until(() => host.sessions() === 0)
    await host.close()
  }, 15000)

  it('maxWatchesPerConnection raises past the cap without touching existing watches', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { maxWatchesPerConnection: 1 })
    const t = webSocketTransport(host.url)
    const conn = connect<Shop>(t)
    const first = conn.lookup('cart', { userId: 'w1' })
    await until(() => first() !== undefined)
    const second = conn.lookup('cart', { userId: 'w2' })
    await until(() => second.error !== undefined)
    expect(first()).toBeDefined()
    conn.close()
    t.close()
    await until(() => host.sessions() === 0)
    await host.close()
  }, 15000)

  it('heartbeat leaves responsive connections alone and reclaims half-open ones', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const host = await serve<Shop>({ cart: define(cart) }, { heartbeatMs: 1_000 })
      const live = new WebSocket(host.url)
      const halfOpen = new WebSocket(host.url)
      await Promise.all([live, halfOpen].map((ws) => new Promise((resolve) => ws.on('open', resolve))))
      await until(() => host.sessions() === 2)
      let pongs = 0
      live.on('ping', () => pongs++)
      // a peer that stops reading never sees pings, so it never pongs
      ;(halfOpen as unknown as { _socket: { pause(): void } })._socket.pause()

      vi.advanceTimersByTime(1_000) // round 1: both pinged
      await until(() => pongs === 1)
      await roundTrip(live) // the pong is on the wire ahead of this, so the host has it
      vi.advanceTimersByTime(1_000) // round 2: the silent one missed its pong
      await until(() => host.sessions() === 1)
      await until(() => pongs === 2)
      await roundTrip(live)
      vi.advanceTimersByTime(1_000) // round 3: the live one answered, so it stays
      await until(() => pongs === 3)
      expect(host.sessions()).toBe(1)

      halfOpen.terminate()
      live.close()
      await until(() => host.sessions() === 0)
      await host.close()
    } finally {
      vi.useRealTimers()
    }
  }, 15000)

  it('a message over maxPayloadBytes closes the connection with 1009', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { maxPayloadBytes: 1024 })
    const ws = new WebSocket(host.url)
    await new Promise<void>((resolve) => ws.on('open', resolve))
    const closed = new Promise<number>((resolve) => ws.on('close', resolve))
    ws.on('error', () => {}) // ws surfaces the payload violation as an error before closing
    ws.send('x'.repeat(4096))
    expect(await closed).toBe(1009)
    await host.close()
  }, 15000)
})

// ---------- hardening: options, status codes, backpressure, principals ----------

const handshake = (url: string, headers: Record<string, string> = {}): Promise<number> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.on('open', () => {
      resolve(101)
      ws.close()
    })
    ws.on('unexpected-response', (_request, response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    ws.on('error', reject)
  })

/** The status a raw HTTP request over TCP is answered with, read once the host closes or the head arrives. */
const rawStatus = (port: number, request: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1')
    let text = ''
    socket.on('data', (chunk) => {
      text += String(chunk)
      if (text.includes('\r\n')) {
        resolve(Number(text.split(' ')[1]))
        socket.destroy()
      }
    })
    socket.on('error', reject)
    socket.on('close', () => resolve(Number(text.split(' ')[1] ?? 0)))
    socket.on('connect', () => socket.write(request))
  })

interface RawSocket {
  ws: WebSocket
  received: Record<string, unknown>[]
  send(frame: unknown): void
}

/** A raw socket client: frames out as JSON, host messages in as parsed objects. */
const rawSocket = async (url: string): Promise<RawSocket> => {
  const ws = new WebSocket(url)
  const received: Record<string, unknown>[] = []
  ws.on('message', (data) => received.push(JSON.parse(String(data)) as Record<string, unknown>))
  await new Promise((resolve) => ws.on('open', resolve))
  return { ws, received, send: (frame) => ws.send(JSON.stringify(frame)) }
}

type ReceiptMsg = Call<{ type: 'receipt'; callId: string }, string>
const receipts: Proc<number, ReceiptMsg, void> = async function* (self) {
  yield 0
  for await (const msg of self) msg.reply(msg.callId)
}

type BlobMsg = Cast<{ type: 'grow'; bytes: number }>
const blob: Proc<{ data: string }, BlobMsg, void> = async function* (self) {
  let n = 0
  yield { data: '' }
  for await (const msg of self) yield { data: String(++n % 10).repeat(msg.bytes) }
}

const spawnCounter = (): { counted: Proc<number, never, { id: number }>; spawned: () => number } => {
  let n = 0
  const counted: Proc<number, never, { id: number }> = async function* (self) {
    n++
    yield 0
    for await (const msg of self) yield msg
  }
  return { counted, spawned: () => n }
}

describe('node host hardening', () => {
  it('rejects nonsense limits at serve time', async () => {
    const defs = { cart: define(cart) }
    await expect(serve(defs, { heartbeatMs: -1 })).rejects.toThrow('heartbeatMs')
    await expect(serve(defs, { heartbeatMs: Number.NaN })).rejects.toThrow('heartbeatMs')
    await expect(serve(defs, { maxWatchesPerConnection: 1.5 })).rejects.toThrow('maxWatchesPerConnection')
    await expect(serve(defs, { maxWatchesPerConnection: -1 })).rejects.toThrow('maxWatchesPerConnection')
    await expect(serve(defs, { lookupRate: { max: 10, perMs: 0 } })).rejects.toThrow('lookupRate')
    await expect(serve(defs, { lookupRate: { max: 0.5, perMs: 10 } })).rejects.toThrow('lookupRate')
    await expect(serve(defs, { maxBufferedBytes: 0 })).rejects.toThrow('maxBufferedBytes')
    await expect(serve(defs, { lookupRate: { max: 10, perMs: 10, burst: 1.5 } })).rejects.toThrow('lookupRate')
    await expect(serve(defs, { totalLookupRate: { max: 10, perMs: -1 } })).rejects.toThrow('totalLookupRate')
    await expect(serve(defs, { totalLookupRate: { max: 10, perMs: 10, burst: -1 } })).rejects.toThrow('totalLookupRate')
    await expect(serve(defs, { maxEntries: 0 })).rejects.toThrow('maxEntries')
    await expect(serve(defs, { maxEntries: 2.5 })).rejects.toThrow('maxEntries')
    await expect(serve(defs, { maxCallsPerConnection: -1 })).rejects.toThrow('maxCallsPerConnection')
    await expect(serve(defs, { messageRate: { max: 1, perMs: 0 } })).rejects.toThrow('messageRate')
    await expect(serve(defs, { maxWatchesPerConnection: Number.NaN })).rejects.toThrow('maxWatchesPerConnection')
    await expect(serve(defs, { port: 65_536 })).rejects.toThrow('port')
    await expect(serve(defs, { host: '' })).rejects.toThrow('host')
    await expect(serve(defs, { server: createServer(), port: 4321 })).rejects.toThrow('port and host')
    await expect(serve(defs, { server: createServer(), host: '0.0.0.0' })).rejects.toThrow('port and host')
  })

  it('with no allowedOrigins, accepts loopback pages and clients without an Origin, and refuses other sites', async () => {
    const host = await serve<Shop>({ cart: define(cart) })
    expect(await handshake(host.url, { origin: 'https://attacker.example' })).toBe(403)
    expect(await handshake(host.url, { origin: 'http://localhost.attacker.example' })).toBe(403)
    expect(await handshake(host.url, { origin: 'http://localhost:5173' })).toBe(101)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('caps a connection at 1000 watched refs by default; the 1001st raises', async () => {
    const host = await serve({ receipts: define(receipts) }, { lookupRate: { max: 10_000, perMs: 1_000 } })
    const c = await rawSocket(host.url)
    for (let i = 1; i <= 1_001; i++) c.send({ op: 'lookup', ref: `r${i}`, name: 'receipts', v: 3 })
    await until(() => c.received.length === 1_001, 4_000)
    const raised = c.received.filter((m) => m['op'] === 'raise')
    expect(raised).toStrictEqual([{ op: 'raise', ref: 'r1001', error: { message: 'watch limit reached' } }])
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  }, 15000)

  it('a client that resets its socket while authorize is pending does not crash the host', async () => {
    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const host = await serve<Shop>({ cart: define(cart) }, {
      authorize: async () => {
        if (++calls === 1) await held
        return true
      },
    })
    const raw = tcpConnect(host.port, '127.0.0.1')
    raw.on('error', () => {})
    await new Promise<void>((resolve) => raw.on('connect', resolve))
    raw.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    )
    await until(() => calls === 1)
    raw.resetAndDestroy()
    await new Promise((resolve) => setTimeout(resolve, 50)) // the reset reaches the host's socket
    release()
    expect(await handshake(host.url)).toBe(101)
    expect(calls).toBe(2)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('a request target that is not a URL is a 400 for an upgrade and the app\'s 404 for a request, and the host keeps serving', async () => {
    const host = await serve<Shop>({ cart: define(cart) })
    const upgrade =
      'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n'
    expect(await rawStatus(host.port, `GET http://[ HTTP/1.1\r\nHost: localhost\r\n${upgrade}\r\n`)).toBe(400)
    expect(await rawStatus(host.port, 'GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')).toBe(404)
    expect((await fetch(`http://127.0.0.1:${host.port}/schema`)).status).toBe(200)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  // answers every held call at the next release, all at once
  type HoldMsg = Call<{ type: 'hold' }, number> | Cast<{ type: 'release' }>
  const hold: Proc<number, HoldMsg, void> = async function* (self) {
    let waits: (() => void)[] = []
    yield 0
    for await (const msg of self) {
      switch (msg.type) {
        case 'hold':
          waits = [...waits, () => msg.reply(1)]
          break
        case 'release':
          for (const w of waits) w()
          waits = []
          break
      }
    }
  }

  it('caps a connection at 256 unanswered calls by default; the 257th raises with its id', async () => {
    const host = await serve({ hold: define(hold) }, { messageRate: { max: 10_000, perMs: 1_000 } })
    const c = await rawSocket(host.url)
    c.send({ op: 'lookup', ref: 'r1', name: 'hold', v: 3 })
    for (let id = 1; id <= 257; id++) c.send({ op: 'call', ref: 'r1', id, msg: { type: 'hold' } })
    await until(() => c.received.length === 2)
    // a reply is not ordered against the lookup's first yield
    expect(c.received.filter((m) => m['op'] !== 'yield')).toStrictEqual([
      { op: 'raise', ref: 'r1', error: { message: 'call limit reached', id: 257 } },
    ])
    c.send({ op: 'cast', ref: 'r1', msg: { type: 'release' } })
    await until(() => c.received.length === 258)
    expect(c.received.filter((m) => m['op'] === 'reply')).toHaveLength(256)
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('serve\'s calls keeps a call member sent as a cast from crashing a process with no scope', async () => {
    const host = await serve({ receipts: define(receipts) }, { calls: { receipts: ['receipt'] } })
    const c = await rawSocket(host.url)
    c.send({ op: 'lookup', ref: 'r1', name: 'receipts', v: 3 })
    await until(() => c.received.length === 1)
    c.send({ op: 'cast', ref: 'r1', msg: { type: 'receipt', callId: 'x' } })
    c.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'receipt', callId: 'y' } })
    await until(() => c.received.some((m) => m['op'] === 'reply'))
    expect(c.received.filter((m) => m['op'] !== 'yield')).toStrictEqual([{ op: 'reply', ref: 'r1', id: 1, value: expect.stringContaining('"y"') }])
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('callTimeoutMs raises for a call nobody answers, and frees its slot', async () => {
    const host = await serve({ hold: define(hold) }, { callTimeoutMs: 30, maxCallsPerConnection: 1 })
    const c = await rawSocket(host.url)
    c.send({ op: 'lookup', ref: 'r1', name: 'hold', v: 3 })
    c.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'hold' } })
    await until(() => c.received.some((m) => m['op'] === 'raise'))
    c.send({ op: 'call', ref: 'r1', id: 2, msg: { type: 'hold' } })
    c.send({ op: 'cast', ref: 'r1', msg: { type: 'release' } })
    await until(() => c.received.some((m) => m['op'] === 'reply'))
    expect(c.received.filter((m) => m['op'] !== 'yield')).toStrictEqual([
      { op: 'raise', ref: 'r1', error: { message: 'call timed out', id: 1 } },
      { op: 'reply', ref: 'r1', id: 2, value: expect.anything() },
    ])
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('messageRate raises for a call past a connection\'s burst, and answers the ones within it', async () => {
    const host = await serve({ receipts: define(receipts) }, { messageRate: { max: 1, perMs: 600_000, burst: 2 } })
    const c = await rawSocket(host.url)
    c.send({ op: 'lookup', ref: 'r1', name: 'receipts', v: 3 })
    for (const id of [1, 2, 3]) c.send({ op: 'call', ref: 'r1', id, msg: { type: 'receipt', callId: `c${id}` } })
    await until(() => c.received.length === 4)
    expect(c.received.filter((m) => m['op'] === 'reply').map((m) => m['id']).sort()).toStrictEqual([1, 2])
    expect(c.received.filter((m) => m['op'] === 'raise')).toStrictEqual([
      { op: 'raise', ref: 'r1', error: { message: 'message rate exceeded', id: 3 } },
    ])
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('totalLookupRate bounds lookups across every connection together', async () => {
    const { counted, spawned } = spawnCounter()
    const host = await serve({ counted: define(counted) }, {
      lookupRate: { max: 100, perMs: 60_000 },
      totalLookupRate: { max: 5, perMs: 60_000 },
    })
    const clients = await Promise.all([1, 2, 3].map(() => rawSocket(host.url)))
    let id = 0
    for (const c of clients)
      for (const ref of ['r1', 'r2', 'r3']) c.send({ op: 'lookup', ref, name: 'counted', args: { id: ++id }, v: 3 })
    await until(() => clients.every((c) => c.received.length === 3))

    const all = clients.flatMap((c) => c.received)
    expect(all.filter((m) => m['op'] === 'yield')).toHaveLength(5)
    const raised = all.filter((m) => m['op'] === 'raise')
    expect(raised).toHaveLength(4)
    for (const m of raised) expect(m['error']).toStrictEqual({ message: 'host lookup rate exceeded', retry: true })
    expect(spawned()).toBe(5)

    for (const c of clients) c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('the default per-connection burst admits a full watch cap at once; the 1001st lookup raises as retryable', async () => {
    const host = await serve({ receipts: define(receipts) }, { maxWatchesPerConnection: Infinity })
    const c = await rawSocket(host.url)
    for (let i = 1; i <= 1_001; i++) c.send({ op: 'lookup', ref: `r${i}`, name: 'receipts', v: 3 })
    await until(() => c.received.length === 1_001, 4_000)
    const raised = c.received.filter((m) => m['op'] === 'raise')
    expect(raised).toStrictEqual([{ op: 'raise', ref: 'r1001', error: { message: 'lookup rate exceeded', retry: true } }])
    c.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  }, 15000)

  it('reconnecting does not refill the per-client lookup burst', async () => {
    const host = await serve({ receipts: define(receipts) }, { lookupRate: { max: 1, perMs: 600_000, burst: 3 } })
    const first = await rawSocket(host.url)
    for (const ref of ['r1', 'r2', 'r3', 'r4']) first.send({ op: 'lookup', ref, name: 'receipts', v: 3 })
    await until(() => first.received.length === 4)
    expect(first.received.filter((m) => m['op'] === 'raise').map((m) => m['ref'])).toStrictEqual(['r4'])
    first.ws.close()
    await until(() => host.sessions() === 0)

    const again = await rawSocket(host.url)
    again.send({ op: 'lookup', ref: 'r1', name: 'receipts', v: 3 })
    await until(() => again.received.length === 1)
    expect(again.received).toStrictEqual([{ op: 'raise', ref: 'r1', error: { message: 'lookup rate exceeded', retry: true } }])
    again.ws.close()
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('a scope principal keys the per-client lookup bucket, so principals sharing an address stay apart', async () => {
    const host = await serve({ receipts: define(receipts) }, {
      lookupRate: { max: 1, perMs: 600_000, burst: 1 },
      scope: (request, reg) => ({
        lookup: () => reg.lookup('receipts'),
        principal: new URL(request.url ?? '/', 'http://localhost').searchParams.get('user') ?? 'anonymous',
      }),
    })
    const lookupOnce = async (user: string): Promise<unknown> => {
      const c = await rawSocket(`${host.url}?user=${user}`)
      c.send({ op: 'lookup', ref: 'r1', name: 'receipts', v: 3 })
      await until(() => c.received.length === 1)
      c.ws.close()
      return c.received[0]!['op']
    }
    expect(await lookupOnce('alice')).toBe('yield')
    expect(await lookupOnce('alice')).toBe('raise')
    expect(await lookupOnce('bob')).toBe('yield')
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('maxEntries evicts the least recently looked-up unwatched entry', async () => {
    const { counted, spawned } = spawnCounter()
    const host = await serve({ counted: define(counted) }, { maxEntries: 2 })
    for (const id of [1, 2, 3]) host.registry.lookup('counted', { id })
    await tick()
    expect(spawned()).toBe(3)
    host.registry.lookup('counted', { id: 3 })
    await tick()
    expect(spawned()).toBe(3) // kept
    host.registry.lookup('counted', { id: 1 })
    await tick()
    expect(spawned()).toBe(4) // evicted when 3 arrived, so it spawns afresh
    await host.close()
  })

  it('close disposes every process the host spawned, eviction timers and all', async () => {
    let live = 0
    const held: Proc<number, never, { id: number }> = async function* (self) {
      live++
      try {
        yield 0
        for await (const msg of self) yield msg
      } finally {
        live--
      }
    }
    const host = await serve({ held: define(held, { evict: 3_600_000 }) })
    host.registry.lookup('held', { id: 1 })
    host.registry.lookup('held', { id: 2 })
    const c = await rawSocket(host.url)
    c.send({ op: 'lookup', ref: 'r1', name: 'held', args: { id: 3 }, v: 3 })
    await until(() => c.received.length === 1 && live === 3)
    await host.close()
    await until(() => live === 0)
    expect(live).toBe(0)
  })

  it('answers 404 for anything but GET /schema (with or without a query) and for upgrades off the socket path', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { path: '/ws' })
    const http = `http://127.0.0.1:${host.port}`
    expect((await fetch(`${http}/nope`)).status).toBe(404)
    expect((await fetch(`${http}/schema`, { method: 'POST' })).status).toBe(404)
    expect((await fetch(`${http}/schema?token=t`)).status).toBe(200) // a query string carries credentials, not a path
    expect(await handshake(`ws://127.0.0.1:${host.port}/elsewhere`)).toBe(404)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('an authorize that throws is a 500 for the schema and the upgrade, and the host keeps serving', async () => {
    let calls = 0
    const host = await serve<Shop>({ cart: define(cart) }, {
      authorize: () => {
        if (++calls % 2 === 1) throw new Error('session store down')
        return true
      },
    })
    expect((await fetch(`http://127.0.0.1:${host.port}/schema`)).status).toBe(500)
    expect((await fetch(`http://127.0.0.1:${host.port}/schema`)).status).toBe(200)
    expect(await handshake(host.url)).toBe(500)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('a scope that throws rejects the upgrade with 500', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, {
      scope: () => {
        throw new Error('no session')
      },
    })
    expect(await handshake(host.url)).toBe(500)
    expect(host.sessions()).toBe(0)
    await host.close()
  })

  it('a client that stops reading is terminated once its outbound buffer passes maxBufferedBytes', async () => {
    const host = await serve({ blob: define(blob) }, { maxBufferedBytes: 256 * 1024 })
    const slow = await rawSocket(host.url)
    slow.send({ op: 'lookup', ref: 'r1', name: 'blob', v: 3 })
    await until(() => slow.received.length === 1)
    ;(slow.ws as unknown as { _socket: { pause(): void } })._socket.pause()

    const b = host.registry.lookup('blob')
    for (let i = 0; i < 400 && host.sessions() > 0; i++) {
      b.cast({ type: 'grow', bytes: 256 * 1024 })
      await tick()
    }
    expect(host.sessions()).toBe(0)
    slow.ws.terminate()
    await host.close()
  }, 30000)

  it('client callIds are namespaced per connection unless scope names a principal', async () => {
    const defs = { receipts: define(receipts) }
    const receiptFrom = async (url: string): Promise<unknown> => {
      const c = await rawSocket(url)
      c.send({ op: 'lookup', ref: 'r1', name: 'receipts', v: 3 })
      c.send({ op: 'call', ref: 'r1', id: 1, msg: { type: 'receipt', callId: 'order-7' } })
      await until(() => c.received.some((m) => m['op'] === 'reply'))
      c.ws.close()
      return c.received.find((m) => m['op'] === 'reply')?.['value']
    }

    const open = await serve(defs)
    const a = await receiptFrom(open.url)
    const b = await receiptFrom(open.url)
    expect(a).not.toBe(b) // two anonymous connections never share an answer record
    expect((JSON.parse(String(a)) as string[])[1]).toBe('order-7')
    await until(() => open.sessions() === 0)
    await open.close()

    const scoped = await serve(defs, {
      scope: (request, reg) => ({
        lookup: () => reg.lookup('receipts'),
        principal: new URL(request.url ?? '/', 'http://localhost').searchParams.get('user') ?? 'anonymous',
      }),
    })
    const alice1 = await receiptFrom(`${scoped.url}?user=alice`)
    const alice2 = await receiptFrom(`${scoped.url}?user=alice`)
    const mallory = await receiptFrom(`${scoped.url}?user=mallory`)
    expect(alice1).toBe('["alice","order-7"]')
    expect(alice2).toBe(alice1) // the same principal retries into the same record
    expect(mallory).toBe('["mallory","order-7"]')
    await until(() => scoped.sessions() === 0)
    await scoped.close()
  }, 15000)
})

// ---------- binding, and sharing the app's server ----------

const lanAddress = (): string | undefined =>
  Object.values(networkInterfaces()).flat().find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address

const reachable = (address: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = tcpConnect(port, address)
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })

describe('binding', () => {
  it('listens on loopback only by default, and url names the bound address', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { path: '/ws' })
    expect(host.url).toBe(`ws://127.0.0.1:${host.port}/ws`)
    expect(await reachable('127.0.0.1', host.port)).toBe(true)
    const lan = lanAddress()
    if (lan !== undefined) expect(await reachable(lan, host.port)).toBe(false)
    await host.close()
  })

  it('listens on every interface when host says so, and url reports it', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { host: '0.0.0.0' })
    expect(host.url).toBe(`ws://0.0.0.0:${host.port}/`)
    const lan = lanAddress()
    if (lan !== undefined) expect(await reachable(lan, host.port)).toBe(true)
    expect(await handshake(`ws://127.0.0.1:${host.port}/`)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('a hostname binds to the address it resolves to, bracketed in url when IPv6', async () => {
    const host = await serve<Shop>({ cart: define(cart) }, { host: 'localhost' })
    expect(['ws://127.0.0.1:', 'ws://[::1]:'].map((prefix) => `${prefix}${host.port}/`)).toContain(host.url)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
  })

  it('rejects when the port is taken instead of crashing', async () => {
    const first = await serve<Shop>({ cart: define(cart) })
    await expect(serve<Shop>({ cart: define(cart) }, { port: first.port })).rejects.toThrow('EADDRINUSE')
    await first.close()
  })
})

describe('sharing an app server', () => {
  const listening = async (server: ReturnType<typeof createServer>): Promise<number> => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('not bound')
    return address.port
  }

  it('serves its socket path and /schema beside the app, which keeps every other request and upgrade', async () => {
    const appHandler: RequestListener = (_req, res) => res.end('app')
    const app = createServer(appHandler)
    const appSockets = new WebSocketServer({ noServer: true })
    const appSaw: string[] = []
    app.on('upgrade', (request, socket, head) => {
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
      appSaw.push(pathname)
      if (pathname !== '/live') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        return
      }
      appSockets.handleUpgrade(request, socket, head, (ws) => ws.close())
    })
    const port = await listening(app)
    const http = `http://127.0.0.1:${port}`
    const token = { authorization: 'Bearer t' }

    const host = await serve<Shop>({ cart: define(cart) }, {
      server: app,
      path: '/ws',
      allowedOrigins: ['https://shop.example'],
      authorize: (request) => request.headers.authorization === 'Bearer t',
    })
    expect(host.port).toBe(port)
    expect(host.url).toBe(`ws://127.0.0.1:${port}/ws`)

    expect(await (await fetch(`${http}/`)).text()).toBe('app')
    expect(await (await fetch(`${http}/schema`, { method: 'POST' })).text()).toBe('app')
    expect((await fetch(`${http}/schema`)).status).toBe(401)
    expect(await (await fetch(`${http}/schema`, { headers: token })).json()).toStrictEqual({ protocol: 3, names: ['cart'] })

    expect(await handshake(host.url, { origin: 'https://attacker.example', ...token })).toBe(403)
    expect(await handshake(host.url, { origin: 'https://shop.example' })).toBe(401)
    expect(await handshake(host.url, { origin: 'https://shop.example', ...token })).toBe(101)
    expect(await handshake(`ws://127.0.0.1:${port}/live`)).toBe(101)
    expect(appSaw).toStrictEqual(['/live'])
    await until(() => host.sessions() === 0)

    await host.close()
    expect(app.listening).toBe(true)
    expect(app.listeners('request')).toStrictEqual([appHandler])
    expect(app.listenerCount('upgrade')).toBe(1)
    expect(await (await fetch(`${http}/schema`, { headers: token })).text()).toBe('app')
    expect(await handshake(host.url, { origin: 'https://shop.example', ...token })).toBe(404) // the app's answer now
    expect(await handshake(`ws://127.0.0.1:${port}/live`)).toBe(101)
    expect(appSaw).toStrictEqual(['/live', '/ws', '/live'])
    appSockets.close()
    await new Promise<void>((resolve) => app.close(() => resolve()))
  }, 15000)

  it('on a server with no handlers of its own, answers 404 off its routes, and reads the port once the app binds', async () => {
    const app = createServer()
    const host = await serve<Shop>({ cart: define(cart) }, { server: app, path: '/ws' })
    expect(() => host.port).toThrow('not listening')
    const port = await listening(app)
    expect(host.url).toBe(`ws://127.0.0.1:${port}/ws`)
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${port}/schema`)).status).toBe(200)
    expect(await handshake(`ws://127.0.0.1:${port}/elsewhere`)).toBe(404)
    expect(await handshake(host.url)).toBe(101)
    await until(() => host.sessions() === 0)
    await host.close()
    expect(app.listenerCount('request')).toBe(0)
    expect(app.listenerCount('upgrade')).toBe(0)
    await new Promise<void>((resolve) => app.close(() => resolve()))
  })

  it('close ends the sessions it served and leaves the app server listening', async () => {
    const app = createServer((_req, res) => res.end('app'))
    const port = await listening(app)
    const host = await serve<Shop>({ cart: define(cart) }, { server: app })
    const c = await rawSocket(host.url)
    const closed = new Promise<void>((resolve) => c.ws.on('close', () => resolve()))
    await until(() => host.sessions() === 1)
    await host.close()
    await closed
    expect(host.sessions()).toBe(0)
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('app')
    await new Promise<void>((resolve) => app.close(() => resolve()))
  })
})
