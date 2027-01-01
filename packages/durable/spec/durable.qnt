// The durable journal of packages/durable, as a state machine: one key, the
// store that holds it, and up to two activations of it on different hosts,
// with the schedulers that wake it. It models what durable.ts and
// memory-store.ts do, not an idealisation of them, so every action below is
// one thing the code can do between two awaits.
//
// Shape (for whoever extends it):
//
// - State is five variables: `store` (the Store port's contents for the key),
//   `acts` (the activation on each host), `world` (callers, budgets, the
//   drain switch), `ghost` (history the invariants read and the code does
//   not keep), and `now`.
// - Every store write goes through one helper that fences it: `stale(a)` says
//   the write is refused, and the caller ends the activation with `fenced`.
//   `appendTo`, `putStepOf`, `commitOf` and `deadOf` are the writes; each
//   returns the new store and leaves it untouched when the epoch is stale.
// - An activation's life: `load` (claims the key and takes the first pending
//   message), then per message any number of `recallStep` / `runEffect` +
//   `recordStep` (an effect's run and its record are separate actions, so a
//   crash can fall between them), `reply` for a call, and `askNext` (the handler
//   asks for its next message: commit, then take). `userThrow` is the handler
//   throwing; `crash` is the host dying. `sendCast` / `sendCall` are clients;
//   a cast is taken off the mailbox by `sendCast` and journaled by
//   `appendCast`, so a registry's `evict` can fall between them (the appender
//   of an evicted instance runs on as `orphanAppend`). A cast a fence refused
//   is rescued, and `reclaim` is the same instance claiming the key back to
//   journal it: a fresh activation on the same host, the rescued casts first.
// - M3: `tick` moves the clock; `due` is the store's lease-and-read in one
//   operation followed by the scheduler's lookup on its own host.
// - `step` is an `any` over all of them. Once `goQuiet` fires, the drain takes
//   over: no more faults or sends, and a fixed priority among the progress
//   actions, which is how the liveness properties are checked as bounded ones.
// - `BUGS` names code paths as they were before the fixes this model found;
//   the `fixed` module in durable_runs.qnt is the code as it is, the `buggy*`
//   modules reproduce each counterexample (spec/README.md).
//
// An extension imports this module from its own file and adds its action
// next to `runEffect`/`recordStep`, its store write next to `putStepOf`, and
// its branch to `faulty` and to the drain in `step`; durable_tx.qnt (M2,
// the transactional step) is one.

module durable {
  const BUGS: Set[str]

  // ---------- sizes ----------

  pure val HOSTS = Set("h1", "h2")
  pure val SCHEDULERS = Set("s1", "s2")
  pure def hostOf(s: str): str = if (s == "s1") "h1" else "h2"
  pure val CASTS = Set(1, 3)            // messages 1 and 3 are casts
  pure val CALL = 2                     // message 2 is a call, under one callId
  pure val STEPS = 2                    // effects per message
  pure val MAX_ATTEMPTS = 2
  pure val MAX_FAULTS = 2               // host crashes plus handler throws
  pure val MAX_LOADS = 3
  pure val MAX_RECLAIMS = 1             // maxReclaims: past it a rescued cast goes to onLost
  pure val TRIES = 2                    // times a caller sends the call (a retry reuses the id)
  pure val MAXSEQ = 4                   // two casts and up to TRIES appends of the call
  pure val SEQS = 1.to(MAXSEQ)
  pure val IDX = 0.to(STEPS - 1)
  pure val ALLIDX = (0 - MAX_ATTEMPTS).to(STEPS - 1)  // effect steps and failed attempts
  pure val ACTS = 1.to(2 * (MAX_LOADS + 4))  // activation ids; the drain may load past MAX_LOADS, and each may reclaim
  pure val TRIESET = 1.to(TRIES)
  pure val R = 3                        // redeliverAfter
  pure val LEASE = 2                    // the scheduler's lease
  pure val MAX_TIME = 6
  pure val K = 70                       // drain steps within which everything settles
  pure val NONE = -1

  // ---------- types ----------

  type Store = {
    epoch: int,
    appended: int,                       // the last seq handed out
    msgOf: int -> int,                   // seq -> message (0 before it is appended)
    cursor: int,
    snapshot: List[int],                 // the committed state: messages handled, in order
    steps: Set[(int, int)],              // the step table: (seq, index), negative index = failed attempt
    answer: int,                         // the committed answer to the call, NONE if none
    dead: Set[int],                      // dead-lettered seqs
    wake: int,                           // NONE: no wake time
  }

