// The port. `durable()` and `scheduler()` know nothing about storage beyond
// these eight methods (nine for a TransactionalStore, at the bottom), and storage knows nothing about processes — an adapter is a plain
// object, written wherever the storage lives (this repo ships the in-memory
// one; a Postgres or SQLite adapter belongs in whatever repo owns that
// dependency).
//
// One key is one process instance: its acknowledged state, the log of messages
// it has been sent, the effects completed inside the message it is handling
// right now, the answers it has already given to calls, the messages it
// gave up on, and the time it next needs waking, if any.
//
// Values are stored as JSON would store them: what a read returns is a copy
// of what was written, as `JSON.parse(JSON.stringify(value))` would give, and
// a value JSON cannot hold (a BigInt, a cycle) rejects the write.
//
// Three rules an adapter must honour:
//
// - `commit` is one transaction: snapshot, version, cursor, answers, and dead
//   letter land together or not at all. A torn commit is the one failure the
//   wrapper cannot recover from, because it is what tells "this message was
//   handled and answered" from "this message must be handled again".
// - Every write is conditional on the epoch `load` handed out. `load` claims
//   the key by raising its epoch; a write carrying an older one must change
//   nothing and reject with `Fenced`, and so must any write to a key never
//   loaded. That is what keeps two hosts that both think they own a key from
//   interleaving one log.
// - A key with unacknowledged messages always has a wake time, so work in
//   flight is never stranded. `append` sets one when the key has none;
//   `putStep` replaces it when given one; `commit` moves it to the commit's
//   `wakeAt` when messages remain past the cursor, and clears it when none
//   do; `due` pushes it forward for every key it hands out, in the same
//   operation that reads it, which stops two schedulers sharing a store from
//   both waking a key on the same pass. `load` leaves it alone, so an
//   activation that dies before it commits is woken again.

import type { Json } from '@nonchalant/core'

export interface Loaded {
  /** The last acknowledged state, or undefined if this key has never committed. */
  snapshot: Json | undefined
  /** The version that snapshot was committed under; 0 before any. */
  version: number
  /** The sequence number of the last acknowledged message; 0 before any. */
  cursor: number
  /** This activation's fencing token: greater than every epoch handed out before for this key. */
  epoch: number
}

export interface Logged {
  seq: number
  msg: Json
  /** Set when the message is a call: its idempotency key. */
  callId?: string
}

export interface StepRecord {
  /** The step's position within its message. Negative indices record failed attempts. */
  index: number
  name: string
  result: Json
}

/** A message given up on after too many failed attempts, with the last failure. */
export interface DeadLetter extends Logged {
  error: string
}

export interface Commit {
  snapshot: Json | undefined
  version: number
  /** The message acknowledged; its steps, and everything up to it in the log and the step table, are deleted. */
  cursor: number
  /** Answers given while handling it, as [callId, answer]. */
  results: [string, Json][]
  /** Set when the message at `cursor` is being dead-lettered rather than acknowledged. */
  dead?: DeadLetter
  /** When messages remain past `cursor`, the key becomes due at this time; with none left, its wake is cleared. Required, so no commit can leave work without a wake. */
  wakeAt: number
}

/** A write refused because a later `load` of the same key has claimed it. */
export class Fenced extends Error {
  constructor(key: string) {
    super(`nonchalant/durable: '${key}' claimed by a later activation`)
  }
}

export interface Store {
  /** Claim the key: raise its epoch and return it with the acknowledged state. Its wake time is left as it was. */
  load(key: string): Promise<Loaded>
  /**
   * Journal an inbound message before it is handled; returns its sequence
   * number. With `wakeAt`, a key that has no wake time becomes due then: a
   * message still unacknowledged at that time is presumed abandoned.
   */
  append(key: string, epoch: number, msg: Json, callId?: string, wakeAt?: number): Promise<number>
  /** Messages after `cursor`, in order — what a restart must replay. */
  pending(key: string, cursor: number): Promise<Logged[]>
  /**
   * Record one completed effect (or failed attempt) of the message at `seq`.
   * With `wakeAt`, the key also becomes due at that time, replacing any wake
   * it had; without, its wake is left as it was. A record at an index already
   * recorded for that message is ignored — the first stands, as a replay
   * reads it — and its `wakeAt` still applies: that is how a replayed sleep
   * puts its deadline back.
   */
  putStep(key: string, epoch: number, seq: number, index: number, name: string, result: Json, wakeAt?: number): Promise<void>
  /** Effects and failed attempts already recorded for that message. */
  steps(key: string, seq: number): Promise<StepRecord[]>
  /** Acknowledge one message, atomically, and move or clear the key's wake time (see `Commit.wakeAt`). */
  commit(key: string, epoch: number, commit: Commit): Promise<void>
  /**
   * The answer this process already gave to that call, if it gave one. Answers
   * outlive the message that produced them — they are what makes a retried
   * call return rather than run again — so an adapter with real storage keeps
   * them for a retention window and forgets them after.
   */
  result(key: string, callId: string): Promise<Json | undefined>
  /**
   * Up to `limit` keys whose wake time is at or before `now`, earliest first.
   * Each key returned has its wake time moved to `until` in the same
   * operation — a lease: another caller does not see it again until then,
   * and if nothing commits it in the meantime it comes due again.
   */
  due(now: number, until: number, limit: number): Promise<string[]>
}

/**
 * A store that can run a step against its own database: the step's writes
 * and its record commit in one transaction, so a step that writes locally
 * runs exactly once (`Durable.local`). `Tx` is what `fn` writes through — the
 * connection, or a transaction handle.
 */
export interface TransactionalStore<Tx> extends Store {
  /**
   * In one transaction: refuse with `Fenced` under a stale epoch, without
   * calling `fn`; if step `index` of message `seq` is already recorded,
   * return its result without calling `fn`; otherwise call `fn` once and
   * record its result. If `fn` throws, or its result cannot be recorded,
   * nothing `fn` wrote lands and the step is not recorded; a throw from `fn`
   * rejects with that same error.
   */
  stepTx(key: string, epoch: number, seq: number, index: number, name: string, fn: (tx: Tx) => Json): Promise<Json>
}
