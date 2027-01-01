// Durability as a wrapper, not a runtime. `durable(proc, opts)` returns an
// ordinary Proc, so it goes in a registry, over the wire, and under a view like
// any other — the process inside it is written the way every other process in
// this repo is written.
//
// The transaction boundary is one message. A message is journaled before it is
// handled; the effects inside it are journaled as they complete; and when the
// process requests its *next* message, the state it produced, the cursor past
// that message, and the answers it gave to calls are committed together. Crash
// anywhere in between and the message is redelivered with its completed effects
// already answered — so the generator re-runs, and the effects do not.
//
// Calls are durable too, which is what makes a durable process worth calling: a
// call carries an idempotency key, its answer is committed under that key, and a
// retry with the same key is answered from the record instead of running again.
// An answer is released to the caller only once it is committed, so nobody is
// ever told something a crash could take back.
//
// `Self` being an interface is what makes all of this possible: the process
// iterates a mailbox that acknowledges, and cannot tell.

import type { Json, Proc, Self } from '@nonchalant/core'
import { Fenced } from './store.ts'
import type { DeadLetter, Logged, Store, StepRecord, TransactionalStore } from './store.ts'
import { nextAttempt, plainly, recall, restore } from './replay.ts'

export interface Durable<T> {
  /**
   * The state to start from: the last committed state (migrated to the
   * current version), or the `seed` option's value when nothing is committed
   * yet. The body needn't know which.
   */
  readonly seed: T
  /**
   * Run an effect and record its result. Execution is at-least-once — an
   * effect in flight when the process dies runs again — and recording is
   * exactly-once: once the result is written, a replay returns it and `fn` is
   * not called. So anything non-deterministic (a clock, an id, a charge)
   * belongs inside one of these. `fn` receives an idempotency key, stable
   * across replays of this step, to hand to the outside world.
   */
  step<R extends Json>(name: string, fn: (idempotencyKey: string) => R | Promise<R>): Promise<R>
  /**
   * A call to another process, journaled on both sides: a step whose
   * idempotency key is the callId, so a replay calls with the same id — and a
   * durable callee answers it from its record rather than doing the work twice.
   */
  call<R extends Json>(name: string, invoke: (callId: string) => Promise<R>): Promise<R>
  /** A sleep whose deadline is journaled: after a restart it waits out the remainder, not the whole duration. */
  sleep(name: string, ms: number): Promise<void>
}

/** What a durable process gets when its store is a `TransactionalStore<Tx>`. */
export interface DurableTx<T, Tx> extends Durable<T> {
  /**
   * Write to the store's own database exactly once: `fn` runs inside the
   * transaction that records its result, so a crash leaves both or neither,
   * and a replay returns the record without calling `fn`. `fn` is
   * synchronous, because a transaction must not span an await; anything that
   * leaves the database (a call, a cast, a charge) goes after it, never
   * inside.
   */
  readonly local: <R extends Json>(name: string, fn: (tx: Tx) => R) => Promise<R>
}

export type DurableProc<T, In, Args> = (self: Self<In>, args: Args, durable: Durable<T>) => AsyncGenerator<T>

/** A durable process body that runs on a `TransactionalStore<Tx>`, and so gets `local`. */
export type DurableTxProc<T, In, Args, Tx> = (self: Self<In>, args: Args, durable: DurableTx<T, Tx>) => AsyncGenerator<T>

