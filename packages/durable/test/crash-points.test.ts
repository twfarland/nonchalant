// Crash-point enumeration: the kill-at-a-point tests, made exhaustive. Each
// scenario runs once clean to count the store writes it makes (N), then 2N
// more times with the host dying just before write k, or just after it lands,
// for every k. A dead host makes no further write; the next activation loads
// the same store, and senders retry what was not accepted. Every run must end
// where the clean run did and keep the journal's invariants (the M1 set in
// spec/durable.qnt), checked here as plain assertions.

import { describe, it, expect } from 'vitest'
import { spawn } from '@nonchalant/core'
import type { Call, Cast, Json, Process } from '@nonchalant/core'
import { durable, memoryStore, memoryTxStore, type DurableCall, type DurableOpts, type DurableProc, type DurableTxProc, type MemoryTx, type MemoryTxStore, type TransactionalStore } from '../src/index.ts'
import { settle } from './rig.ts'
import { RECORDS, emptyLedger, idleJob, job, ledger, refOf, tallyOf, type Clock, type JobArgs, type JobMsg, type JobState, type LedgerMsg, type LedgerState } from '../../../examples/job/job.ts'

const KEY = 'k'

// ---------- a scenario ----------

type AnyCall = { callId: string; reply: (res: never) => void }

interface Scenario<T extends Json, M extends Json | DurableCall, A> {
  name: string
  /** How many store writes the clean run makes. */
  writes: number
  proc: DurableTxProc<T, M, A, MemoryTx>
  args: (world: World) => A
  /** The state the process starts from before anything is committed. */
  seed: T
  opts?: Partial<DurableOpts<T, A>>
  /** Casts the outside sends, each distinct; one not journaled is sent again to the next activation. */
  casts: M[]
  /** Calls the outside makes, retried until answered; `when` holds them back until the state asks. */
  calls: { msg: M; when?: (state: T | undefined) => boolean }[]
  /** What must match the clean run at the end. */
  observe: (state: T | undefined, world: World, tables: MemoryTxStore) => Json
  /** The outside world that outlives every activation (the job's destination). */
  world?: () => World
}

type World = { dispose(): void; ledger?: Process<LedgerState, LedgerMsg>; notes?: Process<string[] | undefined, Note> }

// ---------- the store, with a host that dies at write k ----------

interface Crash { k: number; after: boolean }

interface History {
  writes: number
  deaths: number
  violations: string[]
  /** Effect runs per idempotency key, and the runs whose record never landed because the host died. */
  runs: Map<string, number>
  lost: Map<string, number>
}

