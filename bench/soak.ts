// The soak harness: the chat and shared-cart hosts under synthetic WebSocket
// load for a fixed duration, with the heap sampled after a full collection.
//
//   node --experimental-strip-types --no-warnings --expose-gc --conditions=source bench/soak.ts --duration 10m
//
// Flags (defaults in brackets): --duration [10m] (s, m or h, so 24h works),
// --sample [30s], --warmup [a quarter of the duration, at most 5m],
// --chat-clients [100], --cart-clients [50], --rooms [200], --users [100].
//
// The hosts run in this process, configured as examples/chat/server.ts and
// examples/shared-cart/server.ts configure theirs (origin policy, scope,
// admit, principal, eviction). The load runs in a child process so its heap
// is not counted: each virtual client connects, looks up one room or cart,
// posts or shops for 2 to 20 seconds, disconnects, and starts again.
//
// The verdict uses the per-room budget in test/room-memory.test.ts: once the
// rooms have filled to their 50-line cap (the warmup), the heap may drift by
// less than one idle room's worth per live process for the rest of the run,
// and after the hosts close, less than that per process ever live may remain.
// A leak per connection, message or eviction shows up as drift; legitimate
// state does not, because it stops growing at the caps.
//
// A report, not a gate: no CI job runs it.

import { fork } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { define } from '@nonchalant/core'
import type { Json, Proc } from '@nonchalant/core'
import { serve } from '@nonchalant/host'
import { connect, webSocketTransport } from '@nonchalant/wire'
import { room, type ChatSchema } from '../examples/chat/shared.ts'
import { cart, type Shop } from '../examples/shared-cart/shared.ts'

// measured idle-room figure's CI budget, from test/room-memory.test.ts
const BUDGET_BYTES_PER_ROOM = 8_192
const ORIGIN = 'http://localhost:5173'

// ws is the host package's dependency, not the workspace root's
const { WebSocket } = createRequire(new URL('../packages/host/package.json', import.meta.url))('ws') as typeof import('ws')

// ---------- flags ----------

const flags = (argv: readonly string[]): Map<string, string> => {
  const out = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq > 0) out.set(arg.slice(2, eq), arg.slice(eq + 1))
    else out.set(arg.slice(2), argv[++i] ?? '')
  }
  return out
}

const parseDuration = (text: string): number => {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text.trim())
  if (m === null) throw new Error(`soak: not a duration: ${JSON.stringify(text)} (try 90s, 10m, 24h)`)
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h']
  return Number(m[1]) * unit
}

const count = (text: string | undefined, fallback: number): number => {
  if (text === undefined) return fallback
  const n = Number(text)
  if (!Number.isInteger(n) || n < 0) throw new Error(`soak: not a count: ${JSON.stringify(text)}`)
  return n
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const pick = (n: number): number => Math.floor(Math.random() * n)

// ---------- the hosts, as the example servers configure them ----------

type Wire = { type: string } & { [key: string]: Json }

const loopback = (origin: string | undefined): boolean =>
  origin !== undefined && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)

const query = (request: IncomingMessage, key: string): string =>
  new URL(request.url ?? '/', 'http://localhost').searchParams.get(key) ?? ''

const roomArgs = (args: unknown): { name: string } => {
  const name = (args as { name?: unknown } | undefined)?.name
  if (typeof name !== 'string' || name.trim() === '' || name.length > 40) throw new Error('bad room name')
  return { name }
}

const admitPost = (msg: Wire, from: string): Json | undefined =>
  msg.type === 'post' && typeof msg['text'] === 'string' ? { type: 'post', from, text: msg['text'] } : undefined

const admitCart = (msg: Wire): Json | undefined => {
  switch (msg.type) {
    case 'add': {
      const item = msg['item']
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
      const { name, price } = item
      return typeof name === 'string' && typeof price === 'number' ? { type: 'add', item: { name, price } } : undefined
    }
    case 'remove':
      return typeof msg['name'] === 'string' ? { type: 'remove', name: msg['name'] } : undefined
    case 'checkout':
      return { type: 'checkout' }
    default:
      return undefined
  }
}

interface Gauge {
  live: number
  peak: number
}

/** The process, counting its live instances; the count is what per-process heap divides by. */
const counted = <T, In, A>(proc: Proc<T, In, A>, gauge: Gauge): Proc<T, In, A> =>
  async function* (self, args) {
    gauge.live++
    gauge.peak = Math.max(gauge.peak, gauge.live)
    try {
      return yield* proc(self, args)
    } finally {
      gauge.live--
    }
  }

