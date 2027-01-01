// M2: transactional steps, on top of the M1/M3 journal in durable.qnt. The
// store gains `stepTx`, which compares the epoch, runs a synchronous `fn`
// against the store's own database, and records its result in one
// transaction (`d.local` in src/durable.ts). The model asks two questions:
//
// - Does a write to the store's own database happen exactly once? With plain
//   steps it does not (`initPlain` breaks `localExactlyOnce`: a crash
//   between the write and its record replays it); with `stepTx` it does.
// - Can a message to another process be sent only after the write commits,
//   and handled once? The model answers it without an outbox table: the send
//   is a durable call made after `d.local` returns, under the step's stable
//   callId, so a replay resends the same id and the callee answers it from
//   its record. `initCastNotify` (a send without an id) and `initSendInside` (a send
//   from inside `fn`) are the two ways to get it wrong.
//
// Shape: every message runs two steps. Step 0 is the local write: `stepTx`
// in the fixed model, `runEffect` + `recordStep` under `initPlain`. Step 1 is
// the notify: `runEffect` delivers a call to the receiver under callId = the
// message's seq, and `recordStep` journals its answer. The receiver is a
// durable callee taken as atomic (journal, handle, commit, answer in one
// transition); durable.qnt already checks a callee whose call is retried
// under one id across crashes (`oneCallInFlight`, `answerStable`), which is
// exactly what the notify is. Every M1 action is reused unchanged; `tx` is
// the one new variable, so each reused action is paired with `tx' = tx`.

module durable_tx {
  import durable(BUGS = Set("none")).* from "./durable"

  /** Which way the model runs: "fixed" (d.local, as built), or one of the ways around it. */
  def txBug(name: str): bool = tx.way == name
  pure val LOCAL = 0                    // step 0 of every message writes to the store's own database
  pure val NOTIFY = 1                   // step 1 tells another process, by call

  type Tx = {
    localWrites: (int, int) -> int,     // executions of a local write, per (seq, index)
    rxAnswered: Set[int],               // callIds the receiver has committed an answer to
    rxJournaled: int -> int,            // per callId: times the receiver journaled it as new work
    early: bool,                        // the receiver heard of a write before it committed
    way: str,                           // fixed by the init action; never changes
  }

  var tx: Tx

  action initWith(way: str): bool = all {
    init,
    tx' = { localWrites: tuples(SEQS, IDX).mapBy(_ => 0), rxAnswered: Set(), rxJournaled: SEQS.mapBy(_ => 0), early: false, way: way },
  }

  /** The local write of message `seq` has landed. */
  pure def committed(t: Tx, seq: int): bool = t.localWrites.get((seq, LOCAL)) > 0

  // ---------- the receiver ----------

  /** A call reaches the receiver: answered from its record if it has one, journaled and handled if not. */
  pure def notify(t: Tx, id: int): Tx = {
    val fresh = t.way == "castNotify" or not(t.rxAnswered.contains(id))
    {
      ...t,
      rxAnswered: t.rxAnswered.union(Set(id)),
      rxJournaled: if (fresh) t.rxJournaled.set(id, t.rxJournaled.get(id) + 1) else t.rxJournaled,
      early: t.early or not(committed(t, id)),
    }
  }

  pure def wrote(t: Tx, seq: int): Tx = { ...t, localWrites: t.localWrites.set((seq, LOCAL), t.localWrites.get((seq, LOCAL)) + 1) }

  // ---------- the transactional step ----------