function journal(inner: MemoryTxStore, crash: Crash | undefined, onDeath: () => void) {
  const h: History = { writes: 0, deaths: 0, violations: [], runs: new Map(), lost: new Map() }
  const dead = new Set<number>()
  const recorded = new Set<string>()
  const inflight = new Map<string, number>() // effect → the epoch that ran it
  const lostFrom = new Map<string, number>()
  let loaded = 0
  const answers = new Map<string, Json>()
  const commits: number[] = []
  const acked = new Set<number>()
  const deadSeqs = new Set<number>()
  const attempts = new Map<number, number>()
  let appended = 0
  const journaled = new Set<string>()

  const die = (epoch: number): void => {
    dead.add(epoch)
    h.deaths++
    for (const [key, by] of inflight) {
      if (by !== epoch) continue
      h.lost.set(key, (h.lost.get(key) ?? 0) + 1)
      lostFrom.set(key, epoch)
      inflight.delete(key)
    }
    onDeath()
  }

  const check = async (): Promise<void> => {
    const cursor = commits.at(-1) ?? 0
    if ((await inner.pending(KEY, cursor)).length > 0 && inner.wake(KEY) === undefined) h.violations.push('noStrandedWork')
  }

  /** Every write: refused from a dead host, counted, and the host dies around write k. */
  const write = async <R>(epoch: number, op: () => Promise<R>, landed: (r: R) => void): Promise<R> => {
    if (dead.has(epoch)) throw new Error('host died')
    const k = ++h.writes
    if (crash?.k === k && !crash.after) {
      die(epoch)
      throw new Error('host died')
    }
    const r = await op()
    landed(r)
    await check()
    if (crash?.k === k && crash.after) {
      die(epoch)
      throw new Error('host died')
    }
    return r
  }

  const store: TransactionalStore<MemoryTx> = {
    // a local step's fn and its record are one write: the host dies before it or after it, never inside
    stepTx: (key, epoch, seq, index, name, fn) =>
      write(epoch, () => inner.stepTx(key, epoch, seq, index, name, fn), () => void recorded.add(`${key}#${seq}#${index}`)),
    load: async (key) => {
      const l = await inner.load(key)
      loaded = l.epoch
      return l
    },
    pending: (key, cursor) => inner.pending(key, cursor),
    steps: (key, seq) => inner.steps(key, seq),
    result: (key, callId) => inner.result(key, callId),
    due: (now, until, limit) => inner.due(now, until, limit),
    append: (key, epoch, msg, callId, wakeAt) =>
      write(epoch, () => inner.append(key, epoch, msg, callId, wakeAt), (seq) => {
        if (seq <= appended) h.violations.push('seqs increase')
        appended = seq
        journaled.add(JSON.stringify(msg))
      }),
    putStep: (key, epoch, seq, index, name, result, wakeAt) =>
      write(epoch, () => inner.putStep(key, epoch, seq, index, name, result, wakeAt), () => {
        if (index < 0) attempts.set(seq, (attempts.get(seq) ?? 0) + 1)
        else if (!name.endsWith(':deadline')) {
          const step = `${key}#${seq}#${index}`
          recorded.add(step)
          inflight.delete(step)
          // already on its way when the host died, and it landed: not lost after all
          if (lostFrom.get(step) === epoch) h.lost.set(step, h.lost.get(step)! - 1)
        }
      }),
    commit: (key, epoch, c) =>
      write(epoch, () => inner.commit(key, epoch, c), () => {
        if (c.cursor <= (commits.at(-1) ?? 0)) h.violations.push('cursorMonotonic')
        if (c.cursor > appended) h.violations.push('cursorBounded')
        commits.push(c.cursor)
        if (c.dead !== undefined) {
          deadSeqs.add(c.cursor)
          attempts.set(c.cursor, (attempts.get(c.cursor) ?? 0) + 1)
        } else acked.add(c.cursor)
        for (const [callId, answer] of c.results) {
          if (answers.has(callId) && JSON.stringify(answers.get(callId)) !== JSON.stringify(answer)) h.violations.push('answerStable')
          answers.set(callId, answer)
        }
      }),
  }

  return {
    store,
    history: h,
    /** A message the store took: its sender stops resending it. */
    accepted: (msg: unknown): boolean => journaled.has(JSON.stringify(msg)),
    /** A step's fn started: it must not be one already recorded. */
    ran: (key: string): void => {
      if (recorded.has(key)) h.violations.push(`recordedNeverRerun ${key}`)
      h.runs.set(key, (h.runs.get(key) ?? 0) + 1)
      inflight.set(key, loaded)
    },
    /** A caller heard this: it must be what was committed. */
    heard: (callId: string, answer: unknown): void => {
      if (JSON.stringify(answers.get(callId)) !== JSON.stringify(answer)) h.violations.push(`replyAfterCommit ${callId}`)
    },
    end: (maxAttempts: number): void => {
      for (const seq of deadSeqs) if (acked.has(seq)) h.violations.push('ackedXorDead')
      for (const [seq, n] of attempts) if (n > maxAttempts) h.violations.push(`deadLetterBound #${seq}`)
    },
  }
}

// ---------- one run ----------

type Result = { observed: Json; writes: number; history: History; unsettled: number }