const startHosts = async (rooms: Gauge, carts: Gauge) => {
  const chat = await serve({ room: define(counted(room, rooms), { evict: 3_600_000 }) }, {
    allowedOrigins: loopback,
    scope: (request, reg) => {
      const from = /^[\w-]{1,24}$/.test(query(request, 'name')) ? query(request, 'name') : 'guest'
      return {
        lookup: (name: string, args: unknown) => {
          if (name !== 'room') throw new Error(`not exposed: ${name}`)
          return reg.lookup('room', roomArgs(args))
        },
        admit: (_name, msg) => admitPost(msg, from),
        calls: { room: [] },
      }
    },
    maxWatchesPerConnection: 64,
    // every soak client shares one address, and chat has no principal to key by
    lookupRate: { max: 10_000, perMs: 1_000 },
  })
  const userOf = (request: IncomingMessage): string | undefined => {
    const token = query(request, 'token')
    return /^soak-\d+$/.test(token) ? `user-${token.slice(5)}` : undefined
  }
  const shop = await serve({ cart: define(counted(cart, carts), { evict: 60_000 }) }, {
    allowedOrigins: loopback,
    authorize: (request) => userOf(request) !== undefined,
    scope: (request, reg) => {
      const userId = userOf(request)
      if (userId === undefined) throw new Error('unauthorized')
      return {
        lookup: (name: string) => {
          if (name !== 'cart') throw new Error(`not exposed: ${name}`)
          return reg.lookup('cart', { userId })
        },
        admit: (_name, msg) => admitCart(msg),
        calls: { cart: ['checkout'] },
        principal: userId,
      }
    },
    maxWatchesPerConnection: 4,
  })
  return { chat, shop }
}

// ---------- the load (child process) ----------

interface LoadStats {
  connections: number
  posts: number
  adds: number
  checkouts: number
  errors: number
}