export interface DurableOpts<T, Args, S extends Store = Store> {
  store: S
  /** The storage identity of this instance — usually the registry lookup args. */
  key: (args: Args) => string
  /** The state a key starts from before anything is committed for it: a value, or one made from the lookup args. */
  seed: NoInfer<T | ((args: Args) => T)>
  /** Wall clock, for `sleep`. Injected so tests do not wait. Default `Date.now`. */
  now?: () => number
  /** The snapshot schema version this code writes. Default 0. */
  version?: number
  /** Bring a snapshot committed under an older version up to date. Required once `version` moves. */
  migrate?: (old: Json, from: number) => NoInfer<T>
  /**
   * How many times one message may crash the process before it is moved to the
   * dead letters and the cursor steps past it. Default: no limit.
   */
  maxAttempts?: number
  /** Told after a message is dead-lettered. */
  onPoison?: (key: string, dead: DeadLetter) => void
  /**
   * How many times one instance may claim its key back from a later
   * activation to journal casts that activation's fence refused (an append
   * refused with `Fenced`, or a cast that arrived after). Each claim is a fresh
   * load that replays the log, then journals those casts first. Default 3.
   */
  maxReclaims?: number
  /**
   * Told of a cast refused by a fence once the instance has used its
   * `maxReclaims`: the cast is not delivered here, so route it to the owner.
   * Default: `console.error`.
   */
  onLost?: (key: string, msg: Json) => void
  /**
   * How long a message may go unacknowledged before a `scheduler` presumes
   * the activation handling it is gone and wakes the key. Set it above your
   * slowest message (a `sleep` sets its own deadline instead). Default 30s,
   * the scheduler's default lease.
   */
  redeliverAfter?: number
}

/**
 * What a durable process may be sent: plain data, or a call that carries its own
 * idempotency key. A call without one could not be answered twice safely, and a
 * message that is not plain data could not be written down.
 */
export type DurableCall = { readonly callId: string; readonly reply: (res: never) => void }

type Reply = (res: Json | Promise<never>) => void

// A call is a message whose `reply` is its own enumerable property, as core's
// call builds it. A cast delivered over the wire carries an inert, hidden one.
const isCall = (msg: unknown): boolean => {
  const d = typeof msg === 'object' && msg !== null ? Object.getOwnPropertyDescriptor(msg, 'reply') : undefined
  return d !== undefined && d.enumerable === true && typeof d.value === 'function'
}

// a cast handed to the body: a call member sent as one finds a `reply` that
// does nothing, on the first delivery and on replay from the log alike
const inertCast = (msg: Json): Json =>
  typeof msg !== 'object' || msg === null || Array.isArray(msg) || Object.hasOwn(msg, 'reply')
    ? msg
    : Object.defineProperty({ ...msg }, 'reply', { value: (): void => {}, enumerable: false })

// rejects on abort: a disposed process must not wake up and run the effects after its sleep
export const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted()
    // drop the listener when the timer wins: one sleep per message would
    // otherwise leave one listener per message on a long-lived signal
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

