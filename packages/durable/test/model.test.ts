// Replays the model's traces (spec/traces/, written by spec/traces.ts from
// spec/durable.qnt) through the real durable() over memoryStore, and after
// every step compares what the code did with what the model says it does: the
// store's epoch, log, cursor, snapshot, step table, answer, dead letters and
// wake time; which activations are live and how the ended ones ended; every
// caller's outcome; and how many times each effect ran.
//
// The model's actions map onto the code one to one. A host is a slot holding
// one spawned instance, and the activation it is running: each run of the
// body is one, so a `reclaim` (the instance loading again to journal casts a
// fence refused) starts a new activation in the same slot, at the load the
// store holds until the trace says. `crash` and `evict` dispose the instance. The store wrapper
// holds each effect's record between `runEffect` (fn ran) and `recordStep`
// (the write goes on), so a crash can land between them, and each cast's
// append between `sendCast` and `appendCast`, so an eviction can. Each
// activation's `self.busy()` holds are counted, and compared with the
// model's durable hold: a registry evicts only what holds nothing. The process under test waits at
// a gate before each step and after its last, so the trace decides when it
// steps, replies, asks for its next message, or throws.
//
// The `tx-` traces come from durable_tx.qnt (M2). There step 0 is `d.local`
// over memoryTxStore, whose transaction also bumps a per-message row (the
// model's `localWrites`), and step 1 is a `d.call` to a real durable
// receiver under the step's callId; its journal and answers are the model's
// `rxJournaled` and `rxAnswered`.

import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from '@nonchalant/core'
import type { Call, Cast, Json, Proc, Process } from '@nonchalant/core'
import { durable, memoryStore, memoryTxStore, scheduler, Fenced, type DurableProc, type DurableTxProc, type MemoryTx, type MemoryTxStore, type Scheduler, type Store, type TransactionalStore } from '../src/index.ts'
import { settle } from './rig.ts'

// ---------- the model's sizes ----------

const KEY = 'k'
const CALL_ID = 'c'
const STEPS = 2
const MAX_ATTEMPTS = 2
const R = 3 // redeliverAfter
const LEASE = 2
const NONE = -1
const MAX_RECLAIMS = 1

type Host = 'h1' | 'h2'
const HOSTS: readonly Host[] = ['h1', 'h2']
const hostOf = (sch: string): Host => (sch === 's1' ? 'h1' : 'h2')

// ---------- the trace format (spec/traces.ts) ----------

type ModelStore = { epoch: number; appended: number; cursor: number; snapshot: number[]; msgs: number[]; steps: number[][]; answer: number; dead: number[]; wake: number }
type ModelAct = { live: boolean; id: number; epoch: number; handling: number; stage: string; idx: number; inflight: boolean; replies: number[]; outcome: string; newest: boolean; broken: boolean; accepted: number; rescued: number; queued: boolean }
type ModelCall = { act: number; st: string; value: number }
type ModelTx = { writes: number[][]; journaled: number[][]; answered: number[] }
type State = { store: ModelStore; h1: ModelAct; h2: ModelAct; calls: ModelCall[]; runs: number[][]; reported: number; now: number; drainFor: number; tx?: ModelTx }
type Row = Partial<State> & { a: string; p: Record<string, string | number | boolean> }

const here = dirname(fileURLToPath(import.meta.url))
const dir = join(here, '..', 'spec', 'traces')
const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()

// ---------- the process under test ----------

type Msg = Cast<{ type: 'cast'; m: number }> | Call<{ type: 'call'; m: number; callId: string }, number>
type Command = { do: 'go' } | { do: 'throw inside' } | { do: 'reply'; value: number } | { do: 'next' }
type Note = Call<{ type: 'note'; callId: string }, number>

/** One activation's side of the handshake with the driver. */
class Gate {
  newest = false
  took: number | undefined
  private waiter: { resolve: (c: Command) => void; reject: (e: unknown) => void } | undefined

  get open(): boolean {
    return this.waiter !== undefined
  }

  wait(signal: AbortSignal): Promise<Command> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      this.waiter = { resolve, reject }
    })
  }

  send(cmd: Command | 'throw'): void {
    const w = this.waiter
    if (w === undefined) throw new Error('the process is not at a gate')
    this.waiter = undefined
    if (cmd === 'throw') w.reject(new Error('boom'))
    else w.resolve(cmd)
  }
}

type Args = { host: Host; instance: number }