async function runLoad(opts: Map<string, string>): Promise<void> {
  // browsers send an Origin; the hosts refuse a socket without one
  const Originating = class extends WebSocket {
    constructor(url: string) {
      super(url, { origin: ORIGIN })
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = Originating

  const chatUrl = opts.get('chat-url')!
  const shopUrl = opts.get('shop-url')!
  const rooms = count(opts.get('rooms'), 200)
  const users = count(opts.get('users'), 100)
  const stats: LoadStats = { connections: 0, posts: 0, adds: 0, checkouts: 0, errors: 0 }
  let running = true
  process.on('message', (msg) => {
    if (msg === 'stop') running = false
  })

  /** One visit: `act` every 0.5 to 1.5 s for 2 to 20 s, then disconnect. A false from `act` ends it early as an error. */
  const visit = async (link: { close(): void }[], act: () => Promise<boolean>): Promise<void> => {
    stats.connections++
    const end = Date.now() + 2_000 + Math.random() * 18_000
    while (running && Date.now() < end) {
      await sleep(500 + Math.random() * 1_000)
      if (!await act()) {
        stats.errors++
        break
      }
    }
    for (const part of link) part.close()
  }

  const chatter = async (i: number): Promise<void> => {
    while (running) {
      const transport = webSocketTransport(`${chatUrl}?name=soak-${i}`)
      const conn = connect<ChatSchema>(transport)
      const r = conn.lookup('room', { name: `room-${pick(rooms)}` })
      await visit([conn, transport], async () => {
        if (r.error !== undefined) return false
        if (r() === undefined) return true
        r.cast({ type: 'post', from: 'ignored', text: `line ${stats.posts} from soak-${i}` })
        stats.posts++
        return true
      })
    }
  }

  const shopper = async (): Promise<void> => {
    while (running) {
      const transport = webSocketTransport(`${shopUrl}?token=soak-${pick(users)}`)
      const conn = connect<Shop>(transport)
      const c = conn.lookup('cart', { userId: 'ignored' })
      await visit([conn, transport], async () => {
        if (c.error !== undefined) return false
        if (c() === undefined) return true
        if (Math.random() < 0.1) {
          try {
            await c.call({ type: 'checkout' })
            stats.checkouts++
          } catch {
            return false
          }
        } else {
          c.cast({ type: 'add', item: { name: `item-${pick(20)}`, price: 1 + pick(50) } })
          stats.adds++
        }
        return true
      })
    }
  }

  const report = setInterval(() => process.send?.(stats), 1_000)
  await Promise.all([
    ...Array.from({ length: count(opts.get('chat-clients'), 100) }, (_, i) => chatter(i)),
    ...Array.from({ length: count(opts.get('cart-clients'), 50) }, () => shopper()),
  ])
  clearInterval(report)
  process.send?.(stats, () => process.exit(0))
}

// ---------- sampling (this process) ----------

const gc = (globalThis as { gc?: (opts?: { execution: 'async' }) => Promise<void> | void }).gc

// heapUsed counts garbage until a full collection has run; two async passes
// also reclaim what the first one's finalizers released
const settle = async (): Promise<number> => {
  for (let i = 0; i < 5; i++) await sleep(0)
  await gc?.({ execution: 'async' })
  await gc?.({ execution: 'async' })
  return process.memoryUsage().heapUsed
}

interface Sample {
  at: number
  heap: number
  rss: number
  sessions: number
  processes: number
  load: LoadStats
}

const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`
const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`
const clock = (ms: number): string => {
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** Least-squares slope of heap over time, in bytes per minute. */
const slope = (samples: readonly Pick<Sample, 'at' | 'heap'>[]): number => {
  const n = samples.length
  if (n < 2) return 0
  const mx = samples.reduce((s, p) => s + p.at, 0) / n
  const my = samples.reduce((s, p) => s + p.heap, 0) / n
  const num = samples.reduce((s, p) => s + (p.at - mx) * (p.heap - my), 0)
  const den = samples.reduce((s, p) => s + (p.at - mx) ** 2, 0)
  return den === 0 ? 0 : (num / den) * 60_000
}

async function runSoak(opts: Map<string, string>): Promise<void> {
  if (gc === undefined) throw new Error('soak: run node with --expose-gc')
  const duration = parseDuration(opts.get('duration') ?? '10m')
  const every = parseDuration(opts.get('sample') ?? '30s')
  const warmup = opts.has('warmup') ? parseDuration(opts.get('warmup')!) : Math.min(duration / 4, 300_000)

  const baseline = await settle()
  const rooms: Gauge = { live: 0, peak: 0 }
  const carts: Gauge = { live: 0, peak: 0 }
  const { chat, shop } = await startHosts(rooms, carts)

  let load: LoadStats = { connections: 0, posts: 0, adds: 0, checkouts: 0, errors: 0 }
  const child = fork(fileURLToPath(import.meta.url), [
    '--role', 'load', '--chat-url', chat.url, '--shop-url', shop.url,
    ...['rooms', 'users', 'chat-clients', 'cart-clients'].flatMap((k) => opts.has(k) ? [`--${k}`, opts.get(k)!] : []),
  ], { execArgv: process.execArgv.filter((a) => a !== '--expose-gc') })
  child.on('message', (msg) => {
    load = msg as LoadStats
  })
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()))

  console.log(`soak: ${clock(duration)} of load, sampling every ${clock(every)}, warmup ${clock(warmup)}; baseline heap ${mb(baseline)}`)
  console.log('time      heap       rss        sessions  processes  connections  messages')
  const start = Date.now()
  const samples: Sample[] = []
  const take = async (): Promise<Sample> => {
    const heap = await settle()
    const sample: Sample = {
      at: Date.now() - start,
      heap,
      rss: process.memoryUsage().rss,
      sessions: chat.sessions() + shop.sessions(),
      processes: rooms.live + carts.live,
      load,
    }
    const messages = load.posts + load.adds + load.checkouts
    console.log(
      `${clock(sample.at).padEnd(10)}${mb(heap).padEnd(11)}${mb(sample.rss).padEnd(11)}${String(sample.sessions).padEnd(10)}` +
        `${String(sample.processes).padEnd(11)}${String(load.connections).padEnd(13)}${messages}`,
    )
    return sample
  }

  while (Date.now() - start < duration) {
    await sleep(Math.min(every, duration - (Date.now() - start)))
    samples.push(await take())
  }

  child.send('stop')
  await exited
  for (let i = 0; i < 400 && chat.sessions() + shop.sessions() > 0; i++) await sleep(25)
  const idle = await take()
  await chat.close()
  await shop.close()
  const closed = await settle()

  // ---------- verdict ----------

  const steady = samples.filter((s) => s.at >= warmup)
  const first = steady[0]
  const last = steady.at(-1)
  const peak = rooms.peak + carts.peak
  console.log('')
  console.log(`load: ${load.connections} connections, ${load.posts} posts, ${load.adds} adds, ${load.checkouts} checkouts, ${load.errors} client errors`)
  console.log(`processes: ${rooms.peak} rooms and ${carts.peak} carts at peak; ${idle.processes} live after the load`)
  console.log(`heap: baseline ${mb(baseline)}, max under load ${mb(Math.max(...samples.map((s) => s.heap)))}, idle ${mb(idle.heap)}, closed ${mb(closed)}`)
  console.log(`idle hosts: ${kb((idle.heap - baseline) / Math.max(1, idle.processes))} per live process (full rooms and carts, not idle ones)`)

  let ok = load.errors === 0
  if (first === undefined || last === undefined || first === last) {
    console.log('drift: too few samples after the warmup to judge; lengthen --duration or shorten --sample')
    ok = false
  } else {
    const drift = (last.heap - first.heap) / Math.max(1, last.processes)
    console.log(`drift after warmup: ${kb(last.heap - first.heap)} total, ${kb(drift)} per live process, slope ${kb(slope(steady))}/min`)
    ok &&= drift <= BUDGET_BYTES_PER_ROOM
  }
  const residue = (closed - baseline) / Math.max(1, peak)
  console.log(`after close: ${kb(closed - baseline)} above baseline, ${kb(residue)} per process ever live at once`)
  ok &&= residue <= BUDGET_BYTES_PER_ROOM
  console.log(`budget ${kb(BUDGET_BYTES_PER_ROOM)} per process: ${ok ? 'inside' : 'OUTSIDE'}`)
  process.exitCode = ok ? 0 : 1
}

// ---------- entry ----------

const opts = flags(process.argv.slice(2))
if (opts.get('role') === 'load') await runLoad(opts)
else await runSoak(opts)
