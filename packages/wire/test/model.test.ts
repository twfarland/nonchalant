// Replays the M4 model's traces (spec/quint/traces/*.itf.json, from
// spec/quint/wire.qnt) through the real connect() and expose() over a manual
// memoryPair. Each model action becomes the one call that does it; the real
// system then settles with nothing in flight moving, and every observable is
// checked against the model's state: both channels message by message, the
// facade's value and stale flag, every call's outcome, and the host process.

import { describe, it, expect } from 'vitest'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { applyPatch, define, registry } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
import { readTrace, type Value } from '../../../test/itf.ts'
import { connect } from '../src/client.ts'
import { expose } from '../src/host.ts'
import { decodeClient, decodeHost, isRecord, type ClientMsg, type HostMsg } from '../src/protocol.ts'
import { memoryPair, type Transport, type TransportHandlers } from '../src/transport.ts'
import { hostView, logProc, type LogMsg, type Logs, type LogState } from './log.ts'

/** The model's Q in its `small` instance (wire.qnt), which every committed trace comes from. */
const Q = 2

// every process loop here runs on microtasks, which drain before each macrotask
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const quiesce = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) await tick()
}

// ---------- reading the model's state ----------

type Rec = { [field: string]: Value }
type Variant = { tag: string; value: Value }

const rec = (v: Value | undefined): Rec => v as Rec
const variant = (v: Value): Variant => v as unknown as Variant
const nums = (v: Value | undefined): number[] => v as number[]
const strip = (state: Record<string, Value>): Record<string, Value> =>
  Object.fromEntries(Object.entries(state).map(([k, v]) => [k.slice(k.lastIndexOf(':') + 1), v]))

/** JSON with sorted keys, so two spellings of one message compare equal. */
const words = (o: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))))

/** A model message as plain words, with call ids rewritten to the ids the wire carries. */
const modelMsg = (m: Value, wireId: (id: number) => number | undefined): string => {
  const { tag, value } = variant(m)
  const r = typeof value === 'number' ? { ref: value } : rec(value)
  const isCall = tag === 'CallM' || tag === 'Reply' || tag === 'CallRaise'
  return words({ ...r, ...(isCall ? { id: wireId(r['id'] as number) } : {}), op: tag })
}

const refNo = (ref: string): number => Number(ref.slice(ref.lastIndexOf(':') + 1))

const clientWords = (m: ClientMsg): string => {
  const ref = refNo(m.ref)
  switch (m.op) {
    case 'lookup':
      return words({ op: 'Lookup', ref })
    case 'cast':
      return words({ id: (m.msg as { id: number }).id, ref, op: 'CastM' })
    case 'call':
      return words({ id: m.id, ref, op: 'CallM' })
    case 'exit':
      return words({ op: 'Exit', ref })
  }
}

/** Does a real host message say what the model's does? Yields compare by effect, not bytes. */
const sameHost = (m: HostMsg, model: Value, wireId: (id: number) => number | undefined): boolean => {
  const { tag, value } = variant(model)
  const r = typeof value === 'number' ? { ref: value } : rec(value)
  if (refNo(m.ref) !== r['ref']) return false
  switch (m.op) {
    case 'yield':
      if (tag === 'Full') return JSON.stringify(applyPatch(null, m.patch)) === JSON.stringify({ log: r['s'] })
      if (tag === 'Delta') return JSON.stringify(applyPatch({ log: nums(r['base']) }, m.patch)) === JSON.stringify({ log: r['s'] })
      return false
    case 'reply':
      return tag === 'Reply' && m.id === wireId(r['id'] as number) && m.value === r['n']
    case 'raise': {
      const id = isRecord(m.error) ? m.error['id'] : undefined
      if (tag === 'CallRaise') return id === wireId(r['id'] as number)
      return tag === 'Raise' && id === undefined
    }
    case 'done':
      return tag === 'Done'
  }
}

// ---------- the replay ----------

type Outcome = { state: 'pending' } | { state: 'resolved'; value: unknown } | { state: 'rejected' }