/**
 * Without a receiver, every step is a plain step; with one, step 0 is local
 * and step 1 calls it. `begin` is told of each activation as its body starts,
 * and `end` as it closes.
 */
const proc = (begin: (host: Host) => [number, Gate], end: (id: number) => void, ran: string[], rx: Process<number | undefined, Note> | undefined): DurableTxProc<number[], Msg, Args, MemoryTx> =>
  async function* (self, { host }, d) {
    const [id, gate] = begin(host)
    try {
      yield* body(self, d, gate, ran, rx)
    } finally {
      end(id)
    }
  }

async function* body(self: Parameters<DurableTxProc<number[], Msg, Args, MemoryTx>>[0], d: Parameters<DurableTxProc<number[], Msg, Args, MemoryTx>>[2], gate: Gate, ran: string[], rx: Process<number | undefined, Note> | undefined): AsyncGenerator<number[]> {
  let s: number[] = d.restored ?? []
  yield s
  const inbox = (gate.newest ? self.latest() : self)[Symbol.asyncIterator]()
  for (;;) {
    const r = await inbox.next()
    if (r.done === true) return
    const msg = r.value
    gate.took = msg.m
    for (let i = 0; i < STEPS; i++) {
      const cmd = await gate.wait(self.signal)
      if (rx === undefined) await d.step(`s${i}`, (key) => (ran.push(key), i))
      else if (i === 0) await d.local('s0', () => {
        if (cmd.do === 'throw inside') throw new Error('boom')
        return 0
      })
      else await d.call('s1', (callId) => (ran.push(callId), rx.call({ type: 'note', callId })))
    }
    for (;;) {
      const cmd = await gate.wait(self.signal)
      if (cmd.do === 'next') break
      if (cmd.do === 'reply' && msg.type === 'call') msg.reply(cmd.value)
    }
    s = [...s, msg.m]
    yield s
  }
}

// ---------- the store, with effect records held ----------

interface Faulty extends TransactionalStore<MemoryTx> {
  /** The last epoch handed out, the last seq appended, and the last commit that landed. */
  seen: { epoch: number; appended: number; cursor: number; snapshot: Json | undefined }
  /** An effect record is waiting for `recordStep`, under this epoch. */
  holding(epoch: number): boolean
  release(epoch: number): void
  /** A cast's append is waiting for `appendCast`, under this epoch. */
  appending(epoch: number): boolean
  releaseAppend(epoch: number): void
  /** The host died: its held record fails, and any later write under its epoch is counted. */
  kill(epoch: number): void
  zombies(): number
  /** The next load is a spawn's; any other is a reclaim, held until `releaseLoad`. */
  expectLoad(): void
  releaseLoad(): void
}

/** Each local step's transaction also bumps its message's row in 'writes', and reports the run. */
function faulty(inner: MemoryTxStore, ranLocal: (key: string) => void): Faulty {
  const held = new Map<number, { go: () => void; fail: (e: unknown) => void }>()
  const appends = new Map<number, { go: () => void; fail: (e: unknown) => void }>()
  const dead = new Set<number>()
  let zombies = 0
  let expected = 0
  const reclaims: (() => void)[] = []
  const seen: Faulty['seen'] = { epoch: 0, appended: 0, cursor: 0, snapshot: undefined }
  const guard = (epoch: number): void => {
    if (!dead.has(epoch)) return
    zombies++
    throw new Error('a write from a host that died')
  }
  return {
    seen,
    holding: (epoch) => held.has(epoch),
    release: (epoch) => {
      const h = held.get(epoch)
      held.delete(epoch)
      h?.go()
    },
    appending: (epoch) => appends.has(epoch),
    releaseAppend: (epoch) => {
      const h = appends.get(epoch)
      appends.delete(epoch)
      h?.go()
    },
    kill: (epoch) => {
      dead.add(epoch)
      held.get(epoch)?.fail(new Error('host died'))
      held.delete(epoch)
      appends.get(epoch)?.fail(new Error('host died'))
      appends.delete(epoch)
    },
    zombies: () => zombies,
    expectLoad: () => void expected++,
    releaseLoad: () => {
      const go = reclaims.shift()
      if (go === undefined) throw new Error('no reclaim is waiting to load')
      go()
    },
    load: async (key) => {
      if (expected > 0) expected--
      else await new Promise<void>((go) => reclaims.push(go))
      const loaded = await inner.load(key)
      seen.epoch = loaded.epoch
      return loaded
    },
    append: async (key, epoch, msg, callId, wakeAt) => {
      guard(epoch)
      // the appender is serialized, so one cast at a time waits here per activation
      if (callId === undefined) await new Promise<void>((go, fail) => appends.set(epoch, { go, fail }))
      const seq = await inner.append(key, epoch, msg, callId, wakeAt)
      seen.appended = seq
      return seq
    },
    pending: (key, cursor) => inner.pending(key, cursor),
    putStep: async (key, epoch, seq, index, name, result, wakeAt) => {
      guard(epoch)
      if (index >= 0) await new Promise<void>((go, fail) => held.set(epoch, { go, fail }))
      return inner.putStep(key, epoch, seq, index, name, result, wakeAt)
    },
    steps: (key, seq) => inner.steps(key, seq),
    stepTx: async (key, epoch, seq, index, name, fn) => {
      guard(epoch)
      return inner.stepTx(key, epoch, seq, index, name, (tx) => {
        const result = fn(tx)
        tx.set('writes', String(seq), ((tx.get('writes', String(seq)) as number | undefined) ?? 0) + 1)
        ranLocal(`${key}#${seq}#${index}`)
        return result
      })
    },
    commit: async (key, epoch, c) => {
      guard(epoch)
      await inner.commit(key, epoch, c)
      seen.cursor = c.cursor
      seen.snapshot = c.snapshot
    },
    result: (key, callId) => inner.result(key, callId),
    due: (now, until, limit) => inner.due(now, until, limit),
  }
}