  type Act = {
    live: bool,
    id: int,
    epoch: int,
    cursor: int,
    st: List[int],                       // the state it last published (`latest`)
    before: List[int],                   // the state the message in flight was handed out against
    lo: int,                             // the inbox: seqs lo..hi, empty when lo > hi
    hi: int,
    handling: int,                       // the seq in flight; 0 before the first
    stage: str,                          // "waiting" for a message, "handling" one, "ended"
    idx: int,                            // the next step's index
    recorded: Set[int],                  // indices recorded for the message, read when it was taken
    inflight: bool,                      // an effect has run and its record has not landed
    replies: List[int],                  // answers the handler gave in this message
    skipped: Set[int],                   // seqs latest() passed over to take this one
    waitingCall: bool,                   // the call's id is in the `waiting` map
    broken: bool,                        // an append was refused
    newest: bool,                        // the process iterates self.latest()
    accepted: List[int],                 // casts taken off the mailbox, oldest first, not yet journaled
    rescued: List[int],                  // casts a fence refused, for the instance's next activation to journal
    reclaims: int,                       // times this instance has claimed the key back
    startedAt: int,                      // when the oldest one's append began: its wake is reckoned from then
    outcome: str,                        // "", "crashed", "fenced", "crashedFenced", "evicted"
  }

  type Caller = { act: int, st: str, value: int }  // st: "unsent" | "waiting" | "answered" | "rejected"

  type World = {
    sent: Set[int],
    calls: int -> Caller,
    tries: int,
    faults: int,
    loads: int,
    orphans: List[(int, int)],           // (cast, epoch): appends an evicted instance's appender still runs
  }

  type Ghost = {
    runs: (int, int) -> int,             // executions per (seq, index)
    lost: (int, int) -> int,             // runs whose record never landed (a crash or a fence in between)
    recLog: Set[(int, int, int)],        // (seq, index, epoch) of every effect record that landed
    staleRuns: int -> int,               // per activation: effects run after a later load superseded it
    commits: List[int],                  // the cursor of every commit that landed, in order
    acked: Set[int],                     // seqs acknowledged by a normal commit, handled or skipped
    attempts: int -> int,                // per seq: failed attempts that counted
    flags: Set[str],                     // violations seen on a transition
    leasedUntil: int,                    // the last lease `due` handed out, until a write moves the wake
    wakes: int,                          // keys handed out by `due`
    reported: int,                       // casts refused by a fence and handed to onLost
    gone: int,                           // casts taken by an instance that died or was replaced before journaling them
  }

  // ---------- state ----------

  var store: Store
  var acts: str -> Act
  var world: World
  var ghost: Ghost
  var now: int
  var drainFor: int                      // -1 until `goQuiet`; then the drain steps taken

  pure val noAct: Act = {
    live: false, id: 0, epoch: 0, cursor: 0, st: List(), before: List(), lo: 1, hi: 0, handling: 0,
    stage: "ended", idx: 0, recorded: Set(), inflight: false, replies: List(), skipped: Set(),
    waitingCall: false, broken: false, newest: false, accepted: List(), rescued: List(), reclaims: 0, startedAt: 0, outcome: "",
  }