export function durable<T extends Json, In extends Json | DurableCall, Args, Tx>(
  proc: DurableTxProc<T, In, Args, Tx>,
  opts: DurableOpts<T, Args, TransactionalStore<Tx>>,
): Proc<T, In, Args>
export function durable<T extends Json, In extends Json | DurableCall, Args>(
  proc: DurableProc<T, In, Args>,
  opts: DurableOpts<T, Args>,
): Proc<T, In, Args>
export function durable<T extends Json, In extends Json | DurableCall, Args>(
  proc: (self: Self<In>, args: Args, durable: DurableTx<T, unknown>) => AsyncGenerator<T>,
  opts: DurableOpts<T, Args>,
): Proc<T, In, Args> {
  const { store, seed, now = Date.now, version = 0, migrate, maxAttempts = Infinity, redeliverAfter = 30_000, maxReclaims = 3 } = opts
  const transactional = 'stepTx' in store ? (store as TransactionalStore<unknown>) : undefined

  return async function* (self: Self<In>, args: Args): AsyncGenerator<T> {
    const key = opts.key(args)
    const lost = (msg: Json): void => {
      if (opts.onLost !== undefined) opts.onLost(key, msg)
      else console.error(`nonchalant/durable: a cast to '${key}' was not journaled: another activation owns the key`, msg)
    }

    // Messages a fence kept out of the log, in the order they came. The
    // instance claims the key back (a fresh load and replay) and journals them
    // first, so a cast that reached a superseded activation still lands. A
    // call refused by the fence is rejected instead: its caller retries under
    // its callId.
    const rescued: In[] = []
    let reclaims = 0
    const giveUp = (msg: In, e: unknown): void => {
      if (isCall(msg)) (msg as unknown as { reply: Reply }).reply(Promise.reject(e))
      else lost(msg as Json)
    }
    const rescue = (msg: In, e: unknown): void => {
      if (reclaims < maxReclaims) rescued.push(msg)
      else giveUp(msg, e)
    }

    // Casts taken once the log refuses writes for any other reason were never
    // written down, and core keeps a crashed instance's queued casts for its
    // restart: so they go back to the mailbox when this instance ends, in the
    // order they came. Calls need nothing: the crash rejects every call it
    // leaves unanswered.
    const held: In[] = []
    // one reader of the outside mailbox for the instance's whole life, handing
    // each message to the current activation's appender; between activations
    // the fence still holds, so a message is rescued for the next one
    const inbound = self[Symbol.asyncIterator]()
    let sink: ((msg: In) => void) | undefined
    let reading = false
    const read = async (): Promise<void> => {
      for (let r = await inbound.next(); !r.done; r = await inbound.next()) {
        // taken in the turn this instance ended: it belongs to the next one
        if (self.signal.aborted) return self.cast(r.value)
        if (sink !== undefined) sink(r.value)
        else rescue(r.value, new Fenced(key))
      }
    }
    // on abort the reader lets go before the casts go back, so it does not
    // take the first of them and requeue it last
    self.signal.addEventListener('abort', () => {
      void inbound.return?.()
      for (const msg of held.splice(0)) self.cast(msg)
      for (const msg of rescued.splice(0)) giveUp(msg, self.signal.reason)
    }, { once: true })

    // between a fence and the reclaim that follows it, the rescued casts hold
    // the instance as their appends would
    let gap: Disposable | undefined
    for (;;) {
      if (!(yield* activation())) return
      reclaims++
      gap = self.busy()
    }

    // One activation: load (raising the epoch), replay, serve. Returns true
    // when a fence ended it with messages rescued, for the loop to claim the
    // key back and journal them.
    async function* activation(): AsyncGenerator<T, boolean> {
      const loaded = await store.load(key)
      const { epoch } = loaded

      let cursor = loaded.cursor
      let latest = restore(loaded, version, migrate, key)

      let current: Logged | undefined // the message in flight
      let handling = 0 // its seq; 0 before the first one
      let before: T | undefined // the state it was handed out against
      let inside = false // true while user code handles it: a throw now is the message's fault
      let stepIndex = 0
      let recorded: StepRecord[] = []
      let answers: [string, Json][] = []
      let skipped: string[] = [] // callIds latest() passed over to take the message in flight

      // journaled messages waiting for the process; one reader, ended by the signal
      const inbox: Logged[] = []
      const replayed = new Set<number>() // seqs that were pending at load, until latest() has checked them
      let wake = (): void => {}

      // Busy while a message is unacknowledged, or taken and not yet journaled:
      // a registry must not evict work in flight, and an eviction before the
      // append lands lets the next activation's load fence it, losing the cast.
      // Not while parked on a sleep, whose journaled deadline wakes the key
      // wherever it is, so a sleeping process may leave memory.
      let hold: Disposable | undefined
      let sleeping = false
      let unjournaled = 0 // messages taken off the mailbox whose append has not settled
      const holdWhileWorking = (): void => {
        const working = !self.signal.aborted && (unjournaled > 0 || rescued.length > 0 || (!sleeping && (inbox.length > 0 || handling > cursor)))
        if (working && hold === undefined) hold = self.busy()
        else if (!working && hold !== undefined) {
          hold[Symbol.dispose]()
          hold = undefined
        }
      }

      const push = (logged: Logged): void => {
        inbox.push(logged)
        holdWhileWorking()
        wake()
      }
      self.signal.addEventListener('abort', () => wake(), { once: true })

      // callers waiting on an answer; a replayed call starts with none, so a
      // retry under its id attaches instead of being journaled twice
      const waiting = new Map<string, Reply[]>()
      const settle = (callId: string, answer: Json): void => {
        for (const reply of waiting.get(callId) ?? []) reply(answer)
        waiting.delete(callId)
      }
      // core rejects a call its mailbox lets go of undelivered; latest() is the durable mailbox doing that
      const drop = (callId: string): void => {
        for (const reply of waiting.get(callId) ?? []) reply(Promise.reject(new Error('nonchalant/durable: call dropped — latest() passed over it')))
        waiting.delete(callId)
      }

      // a store failure is never the message's fault, so it must not count as an attempt
      const write = <R>(p: Promise<R>): Promise<R> =>
        p.catch((e: unknown) => {
          inside = false
          throw e
        })

      // everything the log holds past the cursor goes in first, in order: a
      // restart is a redelivery, not a special mode
      for (const logged of await store.pending(key, cursor)) {
        if (logged.callId !== undefined) waiting.set(logged.callId, [])
        replayed.add(logged.seq)
        push(logged)
      }

      // How many queued messages latest() takes: all of them, or up to the
      // oldest one an earlier activation started, whose recorded steps would
      // otherwise stand with the rest never run (two can have started: a
      // latest() activation that died, then a plain one). Only a replayed
      // message can have started, and one found unstarted stays so: nothing
      // else writes its steps.
      const upToStarted = async (): Promise<number> => {
        for (let i = 0; i < inbox.length; i++) {
          const { seq } = inbox[i] as Logged
          if (!replayed.has(seq)) continue
          replayed.delete(seq)
          if ((await store.steps(key, seq)).length > 0) return i + 1
        }
        return inbox.length
      }

      // A store that will not accept a message must crash the process rather than
      // drop it: handling a message that was never written down is the one thing
      // durability cannot survive. The rejection is raced against delivery below,
      // so it surfaces the next time the process asks for a message.
      // The appender runs beside the message in flight, so its failure does not
      // touch `inside`: a handler that throws after it still threw on its own.
      let broken = false
      let superseded: Fenced | undefined // an append was refused with Fenced: the key is another activation's
      let fail: (e: unknown) => void = () => {}
      const failed = new Promise<never>((_, reject) => {
        fail = reject
      })
      void failed.catch(() => {}) // nobody may be racing it yet

      // one serialized appender, so the log order is the delivery order for both
      // outside messages and the process's own self-casts
      let appending: Promise<void> = Promise.resolve()
      // calls taken after the fence, never journaled: rejected when this activation ends
      const refused: Reply[] = []
      const keep = (msg: In): void => {
        if (superseded !== undefined) {
          if (isCall(msg)) refused.push((msg as unknown as { reply: Reply }).reply)
          else rescue(msg, superseded)
        } else if (isCall(msg)) return
        else if (self.signal.aborted) self.cast(msg)
        else held.push(msg)
      }
      const journal = (msg: In): void => {
        unjournaled++
        holdWhileWorking()
        appending = appending.then(async () => {
          if (broken) return keep(msg)
          try {
            const { reply, callId } = msg as { reply?: Reply; callId?: unknown }
            if (!isCall(msg) || typeof reply !== 'function') {
              push({ seq: await store.append(key, epoch, msg as Json, undefined, now() + redeliverAfter), msg: msg as Json })
              return
            }
            // enforced here as well as in the types: a call journaled without an
            // id could never be answered from the record, and its reply would be
            // replayed as data
            if (typeof callId !== 'string') return reply(Promise.reject(new Error('nonchalant/durable: a call needs a callId')))
            const attached = waiting.get(callId)
            if (attached !== undefined) return void attached.push(reply) // already in flight under this id
            waiting.set(callId, [reply])
            const answered = await store.result(key, callId)
            if (answered !== undefined) return settle(callId, answered) // asked and answered before: no work, no log entry
            const plain = plainly(msg as object)
            push({ seq: await store.append(key, epoch, plain, callId, now() + redeliverAfter), msg: plain, callId })
          } catch (e) {
            broken = true
            // Fenced: the key is another activation's, and this cast was never
            // written down; it is rescued for the reclaim (docs/server.md). A
            // call's waiter is rejected with the rest when this activation ends.
            if (e instanceof Fenced) {
              superseded = e
              if (!isCall(msg)) rescue(msg, e)
            } else keep(msg)
            fail(e)
          } finally {
            unjournaled--
            holdWhileWorking()
          }
        })
      }

      // the rescued go in first, behind only what the log already held
      sink = journal
      for (const msg of rescued.splice(0)) journal(msg)
      gap?.[Symbol.dispose]()
      gap = undefined
      if (!reading) {
        reading = true
        void read()
      }

      // A dead letter records no answers, so it releases none: a caller is told
      // only what a commit wrote down. Calls latest() passed over are dropped
      // once the commit that acknowledges them lands.
      const commit = async (dead?: DeadLetter): Promise<void> => {
        if (handling <= cursor) return
        const results = dead === undefined ? answers : []
        const passed = skipped
        answers = []
        skipped = []
        const wakeAt = now() + redeliverAfter // for the messages queued behind this one, if any
        await write(store.commit(key, epoch, dead === undefined
          ? { snapshot: latest, version, cursor: handling, results, wakeAt }
          : { snapshot: before, version, cursor: handling, results, dead, wakeAt }))
        cursor = handling
        for (const [callId, answer] of results) settle(callId, answer)
        for (const callId of passed) drop(callId)
      }

      // `newest` skips to the last message queued; the ones it passes over are acknowledged with it
      const deliver = (newest: boolean): AsyncIterator<In> => ({
        async next(): Promise<IteratorResult<In>> {
          inside = false
          await commit() // asking for the next message is what finishes the last one
          holdWhileWorking()
          while (inbox.length === 0 && !self.signal.aborted)
            await Promise.race([new Promise<void>((resolve) => (wake = resolve)), failed])
          if (self.signal.aborted) return { value: undefined as never, done: true }
          const taken = newest ? inbox.splice(0, await upToStarted()) : [inbox.shift() as Logged]
          current = taken.pop() as Logged
          for (const passed of taken) if (passed.callId !== undefined) skipped.push(passed.callId)
          const { seq, msg, callId } = current
          handling = seq
          before = latest
          stepIndex = 0
          recorded = await store.steps(key, seq)
          inside = true
          // a call's reply is recorded with the commit, and released once it lands;
          // the first one counts, as with core's reply
          let replied = false
          const reply = (res: Json): void => {
            if (replied || callId === undefined) return
            replied = true
            answers.push([callId, res])
          }
          return { value: (callId === undefined ? inertCast(msg) : { ...(msg as object), reply }) as In, done: false }
        },
      })

      const inner: Self<In> = {
        signal: self.signal,
        cast: journal,
        spawn: self.spawn,
        busy: self.busy,
        latest: () => ({ [Symbol.asyncIterator]: () => deliver(true) }),
        [Symbol.asyncIterator]: () => deliver(false),
      }

      // `wakes`: the result is a deadline, and the key is due at it — so a
      // scheduler activates it even if nothing looks it up
      const step = async <R extends Json>(name: string, fn: (idempotencyKey: string) => R | Promise<R>, wakes?: true): Promise<R> => {
        const seq = handling
        const index = stepIndex++
        const done = recall(recorded, index, name, key, seq)
        if (done !== undefined) {
          // a failed attempt since moved the wake to "at once": a deadline still
          // ahead puts it back, or the key is woken every lease until then
          if (wakes && (done.result as number) > now()) await write(store.putStep(key, epoch, seq, index, name, done.result, done.result as number))
          return done.result as R
        }
        self.signal.throwIfAborted() // disposed: the next activation runs it, not this one
        const result = await fn(`${key}#${seq}#${index}`)
        await write(store.putStep(key, epoch, seq, index, name, result, wakes && (result as number)))
        return result
      }

      const local = async <R extends Json>(name: string, fn: (tx: unknown) => R): Promise<R> => {
        if (transactional === undefined) throw new Error(`nonchalant/durable: local step '${name}' needs a TransactionalStore`)
        const seq = handling
        const index = stepIndex++
        const done = recall(recorded, index, name, key, seq)
        if (done !== undefined) return done.result as R
        self.signal.throwIfAborted()
        let thrown: { error: unknown } | undefined
        try {
          return (await transactional.stepTx(key, epoch, seq, index, name, (tx) => {
            try {
              const result = fn(tx)
              if (typeof (result as { then?: unknown } | null)?.then === 'function')
                throw new Error(`nonchalant/durable: local step '${name}' returned a promise; its transaction cannot span an await`)
              return result
            } catch (e) {
              thrown = { error: e }
              throw e
            }
          })) as R
        } catch (e) {
          // fn's own throw is the message's fault; anything else is the store's
          if (thrown === undefined || thrown.error !== e) inside = false
          throw e
        }
      }

      const ctx: DurableTx<T, unknown> = {
        seed: latest !== undefined ? latest : typeof seed === 'function' ? (seed as (args: Args) => T)(args) : seed,
        step: (name, fn) => step(name, fn),
        call: (name, fn) => step(name, fn),
        local,
        sleep: async (name, ms) => {
          const left = (await step(`${name}:deadline`, () => now() + ms, true)) - now()
          if (left <= 0) return
          sleeping = true
          holdWhileWorking()
          try {
            await delay(left, self.signal)
          } finally {
            sleeping = false
            holdWhileWorking()
          }
        },
      }

      // Superseded: this activation stops. Its waiting callers are rejected
      // (core rejects a call a process ends on, and this instance may live
      // on), and it claims the key back only if the fence kept messages out.
      const stop = async (fence: Fenced): Promise<boolean> => {
        superseded = fence
        sink = undefined
        broken = true
        for (const replies of waiting.values()) for (const reply of replies) reply(Promise.reject(fence))
        waiting.clear()
        for (const reply of refused.splice(0)) reply(Promise.reject(fence))
        await appending // what the appender still held lands in rescued, or in refused
        for (const reply of refused.splice(0)) reply(Promise.reject(fence))
        return rescued.length > 0 && !self.signal.aborted
      }

      try {
        for await (const value of proc(inner, args, ctx)) {
          latest = value
          yield value
        }
        await commit() // a process that returns acknowledges its last message
      } catch (e) {
        // superseded by a later activation: this activation stops, and its
        // instance claims the key back only if the fence kept messages out
        if (e instanceof Fenced || superseded !== undefined) return await stop(superseded ?? (e as Fenced))
        // a host dying outright, or disposal, is not counted as an attempt
        if (inside && maxAttempts !== Infinity && !self.signal.aborted) {
          const attempt = nextAttempt(recorded, maxAttempts)
          const error = String(e)
          try {
            // due at once: a scheduler redelivers it where no supervisor restarts it
            if (attempt !== undefined) await write(store.putStep(key, epoch, handling, -attempt, 'attempt', error, now()))
            else {
              const dead = { ...(current as Logged), error }
              await commit(dead)
              opts.onPoison?.(key, dead)
            }
          } catch (f) {
            // superseded while handling it: the attempt is the later activation's to count
            if (f instanceof Fenced) return await stop(f)
            throw f
          }
        }
        throw e
      } finally {
        hold?.[Symbol.dispose]()
      }
      return false
    }
  }
}
