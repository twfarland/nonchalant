# The durable journal, as a model

`durable.qnt` is a Quint model of what `src/durable.ts` and `src/memory-store.ts`
do for one key: a store, up to two activations on different hosts, callers, a
clock, and two schedulers. Each action is one thing the code can do between
two awaits, so running an effect and recording it are separate actions and a
crash can land between them. The top of the file describes the model's shape,
and where an extension plugs in; `durable_tx.qnt` (M2, below) is one. The
modules a run picks with `--main` are in `durable_runs.qnt` (`fixed`) and
`durable_bugs.qnt` (`buggy*`). Quint hands Apalache every module of the files a
run loads, and its request has a size limit, so the model file holds only the
model and `fixed` sits alone.

Sizes: 3 messages (two casts and a call retried at most once more under its id),
2 steps per message, `maxAttempts` 2, 2 hosts, 2 schedulers, 3 loads, 2 faults
(a host crash or a handler throw), the clock up to 6.

## What it checks

Safety, every state (`safety`):

| invariant | the promise |
| --- | --- |
| `recordedOnce`, `effectRunsBounded` | a step is recorded at most once; every run is its record, a run lost in flight, or still in flight |
| `recordedNeverRerun` | replay never reruns an effect recorded before it loaded |
| `staleRunsAtMostOne` | a superseded activation runs at most one effect before its next write stops it |
| `cursorMonotonic`, `cursorBounded` | commits move the cursor strictly forward, never past the log |
| `staleEpochInert` | a stale write changes nothing (holds by construction in the model; the replay holds the real store to it) |
| `answerStable`, `replyAfterCommit` | a committed answer never changes; a caller is told only the committed answer |
| `noStrandedWork` | unacknowledged messages imply a wake time |
| `deadLetterBound`, `ackedXorDead`, `deadKeepsCommitted` | attempts never exceed `maxAttempts`; never both acked and dead; a dead letter keeps the committed state |
| `noIdleWaiter` | an activation waiting with nothing queued holds no caller |
| `fencedEnds` | an activation refused with `Fenced` ends; it does not crash into a restart (its instance may `reclaim`, below) |
| `oneCallInFlight` | at most one unacknowledged copy of a call |
| `evictionKeepsCasts` | a cast an evicted instance had taken and not yet journaled is never refused by the load after the eviction |
| `fencedCastsReclaimed` | a cast a fenced activation took and could not journal (refused, queued behind a refusal, or sent after one) is rescued: the instance claims the key back (`reclaim`: a fresh load on the same host) and journals it first, up to `maxReclaims` times |
| `fencedCastsReported` | past `maxReclaims`, such a cast is handed to `onLost`, never dropped in silence; the replay compares the model's `reported` count with the real `onLost` calls at every step |
| `castsAccounted` | every cast sent is journaled exactly once, still held (taken, rescued, or with an evicted instance's appender), handed to `onLost`, or gone with a host that died |
| `startedNeverSkipped` | `latest()` never passes over a message an earlier activation started |
| `oneWakePerLease`, `redeliveryFenced` | `due` never hands out a leased key; a wake that meets a live activation fences it, and nothing commits twice |

Liveness is checked as bounded liveness. `goQuiet` starts a drain: no more
faults or sends, and a fixed priority among the progress actions (local work,
then a due wake, then time). `eventuallyAcknowledged` and `eventuallyWoken`
say that `K` = 70 drain steps after the last fault, every appended message is
acknowledged or dead, every caller is settled, and no wake is left set.

## Running it

```sh
# the simulator: safety under faults, and everything with the drain
npx -y pnpm@10.33.0 quint run --main=fixed --step=faultyStep --invariant=safety --max-samples=100000 --max-steps=40 packages/durable/spec/durable_runs.qnt
npx -y pnpm@10.33.0 quint run --main=fixed --invariant=all_ --max-samples=100000 --max-steps=100 packages/durable/spec/durable_runs.qnt
# Apalache, bounded
npx -y pnpm@10.33.0 quint verify --main=fixed --step=faultyStep --invariant=safety --max-steps=7 packages/durable/spec/durable_runs.qnt
```

Go through `pnpm quint` (scripts/quint.ts): on Windows it starts the Apalache
server `verify` needs.

## The counterexamples it found

`BUGS` names the code paths as they were before the fixes. Each `buggy*`
module reproduces one, for example:

```sh
npx -y pnpm@10.33.0 quint run --main=buggyLatestStrands --step=faultyStep --invariant=safety --max-samples=20000 --max-steps=30 --seed=1 packages/durable/spec/durable_bugs.qnt
```

- `buggyDoubleReply` (`replyAfterCommit`): a handler replies twice. The caller
  heard the first answer and the store kept the second, so a retry heard
  something else.
- `buggyDeadRelease` (`replyAfterCommit`): a call replied, then threw on its last
  attempt. The dead-letter commit recorded no answer, but the caller was told
  one. It took about 300k samples to reach.
- `buggyLatestStrands` (`noIdleWaiter`): `latest()` skipped a queued call and
  acknowledged it. Its caller, and every retry that attached under its id, waited
  until the process ended, and kept it busy and unevictable meanwhile.
- `buggyFencedCrash` (`fencedEnds`): a superseded activation's handler threw, and
  the attempt record it then wrote was refused. The `Fenced` escaped as a crash,
  so `restart: 'on-crash'` reloaded and claimed the key back from its owner.

- `buggySilentFence` (`fencedCastsReported`): a cast whose append a later
  load refused was dropped, as were the casts queued behind it and any sent
  to the broken activation after; nothing was told. Now each goes to
  `onLost`. Found by review; no idle eviction is needed, only a second
  activation of the key (another host).

- `buggyNoReclaim` (`fencedCastsReclaimed`): the fix above, before the next
  one. A cast the fence refused went to `onLost`, so it reached the key's
  owner only if the application routed it there. Now the instance claims the
  key back and journals it; `onLost` is told only past `maxReclaims`.

- `buggyEvictMidAppend` (`evictionKeepsCasts`): a cast is taken off the
  mailbox (`sendCast`) and journaled later (`appendCast`). The durable hold
  counted only journaled messages, so a registry evicted the instance between
  the two; the next lookup loaded the key, raising its epoch, and the evicted
  instance's append (`orphanAppend`) was refused with `Fenced` and dropped. The
  cast was lost with nothing told. Now the hold covers every message taken and
  not yet journaled. Found by review, then modelled; `evict` in the fixed model
  checks, on every replayed trace, that the code holds nothing when it is evicted.

- `buggyLatestSkipsStarted` (`startedNeverSkipped`): found by M2's
  `eventuallyNotified`. A host died after a message's first step, and the next
  activation read `self.latest()`, which passed over the half-done message to
  take a newer one. Its recorded steps stood, and the rest of it never ran: charged,
  never shipped. Now `latest()` takes the oldest started message first. "Oldest"
  matters. A second run found two started messages: a `latest()` activation had
  started the newer one and died, and then a plain one started the older one.

The trace replay found one more: a refused append, made while a message was in
flight, cleared the "inside a message" flag. A handler throw after it was then
not counted, and the activation crashed instead of ending as fenced. Each has a
regression test in `test/findings.test.ts`.

## Traces drive the code

`traces/` holds 105 short traces (64 from M1, and 41 `tx-` traces from M2) from `quint run --mbt` at fixed seeds. They are
committed, so `pnpm test` needs neither Quint nor Java. `test/model.test.ts`
replays each one through the real `durable()` over `memoryStore`:

- `load` spawns an activation on a host, and `crash` and `evict` dispose it.
- A store wrapper holds each effect's record between `runEffect` and
  `recordStep`, and each cast's append between `sendCast` and `appendCast`.
- Each activation's `self.busy()` holds are counted and compared with the
  model's durable hold, and an `evict` asserts the code holds nothing.
- The process under test waits at a gate before each step and after its last.
  That is how `recallStep`, `reply`, `askNext` and `userThrow` are delivered.
- `due` is a real `scheduler().tick()`.

After every step it compares the store (epoch, log, cursor, snapshot, step
table, answer, dead letters, wake time), which activations are live and how the
others ended, every caller's outcome, and the run count of each effect. To
regenerate the traces:

```sh
node --experimental-strip-types --no-warnings packages/durable/spec/traces.ts
```

## M2: transactional steps (`durable_tx.qnt`)

`durable_tx.qnt` imports the model and adds one variable, `tx`, plus an atomic
`stepTx` action. In one transition, `stepTx` compares the epoch (a stale one
ends the activation fenced, with nothing written), runs the local write, and
records the step. That is `d.local` over a `TransactionalStore`. Every message
runs two steps: step 0 is the local write and step 1 tells a receiver by call,
under callId = the message's seq. The receiver is a durable callee taken as
atomic, because M1 already checks a callee whose call is retried under one id
across crashes. `txThrow` is `fn` throwing inside the transaction.

The way it runs is chosen by the init action, not by an instance per way. One
instance per way would put the run past Apalache's request size.

| init | the code it is | breaks |
| --- | --- | --- |
| `initFixed` | `d.local`, then `d.call` | nothing |
| `initPlain` | the local write as a plain `step` | `localExactlyOnce` |
| `initCastNotify` | the notify as a cast, with no id | `notifiedOnce` |
| `initSendInside` | the notify sent from inside `fn` | `notifiedAfterCommit` |

| invariant | the promise |
| --- | --- |
| `localExactlyOnce` | every local write happens at most once per (seq, index) |
| `localLandsWithRecord` | as many local writes as step records, never a write without one |
| `notifiedAfterCommit` | the receiver hears of a write only once it has committed |
| `notifiedOnce` | the receiver journals each notify once, across every replay of the sender |
| `eventuallyNotified` | after the drain, every committed write was notified, unless its message was dead-lettered |

`txSafety` is these plus every M1 safety invariant; `txAll` adds the M1
liveness properties and `eventuallyNotified`.

The plain-step counterexample, from Apalache, the shortest at five steps:
host h1 loads and takes a message; host h2 loads, which supersedes h1, and
replays the message; h2 runs the local write; then h1, stale but not refused yet
(fencing acts at writes), runs it too. The write lands twice. The simulator also
finds the single-host form: the write runs, the host dies before the record,
and the next activation writes again. `test/findings.test.ts`
("localExactlyOnce") reproduces both against the real code, and
`docs/recipes.md` ("Replay-safe local writes") is the workaround for a store
that is not transactional.

```sh
# the fixed way: safety under faults, and everything with the drain
npx -y pnpm@10.33.0 quint run --main=durable_tx --init=initFixed --step=faultyStepTx --invariant=txSafety --max-samples=20000 --max-steps=40 packages/durable/spec/durable_tx.qnt
npx -y pnpm@10.33.0 quint run --main=durable_tx --init=initFixed --step=stepAll --invariant=txAll --max-samples=20000 --max-steps=100 packages/durable/spec/durable_tx.qnt
npx -y pnpm@10.33.0 quint verify --main=durable_tx --init=initFixed --step=faultyStepTx --invariant=txSafety --max-steps=5 packages/durable/spec/durable_tx.qnt
# the ways around it, each failing its invariant
npx -y pnpm@10.33.0 quint verify --main=durable_tx --init=initPlain --step=faultyStepTx --invariant=localExactlyOnce --max-steps=5 packages/durable/spec/durable_tx.qnt
npx -y pnpm@10.33.0 quint run --main=durable_tx --init=initCastNotify --step=faultyStepTx --invariant=notifiedOnce --max-samples=20000 --max-steps=30 --seed=1 packages/durable/spec/durable_tx.qnt
npx -y pnpm@10.33.0 quint run --main=durable_tx --init=initSendInside --step=faultyStepTx --invariant=notifiedAfterCommit --max-samples=20000 --max-steps=30 --seed=1 packages/durable/spec/durable_tx.qnt
```

The `tx-` traces replay through `test/model.test.ts` like the M1 ones. There,
step 0 is `d.local` over `memoryTxStore`, whose transaction also bumps a
per-message row, and step 1 is a `d.call` to a real durable receiver. After
each step the replay compares the rows written and the receiver's journal and
answers with the model.

What the model leaves to the reader: the receiver is atomic, so a receiver
crash between journaling and answering is M1's to check (it does, as a call
retried under one id). The model also has no outbox table. A message to another
process is the sender's own journaled work, resent by redelivery and deduplicated
by its callId. The one gap it states is a sender message dead-lettered between
the write and the call (`eventuallyNotified` excludes it).