  /**
   * store.stepTx: in one transaction, compare the epoch (stale: nothing runs, the activation
   * ends fenced), run `fn`, write its rows and the step record together.
   */
  action stepTx(h: str): bool = {
    val a = acts.get(h)
    val k = (a.handling, LOCAL)
    // sendInside: fn sends before the transaction commits
    val t0 = if (txBug("sendInside")) notify(tx, a.handling) else tx
    all {
      not(txBug("plain")), handlingStep(a), a.idx == LOCAL, not(a.recorded.contains(LOCAL)),
      if (stale(a, store)) all {
        store' = store,
        acts' = acts.set(h, ended(a, "fenced")),
        world' = { ...world, calls: settleOn(world.calls, a.id, "rejected", NONE) },
        ghost' = ghost,
        tx' = tx,
      } else all {
        store' = putStepOf(store, a.handling, LOCAL, NONE),
        acts' = acts.set(h, { ...a, idx: LOCAL + 1 }),
        world' = world,
        ghost' = {
          ...ghost,
          runs: bump(ghost.runs, k),
          recLog: ghost.recLog.union(Set((a.handling, LOCAL, a.epoch))),
          flags: if (ghost.recLog.exists(r => r._1 == a.handling and r._2 == LOCAL and r._3 < a.epoch)) ghost.flags.union(Set("rerun")) else ghost.flags,
        },
        tx' = wrote(t0, a.handling),
      },
      now' = now,
    }
  }

  /** `fn` throws inside the transaction: it rolls back, and the handler throws with fn's error. */
  action txThrow(h: str): bool = {
    val a = acts.get(h)
    all {
      not(txBug("plain")), a.idx == LOCAL, not(a.recorded.contains(LOCAL)),
      userThrow(h),
      // a stale epoch is refused before fn runs
      tx' = if (txBug("sendInside") and not(stale(a, store))) notify(tx, a.handling) else tx,
    }
  }

  /** An effect runs: the local write under `plainLocal`, otherwise the notify. */
  action runEffectTx(h: str): bool = {
    val a = acts.get(h)
    all {
      a.idx == NOTIFY or txBug("plain"),
      runEffect(h),
      tx' = if (a.idx == LOCAL) wrote(tx, a.handling) else notify(tx, a.handling),
    }
  }

  // ---------- steps ----------

  def canTx(a: Act): bool = not(txBug("plain")) and handlingStep(a) and a.idx == LOCAL and not(a.recorded.contains(LOCAL))

  action faultyTx: bool = any {
    { nondet h = HOSTS.oneOf() nondet newest = Set(true, false).oneOf() all { load(h, newest), tx' = tx } },
    { nondet h = HOSTS.oneOf() nondet m = CASTS.oneOf() all { sendCast(h, m), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { appendCast(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { reclaim(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { sendCall(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { recallStep(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() stepTx(h) },
    { nondet h = HOSTS.oneOf() runEffectTx(h) },
    { nondet h = HOSTS.oneOf() all { recordStep(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { reply(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { askNext(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() txThrow(h) },
    { nondet h = HOSTS.oneOf() all { userThrow(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { crash(h), tx' = tx } },
    { nondet h = HOSTS.oneOf() all { evict(h), tx' = tx } },
    all { orphanAppend, tx' = tx },
    all { tick, tx' = tx },
    { nondet sch = SCHEDULERS.oneOf() nondet newest = Set(true, false).oneOf() all { due(sch, newest), tx' = tx } },
  }

  /** Faults and clients only, never draining: what the safety runs use. */
  action faultyStepTx: bool = all { faultyTx, drainFor' = drainFor }

  /** As durable.qnt's `step`, with the transactional step first among the progress actions it shares a guard with. */
  action stepAll: bool =
    if (quiet(drainFor)) any {
      {
        nondet h = Set(drainHost).oneOf()
        nondet sch = Set(drainSch).oneOf()
        nondet newest = Set(false).oneOf()
        val a = acts.get(h)
        if (canAppend(a)) all { appendCast(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (canReclaim(a)) all { reclaim(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (canRecall(a)) all { recallStep(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (canTx(a)) all { stepTx(h), drainFor' = drainFor + 1 }
        else if (canRun(a)) all { runEffectTx(h), drainFor' = drainFor + 1 }
        else if (canRecord(a)) all { recordStep(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (canReply(a)) all { reply(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (canNext(a)) all { askNext(h), tx' = tx, drainFor' = drainFor + 1 }
        else if (world.orphans.length() > 0) all { orphanAppend, tx' = tx, drainFor' = drainFor + 1 }
        else if (store.wake != NONE and store.wake <= now) all { due(sch, newest), tx' = tx, drainFor' = drainFor + 1 }
        else all { tick, tx' = tx, drainFor' = drainFor + 1 }
      },
    }
    else {
      nondet go = 1.to(12).oneOf()
      if (go == 1 and world.loads >= 1) all { goQuiet, tx' = tx } else faultyStepTx
    }

  // ---------- invariants (M2) ----------

  /** A local write happens at most once per step, however the host dies. */
  val localExactlyOnce = tuples(SEQS, IDX).forall(k => tx.localWrites.get(k) <= 1)

  /** A local write and its step record land together: as many writes as records, never a write without one. */
  val localLandsWithRecord = tuples(SEQS, IDX).forall(k => k._2 != LOCAL or tx.localWrites.get(k) == recordsOf(k))

  /** The receiver hears of a write only once it has committed. */
  val notifiedAfterCommit = not(tx.early)

  /** The receiver journals each notify once, across every replay of the sender and every activation of its own. */
  val notifiedOnce = SEQS.forall(q => tx.rxJournaled.get(q) <= 1)

  /** K drain steps after the last fault, every committed write has been notified, unless its message was dead-lettered. */
  val eventuallyNotified = drainFor >= K implies SEQS.forall(q => committed(tx, q) implies (tx.rxAnswered.contains(q) or store.dead.contains(q)))

  val txSafety = safety and localExactlyOnce and localLandsWithRecord and notifiedAfterCommit and notifiedOnce

  val txAll = txSafety and eventuallyAcknowledged and eventuallyWoken and eventuallyNotified

  // ---------- which way it runs ----------

  // One module, four starts: the way is state rather than a constant, because
  // an instance per way would carry the run past Apalache's request size.

  /** d.local, as built. */
  action initFixed: bool = initWith("fixed")

  /** The local write as a plain `step`: breaks localExactlyOnce. */
  action initPlain: bool = initWith("plain")

  /** The notify as a cast, with no id for the receiver to answer from: breaks notifiedOnce. */
  action initCastNotify: bool = initWith("castNotify")

  /** The notify sent from inside `fn`, before the transaction commits: breaks notifiedAfterCommit. */
  action initSendInside: bool = initWith("sendInside")
}