  action init = all {
    store' = {
      epoch: 0, appended: 0, msgOf: SEQS.mapBy(_ => 0), cursor: 0, snapshot: List(), steps: Set(),
      answer: NONE, dead: Set(), wake: NONE,
    },
    acts' = HOSTS.mapBy(_ => noAct),
    world' = {
      sent: Set(), calls: TRIESET.mapBy(_ => { act: 0, st: "unsent", value: NONE }), tries: 0, faults: 0,
      loads: 0, orphans: List(),
    },
    ghost' = {
      runs: tuples(SEQS, IDX).mapBy(_ => 0), lost: tuples(SEQS, IDX).mapBy(_ => 0), recLog: Set(),
      staleRuns: ACTS.mapBy(_ => 0), commits: List(), acked: Set(), attempts: SEQS.mapBy(_ => 0),
      flags: Set(), leasedUntil: NONE, wakes: 0, reported: 0, gone: 0,
    },
    now' = 0,
    drainFor' = -1,
  }

  pure def quiet(d: int): bool = d >= 0

  // ---------- pure helpers ----------

  pure def bug(name: str): bool = BUGS.contains(name)
  pure def isCall(s: Store, seq: int): bool = seq >= 1 and seq <= MAXSEQ and s.msgOf.get(seq) == CALL
  pure def empty(a: Act): bool = a.lo > a.hi
  pure def between(lo: int, hi: int): Set[int] = SEQS.filter(q => lo <= q and q <= hi)
  pure def bump(m: (int, int) -> int, k: (int, int)): (int, int) -> int = m.set(k, m.get(k) + 1)

  // every store write carries the activation's epoch; a stale one changes nothing
  pure def stale(a: Act, s: Store): bool = a.epoch != s.epoch

  // the wake rule of `commit`: moved past the cursor when messages remain, cleared when none do
  pure def wakeAfter(s: Store, cursor: int, t: int): int = if (s.appended > cursor) t + R else NONE

  /** An earlier activation began handling this message: it has a step or a failed attempt on record. */
  pure def started(s: Store, q: int): bool = ALLIDX.exists(i => s.steps.contains((q, i)))

  /**
   * Take the next message, or the newest under latest(): read its recorded steps; or wait.
   * latest() never passes over a started message, whose recorded steps would stand with the
   * rest never run: it takes the oldest started one instead, and the next take does the same.
   */
  pure def take(a: Act, s: Store): Act =
    if (empty(a)) { ...a, stage: "waiting" }
    else {
      val began = between(a.lo, a.hi).filter(q => started(s, q))
      val seq = if (not(a.newest)) a.lo
        else if (began == Set() or bug("latestSkipsStarted")) a.hi
        else began.fold(MAXSEQ, (m, q) => if (q < m) q else m)
      {
        ...a,
        stage: "handling", handling: seq, lo: seq + 1,
        skipped: if (a.newest) between(a.lo, seq - 1) else Set(),
        before: a.st, idx: 0, recorded: ALLIDX.filter(i => s.steps.contains((seq, i))),
        inflight: false, replies: List(),
      }
    }

  pure def settleOn(calls: int -> Caller, id: int, st: str, v: int): int -> Caller =
    calls.keys().mapBy(k => {
      val c = calls.get(k)
      if (c.st == "waiting" and c.act == id) { ...c, st: st, value: v } else c
    })

  /** The activation stops; core rejects every call still waiting on it. */
  pure def ended(a: Act, outcome: str): Act = { ...a, live: false, stage: "ended", inflight: false, outcome: outcome }

  // ---------- store writes ----------

  pure def appendTo(s: Store, m: int, t: int): Store = {
    val seq = s.appended + 1
    { ...s, appended: seq, msgOf: s.msgOf.set(seq, m), wake: if (s.wake == NONE) t + R else s.wake }
  }

  pure def putStepOf(s: Store, seq: int, index: int, wakeAt: int): Store =
    { ...s, steps: s.steps.union(Set((seq, index))), wake: if (wakeAt == NONE) s.wake else wakeAt }

  pure def commitOf(s: Store, cursor: int, snapshot: List[int], results: List[int], t: int): Store = {
    ...s,
    cursor: cursor, snapshot: snapshot,
    answer: results.foldl(s.answer, (was, v) => v),   // [callId, answer] pairs, set in order
    steps: s.steps.filter(r => r._1 > cursor),
    wake: wakeAfter(s, cursor, t),
  }

  pure def deadOf(s: Store, cursor: int, before: List[int], t: int): Store = {
    ...s,
    cursor: cursor, snapshot: before, dead: s.dead.union(Set(cursor)),
    steps: s.steps.filter(r => r._1 > cursor),
    wake: wakeAfter(s, cursor, t),
  }

  // ---------- a client's message, through the serialized appender ----------

  type Journaled = { a: Act, s: Store, calls: int -> Caller }

  /** journal(): append and push (taking it at once if the process is waiting), or break on a fence. */
  pure def journal(a: Act, s: Store, calls: int -> Caller, m: int, t: int): Journaled =
    if (stale(a, s)) {
      val b = { ...a, broken: true }
      // the refusal surfaces the next time the process waits for a message
      if (b.stage == "waiting" and empty(b)) { a: ended(b, "fenced"), s: s, calls: settleOn(calls, a.id, "rejected", NONE) }
      else { a: b, s: s, calls: calls }
    } else {
      val s1 = appendTo(s, m, t)
      val seq = s1.appended
      val a1 = { ...a, hi: seq, lo: if (empty(a)) seq else a.lo }
      { a: if (a1.stage == "waiting") take(a1, s1) else a1, s: s1, calls: calls }
    }

  // ---------- activation ----------

  /** load + pending: claim the key, restore the snapshot, queue everything past the cursor, take the first. */
  pure def activation(s: Store, id: int, newest: bool): { a: Act, s: Store } = {
    val e = s.epoch + 1
    val s1 = { ...s, epoch: e }
    val a0 = {
      ...noAct,
      live: true, id: id, epoch: e, cursor: s.cursor, st: s.snapshot, before: s.snapshot,
      lo: s.cursor + 1, hi: s.appended, stage: "waiting", newest: newest,
      // a replayed call starts with no repliers, so a retry under its id attaches
      waitingCall: between(s.cursor + 1, s.appended).exists(q => isCall(s, q)),
    }
    { a: take(a0, s1), s: s1 }
  }

  /**
   * A fenced activation whose instance still has casts to journal: its appender
   * is draining, or the instance is about to claim the key back. The host's
   * registry entry is that instance, so nothing else starts there.
   */
  pure def reclaiming(a: Act): bool =
    not(a.live) and a.outcome == "fenced" and (a.accepted.length() > 0 or a.rescued.length() > 0)
  pure def vacant(a: Act): bool = not(a.live) and not(reclaiming(a))
  /** A new activation replaces an ended one: casts it still held (a crashed host's) are gone. */
  pure def replaced(g: Ghost, a: Act): Ghost = { ...g, gone: g.gone + a.accepted.length() + a.rescued.length() }

  action load(h: str, newest: bool): bool = {
    val id = world.loads + 1
    val r = activation(store, id, newest)
    all {
      vacant(acts.get(h)),
      world.loads < MAX_LOADS,
      store' = r.s,
      acts' = acts.set(h, r.a),
      world' = { ...world, loads: id },
      ghost' = replaced(ghost, acts.get(h)),
      now' = now,
    }
  }

  /**
   * The instance of a fenced activation claims the key back, because it holds
   * casts the log refused: a fresh load (restore, replay what is pending) on
   * the same host, which then journals the rescued casts first, in order.
   */
  action reclaim(h: str): bool = {
    val a = acts.get(h)
    val id = world.loads + 1
    val r = activation(store, id, a.newest)
    all {
      not(a.live), a.outcome == "fenced", a.accepted.length() == 0, a.rescued.length() > 0,
      store' = r.s,
      acts' = acts.set(h, { ...r.a, accepted: a.rescued, startedAt: now, reclaims: a.reclaims + 1 }),
      world' = { ...world, loads: id },
      ghost' = ghost,
      now' = now,
    }
  }

  // ---------- clients ----------

  /** The cast is taken off the mailbox and queued for the serialized appender: nothing is written yet. */
  action sendCast(h: str, m: int): bool = {
    val a = acts.get(h)
    // a refused append leaves the activation broken, fenced by a later load: it journals
    // nothing more, and each cast it takes is rescued for the instance's next activation
    val r = rescue(a, ghost, List(m))
    all {
      a.live or reclaiming(a),
      not(world.sent.contains(m)),
      acts' = acts.set(h, if (a.broken or not(a.live)) r.a
        else { ...a, accepted: a.accepted.append(m), startedAt: if (a.accepted.length() == 0) now else a.startedAt }),
      world' = { ...world, sent: world.sent.union(Set(m)) },
      store' = store, ghost' = if (a.broken or not(a.live)) r.g else ghost, now' = now,
    }
  }

  pure def rest(l: List[int]): List[int] = if (l.length() > 0) l.slice(1, l.length()) else List()

  /** The appender's turn for the oldest accepted cast: append and push, or break on a fence. */
  // a cast the log refused that is not rescued: handed to onLost, never dropped in silence
  pure def report(g: Ghost, n: int): Ghost =
    if (n == 0) g
    else if (bug("silentFence")) { ...g, flags: g.flags.union(Set("castSilent")) } else { ...g, reported: g.reported + n }

  /**
   * Casts the log refused: kept for the instance's next activation, which
   * claims the key back to journal them, until it has done so maxReclaims
   * times; past that, handed to onLost.
   */
  pure def rescue(a: Act, g: Ghost, ms: List[int]): { a: Act, g: Ghost } =
    if (bug("noReclaim") and ms.length() > 0) { a: a, g: { ...report(g, ms.length()), flags: g.flags.union(Set("castNotReclaimed")) } }
    else if (a.reclaims >= MAX_RECLAIMS) { a: a, g: report(g, ms.length()) }
    else { a: { ...a, rescued: a.rescued.concat(ms) }, g: g }

  /**
   * The appender writes the oldest accepted cast. It runs on after a fenced
   * activation ends; once one append is refused, the casts queued behind it
   * never reach the store, so all of them are rescued together.
   */
  action appendCast(h: str): bool = {
    val a = acts.get(h)
    val m = if (a.accepted.length() > 0) a.accepted[0] else 0
    // the next one's append begins as this one lands
    val a1 = { ...a, accepted: rest(a.accepted), startedAt: now }
    val j = journal(a1, store, world.calls, m, a.startedAt)
    val refused = not(a.live) or a.broken or stale(a1, store)
    val dropped = if (not(a.live) or a.broken) { ...a1, accepted: List() } else { ...j.a, accepted: List() }
    val r = rescue(dropped, ghost, a.accepted)
    all {
      a.accepted.length() > 0, a.live or a.outcome == "fenced",
      store' = if (not(a.live) or a.broken) store else j.s,
      acts' = acts.set(h, if (refused) r.a else j.a),
      world' = { ...world, calls: if (not(a.live) or a.broken) world.calls else j.calls },
      ghost' = if (refused) r.g else ghost, now' = now,
    }
  }

  action sendCall(h: str): bool = {
    val a = acts.get(h)
    val k = world.tries + 1
    val waiting = world.calls.set(k, { act: a.id, st: "waiting", value: NONE })
    val j = journal({ ...a, waitingCall: true }, store, waiting, CALL, now)
    all {
      a.live,
      world.tries < TRIES,
      // a call taken behind casts waits its turn at the appender; the model sends it only when none wait
      a.accepted.length() == 0,
      if (a.broken or a.waitingCall) all {
        // broken: never journaled, never answered until the activation ends; in flight: attaches
        store' = store, acts' = acts, world' = { ...world, tries: k, calls: waiting },
      } else if (store.answer != NONE) all {
        // asked and answered before: no work, no log entry
        store' = store, acts' = acts,
        world' = { ...world, tries: k, calls: world.calls.set(k, { act: a.id, st: "answered", value: store.answer }) },
      } else all {
        store' = j.s, acts' = acts.set(h, j.a), world' = { ...world, tries: k, calls: j.calls },
      },
      ghost' = ghost,
      now' = now,
    }
  }

  // ---------- one message ----------

  pure def handlingStep(a: Act): bool = a.live and a.stage == "handling" and not(a.inflight)

  /** A step already recorded: replay returns its result and `fn` is not called. */
  action recallStep(h: str): bool = {
    val a = acts.get(h)
    all {
      handlingStep(a), a.idx < STEPS, a.recorded.contains(a.idx),
      acts' = acts.set(h, { ...a, idx: a.idx + 1 }),
      store' = store, world' = world, ghost' = ghost, now' = now,
    }
  }

  /** `fn` runs. Its result is not written yet. */
  action runEffect(h: str): bool = {
    val a = acts.get(h)
    val k = (a.handling, a.idx)
    val rerun = ghost.recLog.exists(r => r._1 == a.handling and r._2 == a.idx and r._3 < a.epoch)
    all {
      handlingStep(a), a.idx < STEPS, not(a.recorded.contains(a.idx)),
      acts' = acts.set(h, { ...a, inflight: true }),
      ghost' = {
        ...ghost,
        runs: bump(ghost.runs, k),
        staleRuns: if (a.epoch < store.epoch) ghost.staleRuns.set(a.id, ghost.staleRuns.get(a.id) + 1) else ghost.staleRuns,
        flags: if (rerun) ghost.flags.union(Set("rerun")) else ghost.flags,
      },
      store' = store, world' = world, now' = now,
    }
  }

  /** putStep: the effect's result lands, or is refused and the activation stops. */
  action recordStep(h: str): bool = {
    val a = acts.get(h)
    val k = (a.handling, a.idx)
    all {
      a.live, a.inflight,
      if (stale(a, store)) all {
        store' = store,
        acts' = acts.set(h, ended(a, "fenced")),
        world' = { ...world, calls: settleOn(world.calls, a.id, "rejected", NONE) },
        ghost' = { ...ghost, lost: bump(ghost.lost, k) },
      } else all {
        store' = putStepOf(store, a.handling, a.idx, NONE),
        acts' = acts.set(h, { ...a, idx: a.idx + 1, inflight: false }),
        world' = world,
        ghost' = { ...ghost, recLog: ghost.recLog.union(Set((a.handling, a.idx, a.epoch))) },
      },
      now' = now,
    }
  }

  /** msg.reply(v): held with the message's commit. */
  action reply(h: str): bool = {
    val a = acts.get(h)
    all {
      handlingStep(a), a.idx == STEPS, isCall(store, a.handling), a.replies.length() < 2,
      // the answer differs per activation: a reply computed from anything unrecorded
      acts' = acts.set(h, { ...a, replies: a.replies.append(a.id * 10 + a.replies.length() + 1) }),
      store' = store, world' = world, ghost' = ghost, now' = now,
    }
  }

  /** The answers a commit records: the first reply only, as core's reply is once. */
  pure def results(a: Act): List[int] =
    if (bug("doubleReply") or a.replies.length() == 0) a.replies else List(a.replies[0])

  /** The handler ends and asks for its next message: commit, release, take. */
  action askNext(h: str): bool = {
    val a = acts.get(h)
    val m = store.msgOf.get(a.handling)
    val st = a.st.append(m)
    val res = results(a)
    val s1 = commitOf(store, a.handling, st, res, now)
    val skippedCall = a.skipped.exists(q => isCall(store, q))
    val answered = if (isCall(store, a.handling) and res.length() > 0) settleOn(world.calls, a.id, "answered", res[0]) else world.calls
    // latest() passed over a call: its callers are told it was dropped, once the commit lands
    val released = if (skippedCall and not(bug("latestStrands"))) settleOn(answered, a.id, "rejected", NONE) else answered
    val a1 = take({
      ...a, st: st, cursor: a.handling,
      waitingCall: a.waitingCall and not(isCall(store, a.handling)) and not(skippedCall and not(bug("latestStrands"))),
    }, s1)
    val a2 = if (a1.broken and a1.stage == "waiting") ended(a1, "fenced") else a1
    all {
      handlingStep(a), a.idx == STEPS, isCall(store, a.handling) implies a.replies.length() >= 1,
      if (stale(a, store)) all {
        store' = store,
        acts' = acts.set(h, ended(a, "fenced")),
        world' = { ...world, calls: settleOn(world.calls, a.id, "rejected", NONE) },
        ghost' = ghost,
      } else all {
        store' = s1,
        acts' = acts.set(h, a2),
        world' = { ...world, calls: if (a2.live) released else settleOn(released, a.id, "rejected", NONE) },
        ghost' = {
          ...ghost,
          commits: ghost.commits.append(a.handling),
          acked: ghost.acked.union(a.skipped).union(Set(a.handling)),
          flags: if (store.answer != NONE and s1.answer != store.answer) ghost.flags.union(Set("answerChanged")) else ghost.flags,
          leasedUntil: NONE,
        },
      },
      now' = now,
    }
  }

  // ---------- faults ----------

  /** The handler throws: record the attempt (due at once), or dead-letter on the last one. */
  action userThrow(h: str): bool = {
    val a = acts.get(h)
    val attempt = a.recorded.filter(i => i < 0).size() + 1
    val fencedOutcome = if (bug("fencedCrash")) "crashedFenced" else "fenced"
    val dead = attempt >= MAX_ATTEMPTS
    val leaked = if (bug("deadRelease") and dead and a.replies.length() > 0) settleOn(world.calls, a.id, "answered", a.replies[0]) else world.calls
    all {
      handlingStep(a), world.faults < MAX_FAULTS,
      if (stale(a, store)) all {
        store' = store,
        acts' = acts.set(h, ended(a, fencedOutcome)),
        ghost' = ghost,
      } else if (not(dead)) all {
        store' = putStepOf(store, a.handling, 0 - attempt, now),
        acts' = acts.set(h, ended(a, "crashed")),
        ghost' = { ...ghost, attempts: ghost.attempts.set(a.handling, ghost.attempts.get(a.handling) + 1), leasedUntil: NONE },
      } else all {
        store' = deadOf(store, a.handling, a.before, now),
        acts' = acts.set(h, ended(a, "crashed")),
        ghost' = {
          ...ghost,
          attempts: ghost.attempts.set(a.handling, ghost.attempts.get(a.handling) + 1),
          commits: ghost.commits.append(a.handling),
          acked: ghost.acked.union(a.skipped),
          leasedUntil: NONE,
          flags: if (a.before != store.snapshot) ghost.flags.union(Set("deadMoved")) else ghost.flags,
        },
      },
      world' = { ...world, faults: world.faults + 1, calls: settleOn(if (stale(a, store)) world.calls else leaked, a.id, "rejected", NONE) },
      now' = now,
    }
  }

  /** The host dies outright: no more actions from this activation. */
  action crash(h: str): bool = {
    val a = acts.get(h)
    all {
      a.live, world.faults < MAX_FAULTS,
      acts' = acts.set(h, ended(a, "crashed")),
      world' = { ...world, faults: world.faults + 1, calls: settleOn(world.calls, a.id, "rejected", NONE) },
      ghost' = if (a.inflight) { ...ghost, lost: bump(ghost.lost, (a.handling, a.idx)) } else ghost,
      store' = store, now' = now,
    }
  }

  // ---------- eviction ----------

  /** The durable hold: a message queued or in flight, or a cast taken and not yet journaled. */
  pure def holding(a: Act): bool =
    not(empty(a)) or a.stage == "handling" or (a.accepted.length() > 0 and not(a.broken) and not(bug("evictMidAppend")))
      or a.rescued.length() > 0

  /** What a registry will not evict: the durable hold, or a call core has not answered. */
  def busy(a: Act): bool =
    holding(a) or TRIESET.exists(k => world.calls.get(k).st == "waiting" and world.calls.get(k).act == a.id)

  /** A registry evicts an idle entry: the instance is disposed, and its appender runs on with what it took. */
  action evict(h: str): bool = {
    val a = acts.get(h)
    val taken = if (a.broken) List() else a.accepted.foldl(List(), (l, m) => l.append((m, a.epoch)))
    all {
      a.live, not(busy(a)),
      acts' = acts.set(h, { ...ended(a, "evicted"), accepted: List() }),
      world' = { ...world, orphans: world.orphans.concat(taken) },
      store' = store, ghost' = ghost, now' = now,
    }
  }

  /** An evicted instance's append: it lands if no later load claimed the key, and the cast is lost if one did. */
  action orphanAppend: bool = {
    val o = if (world.orphans.length() > 0) world.orphans[0] else (0, NONE)
    val lands = o._2 == store.epoch
    all {
      world.orphans.length() > 0,
      store' = if (lands) appendTo(store, o._1, now) else store,
      world' = { ...world, orphans: world.orphans.slice(1, world.orphans.length()) },
      ghost' = if (lands) ghost else { ...ghost, flags: ghost.flags.union(Set("castLost")) },
      acts' = acts, now' = now,
    }
  }

  // ---------- M3: time and schedulers ----------

  action tick: bool = all {
    quiet(drainFor) or now < MAX_TIME,
    now' = now + 1,
    store' = store, acts' = acts, world' = world, ghost' = ghost,
  }

  /** store.due leases the key until now + LEASE in the same operation; the scheduler looks it up on its host. */
  action due(sch: str, newest: bool): bool = {
    val h = hostOf(sch)
    val leased = { ...store, wake: now + LEASE }
    val id = world.loads + 1
    val r = activation(leased, id, newest)
    val activates = vacant(acts.get(h)) and (world.loads < MAX_LOADS or quiet(drainFor))
    val g = if (activates) replaced(ghost, acts.get(h)) else ghost
    all {
      store.wake != NONE, store.wake <= now,
      store' = if (activates) r.s else leased,
      acts' = if (activates) acts.set(h, r.a) else acts,
      world' = if (activates) { ...world, loads: id } else world,
      ghost' = {
        ...g,
        wakes: ghost.wakes + 1,
        leasedUntil: now + LEASE,
        flags: if (ghost.leasedUntil != NONE and ghost.leasedUntil > now) ghost.flags.union(Set("doubleWake")) else ghost.flags,
      },
      now' = now,
    }
  }

  // ---------- the drain: no more faults, fixed priority ----------

  pure def canAppend(a: Act): bool = (a.live or a.outcome == "fenced") and a.accepted.length() > 0
  pure def canReclaim(a: Act): bool = not(a.live) and a.outcome == "fenced" and a.accepted.length() == 0 and a.rescued.length() > 0
  pure def canRecall(a: Act): bool = handlingStep(a) and a.idx < STEPS and a.recorded.contains(a.idx)
  pure def canRun(a: Act): bool = handlingStep(a) and a.idx < STEPS and not(a.recorded.contains(a.idx))
  pure def canRecord(a: Act): bool = a.live and a.inflight
  def canReply(a: Act): bool = handlingStep(a) and a.idx == STEPS and isCall(store, a.handling) and a.replies.length() == 0
  def canNext(a: Act): bool = handlingStep(a) and a.idx == STEPS and (isCall(store, a.handling) implies a.replies.length() >= 1)
  def canLocal(h: str): bool = {
    val a = acts.get(h)
    canAppend(a) or canReclaim(a) or canRecall(a) or canRun(a) or canRecord(a) or canReply(a) or canNext(a)
  }

  action goQuiet: bool = all {
    not(quiet(drainFor)),
    drainFor' = 0,
    store' = store, acts' = acts, world' = world, ghost' = ghost, now' = now,
  }

  // the host and scheduler the drain acts through: the first that can move, h1 before h2
  def drainHost: str = if (canLocal("h1")) "h1" else "h2"
  def drainSch: str = if (acts.get("h1").live) "s2" else "s1"

  // The drain starts with probability 1/12 per step once something has loaded.
  // Its choices are single-valued nondets, so a trace records them as picks.
  action step: bool =
    if (quiet(drainFor)) any {
      {
        nondet h = Set(drainHost).oneOf()
        nondet sch = Set(drainSch).oneOf()
        nondet newest = Set(false).oneOf()
        val a = acts.get(h)
        if (canAppend(a)) all { appendCast(h), drainFor' = drainFor + 1 }
        else if (canReclaim(a)) all { reclaim(h), drainFor' = drainFor + 1 }
        else if (canRecall(a)) all { recallStep(h), drainFor' = drainFor + 1 }
        else if (canRun(a)) all { runEffect(h), drainFor' = drainFor + 1 }
        else if (canRecord(a)) all { recordStep(h), drainFor' = drainFor + 1 }
        else if (canReply(a)) all { reply(h), drainFor' = drainFor + 1 }
        else if (canNext(a)) all { askNext(h), drainFor' = drainFor + 1 }
        else if (world.orphans.length() > 0) all { orphanAppend, drainFor' = drainFor + 1 }
        else if (store.wake != NONE and store.wake <= now) all { due(sch, newest), drainFor' = drainFor + 1 }
        else all { tick, drainFor' = drainFor + 1 }
      },
    }
    else {
      nondet go = 1.to(12).oneOf()
      if (go == 1 and world.loads >= 1) goQuiet else faultyStep
    }

  /** Faults and clients only, never draining: what the safety runs use. */
  action faultyStep: bool = all { faulty, drainFor' = drainFor }

  action faulty: bool = any {
      { nondet h = HOSTS.oneOf() nondet newest = Set(true, false).oneOf() load(h, newest) },
      { nondet h = HOSTS.oneOf() nondet m = CASTS.oneOf() sendCast(h, m) },
      { nondet h = HOSTS.oneOf() appendCast(h) },
      { nondet h = HOSTS.oneOf() reclaim(h) },
      { nondet h = HOSTS.oneOf() sendCall(h) },
      { nondet h = HOSTS.oneOf() recallStep(h) },
      { nondet h = HOSTS.oneOf() runEffect(h) },
      { nondet h = HOSTS.oneOf() recordStep(h) },
      { nondet h = HOSTS.oneOf() reply(h) },
      { nondet h = HOSTS.oneOf() askNext(h) },
      { nondet h = HOSTS.oneOf() userThrow(h) },
      { nondet h = HOSTS.oneOf() crash(h) },
      { nondet h = HOSTS.oneOf() evict(h) },
      orphanAppend,
      tick,
      { nondet sch = SCHEDULERS.oneOf() nondet newest = Set(true, false).oneOf() due(sch, newest) },
    }

  // ---------- invariants (M1) ----------

  def recordsOf(k: (int, int)): int = ghost.recLog.filter(r => r._1 == k._1 and r._2 == k._2).size()
  def inflightOn(k: (int, int)): int = HOSTS.filter(h => {
    val a = acts.get(h)
    a.live and a.inflight and a.handling == k._1 and a.idx == k._2
  }).size()

  /** A step is recorded at most once, ever. */
  val recordedOnce = tuples(SEQS, IDX).forall(k => recordsOf(k) <= 1)

  /** Every run of an effect is its one record, a record lost in flight (a crash or a fence between
   * running and recording), or still in flight: so with nothing in flight, runs <= 1 + lost. */
  val effectRunsBounded = tuples(SEQS, IDX).forall(k => ghost.runs.get(k) == recordsOf(k) + ghost.lost.get(k) + inflightOn(k))

  /** No activation runs an effect recorded before it loaded: replay returns the record. */
  val recordedNeverRerun = not(ghost.flags.contains("rerun"))

  /** A superseded activation runs at most one effect before its next write stops it. */
  val staleRunsAtMostOne = ACTS.forall(i => ghost.staleRuns.get(i) <= 1)

  /** Every commit moves the cursor strictly forward: no message is acknowledged twice. */
  val cursorMonotonic = ghost.commits.foldl((0, true), (acc, c) => (c, acc._2 and c > acc._1))._2

  val cursorBounded = store.cursor <= store.appended and HOSTS.forall(h => acts.get(h).cursor <= store.appended)

  /** A write under an epoch below the store's changes nothing. Every write the model makes goes
   * through `stale`, so this holds by construction here; the trace replay holds the real store to it. */
  val staleEpochInert = not(ghost.flags.contains("staleWrite"))

  /** A committed answer never changes. */
  val answerStable = not(ghost.flags.contains("answerChanged"))

  /** A caller is told only what is committed, and only what is committed. */
  val replyAfterCommit = TRIESET.forall(k => {
    val c = world.calls.get(k)
    c.st == "answered" implies (store.answer != NONE and c.value == store.answer)
  })

  /** A key with unacknowledged messages has a wake time. */
  val noStrandedWork = store.appended > store.cursor implies store.wake != NONE

  /** Failed attempts on one message never exceed maxAttempts, and a dead letter used them all. */
  val deadLetterBound = SEQS.forall(q => ghost.attempts.get(q) <= MAX_ATTEMPTS)
    and store.dead.forall(q => ghost.attempts.get(q) == MAX_ATTEMPTS)

  /** A message is never both acknowledged and dead-lettered. */
  val ackedXorDead = ghost.acked.intersect(store.dead) == Set()

  /** A dead letter keeps the state the message was handed out against, which is the committed one. */
  val deadKeepsCommitted = not(ghost.flags.contains("deadMoved"))

  /** An activation waiting for messages with nothing queued holds no caller. */
  val noIdleWaiter = HOSTS.forall(h => {
    val a = acts.get(h)
    (a.live and a.stage == "waiting" and empty(a) and not(a.broken))
      implies TRIESET.forall(k => not(world.calls.get(k).st == "waiting" and world.calls.get(k).act == a.id))
  })

  /** Superseded is not a crash: an activation refused with Fenced ends, so no supervisor restarts it into a fight. */
  val fencedEnds = HOSTS.forall(h => acts.get(h).outcome != "crashedFenced")

  /** latest() never passes over a message an earlier activation started. Checked on the key's owner:
   * a superseded activation's skips may since have been started by the one that replaced it. */
  val startedNeverSkipped = HOSTS.forall(h => {
    val a = acts.get(h)
    (a.live and a.stage == "handling" and a.epoch == store.epoch) implies a.skipped.forall(q => not(started(store, q)))
  })

  /** A cast an evicted instance had taken is journaled, never refused by the load that followed the eviction. */
  val evictionKeepsCasts = not(ghost.flags.contains("castLost"))
  /** A cast a fenced activation took and could not journal is handed to onLost, not dropped. */
  val fencedCastsReported = not(ghost.flags.contains("castSilent"))
  /** ...and goes to onLost only once the instance has claimed the key back maxReclaims times. */
  val fencedCastsReclaimed = not(ghost.flags.contains("castNotReclaimed"))

  /**
   * Every cast sent is journaled once, still held by an instance (taken,
   * rescued, or an evicted one's appender), handed to onLost, or gone with a
   * host that died: none vanishes, and none is journaled twice.
   */
  val castsAccounted = {
    val journaled = SEQS.filter(q => q <= store.appended and CASTS.contains(store.msgOf.get(q))).size()
    val held = HOSTS.fold(0, (n, h) => n + acts.get(h).accepted.length() + acts.get(h).rescued.length())
    world.sent.size() == journaled + held + world.orphans.length() + ghost.reported + ghost.gone
  }

  /** At most one journaled copy of the call is unacknowledged. */
  val oneCallInFlight = between(store.cursor + 1, store.appended).filter(q => isCall(store, q)).size() <= 1

  // ---------- invariants (M3) ----------

  /** `due` never hands out a key whose lease is still running. */
  val oneWakePerLease = not(ghost.flags.contains("doubleWake"))

  /** A wake that meets a live activation elsewhere: the later load wins, the earlier ends as
   * fenced (not crashed) having run at most one more effect, and no message commits twice. */
  val redeliveryFenced = cursorMonotonic and fencedEnds and staleRunsAtMostOne and staleEpochInert

  // ---------- bounded liveness ----------

  /** K drain steps after the last fault, every appended message is acknowledged or dead, every caller settled. */
  val eventuallyAcknowledged = drainFor >= K implies (
    store.cursor == store.appended
    and TRIESET.forall(k => world.calls.get(k).st != "waiting")
  )

  /** K drain steps after the last fault, nothing is left waiting for a wake. */
  val eventuallyWoken = drainFor >= K implies store.wake == NONE

  val safety = recordedOnce and effectRunsBounded and recordedNeverRerun and staleRunsAtMostOne and cursorMonotonic
    and cursorBounded and staleEpochInert and answerStable and replyAfterCommit and noStrandedWork
    and deadLetterBound and ackedXorDead and deadKeepsCommitted and noIdleWaiter and fencedEnds and oneCallInFlight
    and startedNeverSkipped and evictionKeepsCasts and fencedCastsReported and fencedCastsReclaimed and castsAccounted
    and oneWakePerLease and redeliveryFenced

  val all_ = safety and eventuallyAcknowledged and eventuallyWoken
}