async function drive<T extends Json, M extends Json | DurableCall, A>(s: Scenario<T, M, A>, crash: Crash | undefined): Promise<Result> {
  const inner = memoryTxStore()
  const world = s.world?.() ?? { dispose: () => {} }
  let current: { [Symbol.dispose](): void } | undefined
  const j = journal(inner, crash, () => current?.[Symbol.dispose]())
  // a step's fn reports to the journal when it starts, which is what "ran" means
  const proc: DurableTxProc<T, M, A, MemoryTx> = (self, args, d) => s.proc(self, args, {
    ...d,
    step: (name, fn) => d.step(name, (key) => (j.ran(key), fn(key))),
    call: (name, fn) => d.call(name, (key) => (j.ran(key), fn(key))),
  })
  const run = durable(proc, { key: () => KEY, ...s.opts, seed: s.seed, store: j.store })

  const answered = new Map<string, unknown>()
  const asked = new Set<string>() // a caller that has asked once keeps asking, once per activation, until it hears back
  let last: T | undefined
  for (let round = 0; round < 12; round++) {
    const p = spawn(run, s.args(world))
    current = p
    // the scenario's messages are typed as the process takes them, a call's reply included
    const outside = p as unknown as { cast(msg: M): void; call(msg: M): Promise<unknown> }
    for (const msg of s.casts) if (!j.accepted(msg)) outside.cast(msg)
    const thisRound = new Set<string>()
    // drive until a pass sends nothing and the store has gone quiet
    for (let pass = 0; pass < 20; pass++) {
      let before = -1
      while (before !== j.history.writes) {
        before = j.history.writes
        await settle(30)
      }
      let sent = 0
      for (const c of s.calls) {
        const callId = (c.msg as AnyCall).callId
        if (answered.has(callId) || thisRound.has(callId) || (!asked.has(callId) && c.when !== undefined && !c.when(p()))) continue
        sent++
        asked.add(callId)
        thisRound.add(callId)
        outside.call(c.msg).then((v) => {
          j.heard(callId, v)
          answered.set(callId, v)
        }, () => {})
      }
      await settle(30)
      if (sent === 0) break
    }
    const healthy = p.error === undefined && !p.stale
    if (healthy) last = p()
    p[Symbol.dispose]()
    await settle(5)
    const left = (await inner.pending(KEY, 0)).length
    if (healthy && left === 0 && s.calls.every((c) => answered.has((c.msg as AnyCall).callId))) break
  }
  j.end(s.opts?.maxAttempts ?? Infinity)
  const observed = s.observe(last, world, inner)
  world.dispose()
  return { observed, writes: j.history.writes, history: j.history, unsettled: s.calls.filter((c) => !answered.has((c.msg as AnyCall).callId)).length }
}

// ---------- the enumeration ----------

function enumerate<T extends Json, M extends Json | DurableCall, A>(s: Scenario<T, M, A>): void {
  it(`${s.name}: a crash before or after any one write ends where the clean run does, with the invariants intact`, async () => {
    const clean = await drive(s, undefined)
    expect(clean.history.violations).toStrictEqual([])
    expect(clean.unsettled).toBe(0)
    expect([...clean.history.runs.values()].every((n) => n === 1)).toBe(true)
    const n = clean.writes
    expect(n).toBe(s.writes)

    for (let k = 1; k <= n; k++) {
      for (const after of [false, true]) {
        const at = `${s.name}: host dies ${after ? 'after' : 'before'} write ${k} of ${n}`
        const r = await drive(s, { k, after })
        expect(r.history.deaths, `${at}: it died`).toBe(1)
        expect(r.history.violations, at).toStrictEqual([])
        expect(r.unsettled, `${at}: every call answered`).toBe(0)
        expect(r.observed, `${at}: the end state`).toStrictEqual(clean.observed)
        // every effect ran once, plus once for each time the host died with it in flight
        for (const [key, runs] of r.history.runs) expect(runs, `${at}: ${key}`).toBe(1 + (r.history.lost.get(key) ?? 0))
      }
    }
  })
}

// ---------- the scenarios ----------

type Order = Cast<{ type: 'order'; id: number; n: number }>
type Sum = { done: string[]; total: number }

const workflow: DurableProc<Sum, Order, void> = async function* (self, _args, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    const charged = await d.step('charge', () => msg.n * 2)
    await d.sleep('cool', 100)
    const shipped = await d.step('ship', async () => msg.n + 1)
    s = { done: [...s.done, `${msg.id}:${charged}:${shipped}`], total: s.total + charged + shipped }
    yield s
  }
}

// every read of the clock is half a second later, so a journaled deadline has always passed on replay
let tick = 0
const clockwork = (): number => (tick += 500)

type Vault = { reserved: number; receipts: string[] }
type VaultMsg = Call<{ type: 'reserve'; amount: number; callId: string }, string>

const vault: DurableProc<Vault, VaultMsg, void> = async function* (self, _args, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    const receipt = await d.step('reserve', (key) => `receipt-${key}`)
    s = { reserved: s.reserved + msg.amount, receipts: [...s.receipts, receipt] }
    msg.reply(receipt)
    yield s
  }
}

type Add = Cast<{ type: 'add'; id: number; n: number }>
const adder: DurableProc<{ total: number }, Add, void> = async function* (self, _args, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    const n = await d.step('read', () => msg.n)
    if (n < 0) throw new Error(`cannot add ${n}`)
    s = { total: s.total + n }
    yield s
  }
}