// ---------- one trace ----------

type Ended = 'crashed' | 'fenced' | 'crashedFenced' | 'evicted'

const receiver: DurableProc<number, Note, void> = async function* (self, _args, d) {
  let n = d.restored ?? 0
  yield n
  for await (const msg of self) {
    n++
    msg.reply(n)
    yield n
  }
}

/** The receiver of a tx trace, on a store of its own that counts what it journals per sender seq. */
function receiving(): { rx: Process<number | undefined, Note>; journaled: Map<number, number>; store: Store } {
  const rxInner = memoryStore()
  const journaled = new Map<number, number>()
  const store: Store = {
    ...rxInner,
    append: (key, epoch, msg, callId, wakeAt) => {
      const seq = Number(callId?.split('#')[1])
      journaled.set(seq, (journaled.get(seq) ?? 0) + 1)
      return rxInner.append(key, epoch, msg, callId, wakeAt)
    },
  }
  return { rx: spawn(durable(receiver, { store, key: () => 'rx' }), undefined), journaled, store }
}

async function replay(rows: Row[], where: string, withTx: boolean): Promise<void> {
  let clock = 0
  const inner = memoryTxStore(() => clock)
  const ran: string[] = []
  const store = faulty(inner, (key) => ran.push(key))
  const gates = new Map<number, Gate>()
  const rcv = withTx ? receiving() : undefined
  let lost = 0
  const ended = new Map<number, Ended>() // by activation
  const closed = new Set<number>() // activations whose body has closed
  const holds = new Map<number, number>() // by instance
  let activations = 0
  const begin = (host: Host): [number, Gate] => {
    const id = ++activations
    const gate = new Gate()
    gate.newest = slots[host]!.newest
    gates.set(id, gate)
    slots[host]!.id = id
    return [id, gate]
  }
  const run = durable(proc(begin, (id) => void closed.add(id), ran, rcv?.rx), {
    store, key: () => KEY, now: () => clock, maxAttempts: MAX_ATTEMPTS, redeliverAfter: R, maxReclaims: MAX_RECLAIMS, onLost: () => void lost++,
  })

  // an activation that ends records how: returning is a fence, throwing a crash
  const hosted: Proc<number[], Msg, Args> = async function* (self, args) {
    const counted = {
      ...self,
      busy: (): Disposable => {
        const hold = self.busy()
        holds.set(args.instance, (holds.get(args.instance) ?? 0) + 1)
        let released = false
        return {
          [Symbol.dispose]: () => {
            if (released) return
            released = true
            holds.set(args.instance, holds.get(args.instance)! - 1)
            hold[Symbol.dispose]()
          },
        }
      },
    }
    // an activation that closes without its instance throwing was fenced
    try {
      yield* run(counted, args)
    } catch (e) {
      const id = slots[args.host]?.id
      if (id !== undefined && !ended.has(id)) ended.set(id, e instanceof Fenced ? 'crashedFenced' : 'crashed')
      throw e
    }
  }

  type Slot = { instance: number; id: number | undefined; newest: boolean; p: Process<number[] | undefined, Msg> }
  const slots: Record<Host, Slot | undefined> = { h1: undefined, h2: undefined }
  let spawned = 0
  const activate = (h: Host, newest: boolean): void => {
    const instance = ++spawned
    store.expectLoad()
    const slot: Slot = { instance, id: undefined, newest, p: undefined as never }
    slots[h] = slot
    slot.p = spawn(hosted, { host: h, instance })
  }
  const current = (h: Host): number | undefined => slots[h]?.id
  const live = (h: Host): boolean => {
    const id = current(h)
    return id !== undefined && !ended.has(id) && !closed.has(id)
  }
  const outcomeOf = (id: number | undefined): string => (id === undefined ? '' : ended.get(id) ?? (closed.has(id) ? 'fenced' : ''))

  const callers: ModelCall[] = []
  // whether the model's due activates on that host this step
  const wakeAllowed: Record<Host, boolean> = { h1: false, h2: false }
  const schedulers: Record<string, Scheduler> = Object.fromEntries(['s1', 's2'].map((s) => [s, scheduler({
    store,
    wake: () => {
      const h = hostOf(s)
      if (!live(h) && wakeAllowed[h]) activate(h, gates.get(-1)?.newest ?? false)
    },
    interval: 1e9,
    lease: LEASE,
    now: () => clock,
    onError: (e) => {
      throw e
    },
  })]))

  let expected = rows[0] as State
  await settle()

  for (const [n, row] of rows.entries()) {
    const prev = expected
    expected = { ...prev, ...row } as State
    const at = `${where} step ${n} ${row.a} ${JSON.stringify(row.p)}`
    const h = row.p['h'] as Host
    const act = (host: Host): ModelAct => prev[host]
    const gate = (host: Host): Gate => gates.get(current(host)!)!

    switch (row.a) {
      case 'init':
      case 'initFixed':
      case 'step': // goQuiet: the drain begins; nothing happens in the world
      case 'stepAll':
        break
      case 'load':
        activate(h, row.p['newest'] as boolean)
        break
      case 'sendCast':
        slots[h]!.p.cast({ type: 'cast', m: row.p['m'] as number })
        break
      case 'appendCast':
        store.releaseAppend(act(h).epoch)
        break
      case 'reclaim':
        store.releaseLoad()
        break
      case 'sendCall': {
        const k = callers.length
        callers.push({ act: expected.calls[k]!.act, st: 'waiting', value: NONE })
        slots[h]!.p.call({ type: 'call', m: 2, callId: CALL_ID }).then(
          (v) => (callers[k] = { ...callers[k]!, st: 'answered', value: v }),
          () => (callers[k] = { ...callers[k]!, st: 'rejected' }),
        )
        break
      }
      case 'recallStep':
      case 'runEffect':
      case 'runEffectTx':
      case 'stepTx':
        gate(h).send({ do: 'go' })
        break
      case 'txThrow':
        gate(h).send({ do: 'throw inside' })
        break
      case 'recordStep':
        store.release(act(h).epoch)
        break
      case 'reply':
        gate(h).send({ do: 'reply', value: expected[h].replies.at(-1)! })
        break
      case 'askNext':
        gate(h).send({ do: 'next' })
        break
      case 'userThrow':
        gate(h).send('throw')
        break
      case 'crash':
        ended.set(current(h)!, 'crashed')
        store.kill(act(h).epoch)
        slots[h]!.p[Symbol.dispose]()
        break
      case 'evict':
        expect(holds.get(slots[h]!.instance) ?? 0, `${at}: evicted while holding`).toBe(0)
        ended.set(current(h)!, 'evicted')
        slots[h]!.p[Symbol.dispose]()
        break
      case 'tick':
        clock++
        break
      case 'due': {
        const host = hostOf(row.p['sch'] as string)
        wakeAllowed[host] = expected[host].id !== prev[host].id
        gates.set(-1, Object.assign(new Gate(), { newest: row.p['newest'] as boolean }))
        await schedulers[row.p['sch'] as string]!.tick()
        wakeAllowed[host] = false
        break
      }
      default:
        throw new Error(`${at}: no mapping for this action`)
    }
    await settle()
    expect(clock, at).toBe(expected.now)
    await compare(expected, at)
  }

  for (const h of HOSTS) slots[h]?.p[Symbol.dispose]()
  for (const s of Object.values(schedulers)) s[Symbol.dispose]()
  rcv?.rx[Symbol.dispose]()
  await settle()
  expect(store.zombies(), `${where}: writes from dead hosts`).toBe(0)

  async function compare(model: State, at: string): Promise<void> {
    const m = model.store
    const pending = await inner.pending(KEY, store.seen.cursor)
    const steps: number[][] = []
    for (const { seq } of pending) for (const r of await inner.steps(KEY, seq)) steps.push([seq, r.index])
    expect({
      epoch: store.seen.epoch,
      appended: store.seen.appended,
      cursor: store.seen.cursor,
      snapshot: store.seen.snapshot ?? [],
      pending: pending.map((l) => [l.seq, (l.msg as { m: number }).m]),
      steps: steps.sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
      answer: (await inner.result(KEY, CALL_ID)) ?? NONE,
      dead: inner.dead(KEY).map((d) => d.seq).sort(),
      wake: inner.wake(KEY) ?? NONE,
    }, `${at}: the store`).toStrictEqual({
      epoch: m.epoch,
      appended: m.appended,
      cursor: m.cursor,
      snapshot: m.snapshot,
      pending: m.msgs.map((msg, i) => [i + 1, msg]).filter(([seq]) => seq! > m.cursor),
      steps: m.steps.filter(([seq]) => seq! > m.cursor),
      answer: m.answer,
      dead: m.dead,
      wake: m.wake,
    })

    for (const h of HOSTS) {
      const a = model[h]
      const slot = slots[h]
      const id = current(h)
      const observed = {
        live: live(h),
        outcome: live(h) ? '' : outcomeOf(id),
        // where a live activation is: holding an effect's record, at a gate inside a message, or waiting for one
        stage: !live(h) ? 'ended' : store.holding(a.epoch) || gates.get(id!)!.open ? 'handling' : 'waiting',
        inflight: live(h) && store.holding(a.epoch),
        appending: live(h) && store.appending(a.epoch),
        holds: live(h) && (holds.get(slot!.instance) ?? 0) > 0,
        took: live(h) && a.stage === 'handling' ? gates.get(id!)!.took : undefined,
      }
      expect(observed, `${at}: ${h}`).toStrictEqual({
        live: a.live,
        outcome: a.outcome,
        stage: a.stage,
        inflight: a.inflight,
        appending: a.live && a.accepted > 0 && !a.broken,
        holds: a.live && (a.queued || a.stage === 'handling' || (a.accepted > 0 && !a.broken) || a.rescued > 0),
        took: a.live && a.stage === 'handling' ? m.msgs[a.handling - 1] : undefined,
      })
    }

    expect(callers, `${at}: callers`).toStrictEqual(model.calls.slice(0, callers.length))
    expect(model.calls.slice(callers.length).every((c) => c.st === 'unsent'), `${at}: unsent callers`).toBe(true)

    const runs = new Map<string, number>()
    for (const key of ran) {
      const [, seq, index] = key.split('#')
      runs.set(`${seq},${index}`, (runs.get(`${seq},${index}`) ?? 0) + 1)
    }
    if (model.tx !== undefined) {
      const answered: number[] = []
      for (let seq = 1; seq <= 4; seq++) if ((await rcv!.store.result('rx', `${KEY}#${seq}#1`)) !== undefined) answered.push(seq)
      expect({
        writes: [...inner.table('writes')].map(([seq, n]) => [Number(seq), 0, n as number]).sort((a, b) => a[0]! - b[0]!),
        journaled: [...rcv!.journaled].map(([seq, n]) => [seq, n]).sort((a, b) => a[0]! - b[0]!),
        answered,
      }, `${at}: local writes and the receiver`).toStrictEqual(model.tx)
    }

    expect(lost, `${at}: casts handed to onLost`).toBe(model.reported)
    expect([...runs].sort(), `${at}: effect runs`).toStrictEqual(model.runs.map(([seq, idx, count]) => [`${seq},${idx}`, count]).sort())
  }
}

// ---------- the traces ----------

describe('the model’s traces, replayed through durable()', () => {
  for (const file of files) {
    const { traces } = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { traces: Row[][] }
    it(`${file}: every step lands where the model says (${traces.length} traces)`, async () => {
      for (const [i, rows] of traces.entries()) await replay(rows, `${file}#${i}`, file.startsWith('tx-'))
    })
  }

  it('there are traces to replay, of both models', () => {
    expect(files.filter((f) => !f.startsWith('tx-')).length).toBeGreaterThan(0)
    expect(files.filter((f) => f.startsWith('tx-')).length).toBeGreaterThan(0)
  })
})