const replay = async (file: string): Promise<number> => {
  const steps = readTrace(file)
  const link = memoryPair({ manual: true, disconnected: true })
  let closing = false
  let clientHandlers: TransportHandlers | undefined
  // a socket that is closing drops what the client sends; neither end has seen close yet
  const clientEnd: Transport = {
    send: (data) => {
      if (!closing) link.client.send(data)
    },
    subscribe: (h) => {
      clientHandlers = h
      return link.client.subscribe(h)
    },
  }
  const view = hostView()
  const reg = registry({ log: define(logProc(view)) })
  const stopHost = expose(reg, link.host)
  const conn = connect<Logs>(clientEnd, { castQueue: Q })
  let facade: Process<LogState | undefined, LogMsg> | undefined
  const calls = new Map<number, Outcome>()
  const wireIds = new Map<number, number>()
  let wireCalls = 0

  try {
    for (const [i, step] of steps.entries()) {
      const before = i === 0 ? undefined : strip(steps[i - 1]!.state)
      const s = strip(step.state)
      const client = rec(s['client'])
      const where = `${file.slice(file.lastIndexOf('trace-'))} step ${i} (${step.action})`

      switch (step.action) {
        case 'init':
          break
        case 'ClientLookup': {
          const next = conn.lookup('log')
          expect(next, where).not.toBe(facade)
          facade = next
          break
        }
        case 'ClientCast':
          facade!.cast({ type: 'add', id: client['casts'] as number })
          break
        case 'ClientCall': {
          const id = client['calls'] as number
          if (rec(before!['client'])['connected'] === true) wireIds.set(id, ++wireCalls)
          calls.set(id, { state: 'pending' })
          facade!.call({ type: 'get' }).then(
            (value) => calls.set(id, { state: 'resolved', value }),
            () => calls.set(id, { state: 'rejected' }),
          )
          break
        }
        case 'ClientDispose':
          ;(facade as unknown as Disposable)[Symbol.dispose]()
          break
        case 'HostAdd':
          reg.lookup('log').cast({ type: 'add', id: 0 })
          break
        case 'HostCrash':
          reg.lookup('log').cast({ type: 'crash' })
          break
        case 'HostStop':
          reg.lookup('log').cast({ type: 'stop' })
          break
        case 'DeliverToHost':
          expect(link.deliver('host'), where).toBe(true)
          break
        case 'DeliverToClient':
          expect(link.deliver('client'), where).toBe(true)
          break
        case 'StartClosing':
          closing = true
          break
        case 'Disconnect':
          closing = false
          link.disconnect()
          break
        case 'Reconnect':
          link.reconnect()
          break
        case 'Reopen':
          clientHandlers!.open!() // a bus host announcing: open with no close before it
          break
        case 'Idle':
          break
        default:
          throw new Error(`${where}: no mapping for this action`)
      }
      await quiesce()

      // both channels, message by message
      const net = rec(s['net'])
      const wireId = (id: number): number | undefined => wireIds.get(id)
      expect(link.inFlight('host').map((d) => clientWords(decodeClient(d)!)), `${where}: client → host`)
        .toStrictEqual((net['c2h'] as Value[]).map((m) => modelMsg(m, wireId)))
      const h2c = link.inFlight('client').map((d) => decodeHost(d)!)
      const modelH2c = net['h2c'] as Value[]
      expect(h2c.length, `${where}: host → client`).toBe(modelH2c.length)
      h2c.forEach((m, k) => expect(sameHost(m, modelH2c[k]!, wireId), `${where}: host → client #${k} ${JSON.stringify(m)}`).toBe(true))

      // the facade
      if (facade !== undefined) {
        const value = variant(client['value']!)
        expect(facade(), `${where}: value`).toStrictEqual(value.tag === 'Has' ? { log: value.value } : undefined)
        expect(facade.stale, `${where}: stale`).toBe(client['stale'])
      }

      // every call
      const ghost = rec(s['ghost'])
      const resolved = ghost['resolved'] as Map<Value, Value>
      const rejected = nums(ghost['rejected'])
      for (const [id, outcome] of calls) {
        const expected: Outcome = resolved.has(id)
          ? { state: 'resolved', value: resolved.get(id) }
          : rejected.includes(id)
            ? { state: 'rejected' }
            : { state: 'pending' }
        expect(outcome, `${where}: call ${id}`).toStrictEqual(expected)
      }

      // the host process
      const host = rec(s['host'])
      expect(view.alive, `${where}: host alive`).toBe(host['alive'])
      if (view.alive) expect(view.log, `${where}: host log`).toStrictEqual(host['log'])
      expect(view.received, `${where}: casts received`).toStrictEqual(ghost['received'])
    }
  } finally {
    conn.close()
    stopHost()
    reg.evict('log')
  }
  return steps.length
}

describe('the M4 model, replayed against the code', () => {
  const dir = fileURLToPath(new URL('../spec/quint/traces/', import.meta.url))
  const files = readdirSync(dir).filter((f) => f.endsWith('.itf.json')).sort()

  it('has committed traces to replay', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  for (const f of files) {
    it(`${f}: every step leaves the code where the model is`, async () => {
      const n = await replay(dir + f)
      expect(n).toBeGreaterThan(1)
    })
  }
})