/** A clock whose waits end on the next turn, so a job runs to its end under settle(). */
const prompt: Clock = {
  now: () => 0,
  sleep: (_ms, signal) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const onAbort = (): void => {
        clearImmediate(timer)
        reject(signal.reason)
      }
      const timer = setImmediate(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
      signal.addEventListener('abort', onAbort, { once: true })
    }),
}

const jobWorld = (): World => {
  const dest = spawn(ledger, undefined, { initial: emptyLedger })
  return { ledger: dest, dispose: () => dest[Symbol.dispose]() }
}

type Note = Call<{ type: 'note'; id: string; callId: string }, number>
type Pay = Cast<{ type: 'pay'; id: string; amount: number }>

const notes: DurableProc<string[], Note, void> = async function* (self, _args, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    s = [...s, msg.id]
    msg.reply(s.length)
    yield s
  }
}

/** Debits a local row, then tells another durable process under the notify step's callId. */
const payer: DurableTxProc<{ paid: string[] }, Pay, { notes: Process<string[] | undefined, Note> }, MemoryTx> = async function* (self, { notes }, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    await d.local('debit', (tx) => {
      tx.set('accounts', 'a', ((tx.get('accounts', 'a') as number | undefined) ?? 100) - msg.amount)
      tx.set('applied', msg.id, ((tx.get('applied', msg.id) as number | undefined) ?? 0) + 1)
      return null
    })
    await d.call('notify', (callId) => notes.call({ type: 'note', id: msg.id, callId }))
    s = { paid: [...s.paid, msg.id] }
    yield s
  }
}

const notesWorld = (): World => {
  const rx = spawn(durable(notes, { store: memoryStore(), key: () => 'notes', seed: [] }), undefined)
  return { notes: rx, dispose: () => rx[Symbol.dispose]() }
}

describe('crash-point enumeration', () => {
  enumerate({
    name: 'a local write, then a call to another process',
    writes: 12,
    proc: payer,
    args: (w) => ({ notes: w.notes! }),
    seed: { paid: [] },
    casts: [1, 2, 3].map((n): Pay => ({ type: 'pay', id: `p${n}`, amount: n })),
    calls: [],
    // every write applied once, and the receiver told of each once
    observe: (s, w, tables) => ({ state: s ?? null, applied: [...tables.table('applied').values()], account: tables.table('accounts').get('a') ?? null, notes: w.notes!() ?? null }),
    world: notesWorld,
  })

  enumerate({
    name: 'steps and a journaled sleep',
    writes: 15,
    proc: workflow,
    args: () => undefined,
    seed: { done: [], total: 0 },
    opts: { now: clockwork },
    casts: [1, 2, 3].map((id): Order => ({ type: 'order', id, n: id })),
    calls: [],
    observe: (s) => s ?? null,
  })

  enumerate({
    name: 'durable calls',
    writes: 9,
    proc: vault,
    args: () => undefined,
    seed: { reserved: 0, receipts: [] },
    casts: [],
    calls: [3, 5, 7].map((amount, i) => ({ msg: { type: 'reserve', amount, callId: `order-${i}` } as VaultMsg })),
    observe: (s) => s ?? null,
  })

  enumerate({
    name: 'a poison message under maxAttempts',
    writes: 10,
    proc: adder,
    args: () => undefined,
    seed: { total: 0 },
    opts: { maxAttempts: 2 },
    casts: [2, -1, 5].map((n, id): Add => ({ type: 'add', id, n })),
    calls: [],
    observe: (s) => s ?? null,
  })

  enumerate<JobState, JobMsg, JobArgs>({
    name: 'the import job',
    writes: 42,
    proc: job,
    args: (w) => ({ id: 'import', site: { clock: prompt, ledger: w.ledger! } }),
    seed: idleJob,
    casts: [{ type: 'start' }],
    calls: [{ msg: { type: 'decide', ok: true, callId: 'gate-1', reply: () => {} }, when: (s) => s?.status === 'waiting' }],
    observe: (s, w) => {
      const dest = w.ledger!()
      return {
        status: s?.status ?? null,
        items: s?.items.map((item) => item.status) ?? [],
        written: RECORDS.map((id) => tallyOf(dest, refOf(1, id)).written),
        rows: dest.rows,
      }
    },
    world: jobWorld,
  })
})
