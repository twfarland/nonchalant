# Processes on the server

[`@nonchalant/core`](../packages/core) has no browser dependency, so the
processes that hold a page's state can hold a server's state too. They fit
there naturally. A process is a mailbox, a generator, and a supervisor, which
is close to what Erlang calls an actor, and actors have been a dependable way
to build servers for a long time.

This guide covers three ways to use processes on a server: as virtual actors
addressed by name, as durable workflows that survive a crash, and as agent
loops. It also says where the library stops, so you know what to bring
yourself.

It assumes you have read [Concepts](concepts.md), which introduces processes,
the registry, and the wire.

## What is already an actor

Most of what an actor system provides is already in the core:

| you want | what it is here |
|---|---|
| a mailbox, in order | `for await (const msg of self)` handles one message at a time, so repeated submissions queue instead of racing |
| cast and call | `cast` and `call`, kept apart by the type system |
| supervision | `restart: 'on-crash'` with a budget; after a terminal crash, `error` stays readable |
| cancellation | pass `self.signal` to fetches; disposal aborts it |
| a linked lifetime | children spawned inside a process die with it |
| addressing by name | `registry.lookup(name, args)` is get-or-spawn |
| activation and deactivation | that lookup activates; `evict` deactivates after idle |

The last two rows are the lifecycle of virtual actors, such as Orleans grains
and Dapr actors. The first lookup starts an entry and later lookups share it.
Once its last watcher leaves and its idle timer runs out, the registry
reclaims it. Nobody has to create or destroy an actor by hand.

## Durability

Some server state can be lost in a restart without anyone minding, such as
who is typing in a chat room. Other state can't, such as an order halfway
through checkout. [`@nonchalant/durable`](../packages/durable) records a
process's messages and effects so it can recover where it left off.

It does this without a new runtime or a workflow server to run.
`durable(proc, opts)` returns an ordinary `Proc`, so it can be registered,
reached over the wire, and bound to a view like any other process. Nothing
that reads it needs to know it is durable.

The process inside is written like every other process in this repo. The one
visible difference is that its effects go through `step`:

```ts
import type { Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'

type Order = { status: 'open' | 'charged' | 'shipped'; total: number; charged: number }
type OrderMsg =
  | Cast<{ type: 'add'; price: number }>
  | Cast<{ type: 'checkout' }>

declare const payments: { charge(amount: number, opts: { key: string }): Promise<{ amount: number }> }

const order: DurableProc<Order, OrderMsg, { id: string }> = async function* (self, _args, d) {
  let s = d.seed                                          // the last committed state, or the seed
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'add':
        s = { ...s, total: s.total + msg.price }
        break
      case 'checkout': {
        if (s.status !== 'open') continue                       // no state change, no yield
        const receipt = await d.step('charge', (key) => payments.charge(s.total, { key }))
        s = { ...s, status: 'charged', charged: receipt.amount }
        yield s
        await d.sleep('cool-off', 3600_000)                     // the deadline is journaled, not the timer
        s = { ...s, status: 'shipped' }
        break
      }
    }
    yield s
  }
}
```

Registering it is the same as registering anything else:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'
type Order = { status: 'open' | 'charged' | 'shipped'; total: number; charged: number }
type OrderMsg = Cast<{ type: 'add'; price: number }> | Cast<{ type: 'checkout' }>
declare const order: DurableProc<Order, OrderMsg, { id: string }>
-->
```ts
import { define, registry } from '@nonchalant/core'
import { durable, memoryStore } from '@nonchalant/durable'

const orders = registry({
  order: define(durable(order, {
    store: memoryStore(),
    key: (a: { id: string }) => a.id,
    seed: { status: 'open', total: 0, charged: 0 },        // where a new order starts
  })),
})
```

### What a durable body does differently

A suspended generator can't be written to disk, so recovery doesn't try to
resume one. Instead it starts the generator again from the last committed
snapshot and delivers the message that was in progress a second time. That
one choice explains the five habits a durable body keeps, which an ordinary
process can ignore:

- **Start from `d.seed`.** It is the last committed state, or the `seed`
  option when the key has never committed, and the body needn't know which.
  Only what the process yields survives: a local variable that isn't part of
  the yielded state starts over after a restart.
- **Put every side effect in a `step`,** and hand its idempotency key to the
  service it calls. Code outside a step runs again on replay.
- **Keep the steps of one message in the same order.** Replay pairs results
  with steps by position, and refuses to start if the names drift.
- **Expect a self-cast to arrive twice.** A replayed message runs its
  `self.cast` again, so a message a body sends itself should carry enough to
  recognize a repeat. `examples/job` tags each `next` with its run and
  position, and ignores one that doesn't match its state.
- **Version the snapshot when its shape changes.** Stored snapshots and queued
  messages outlive the code that wrote them ([Changing the state's shape](#changing-the-states-shape)).

### The transaction boundary is one message

What gets saved, and when, fits in three steps:

1. A message is journaled **before** it is handled.
2. Each `step` is journaled as it completes.
3. When the process asks for its **next** message, the state it produced, the
   cursor past the handled message, and the answers it gave to calls are
   committed together, in one store transaction.

Suppose the host dies partway through a message. Nothing about that message
was committed, so recovery loads the previous snapshot and delivers the
message again. The handler runs from the top, but each step that had
completed hands back its recorded result instead of running. The card is
charged once.

**Published is not committed.** A `yield` reaches readers (a bound view, a
wire client) as soon as it happens, which is what keeps a view live. It is
committed only when the process asks for its next message. A crash in between
rolls it back: recovery restores the previous snapshot and handles the message
again. A reader can therefore see a state disappear and then come back,
usually identical, because the completed steps return their saved results.

Two habits follow from that. Don't treat a state you observed as saved: a
caller that needs to know should `call`, because an answer is released only
after its commit. And don't answer a call and then wait inside the same
handler. The answer is held until the handler asks for its next message, so a
`reply` followed by a long `sleep` keeps the caller waiting for the whole
sleep. End the handler, and continue from the next message.

All of this works because `Self` is an interface. The wrapper hands the body a
mailbox that acknowledges as it goes, and the body's code doesn't change.

### What it guarantees, and what it does not

Each promise below is exact, and so is its edge:

- **A step executes at least once and is recorded exactly once.** When a
  `step` already has a recorded result, replay hands back that result and
  doesn't call `fn`. An effect that was *in flight* when the process died runs
  again, because its result never landed.
- **Every step gets an idempotency key.** `fn` receives `key#seq#index`: the
  process key, the message's sequence number, and the step's position. It is
  the same on every replay of that step. Hand it to the outside world, as
  `payments.charge(…, { key })` does above, and at-least-once execution becomes
  exactly-once at the provider.
- **A message an earlier activation started is finished, not skipped.** A
  process reading `self.latest()` passes over queued messages. After a
  restart, though, it first takes the oldest message that already has a step
  or a failed attempt on record, so a half-done message's recorded steps never
  stand with the rest of it unrun. Pinned by `findings.test.ts`
  ("startedNeverSkipped").
- **The step sequence within one message must be stable.** On replay the
  wrapper checks the name recorded at each index. If it drifted, it throws and
  names both, rather than pair the wrong result with the wrong effect.
- **Messages must be plain data, and a call must carry an id.** `durable()`
  accepts `Json | DurableCall`. A call without a `callId` that gets past the
  types is refused at run time: its caller's promise rejects and nothing is
  journaled. See [Durable calls](#durable-calls).
- **A refused write crashes the process.** A message that could not be
  recorded cannot be handled safely, so the process fails at once. Nothing it
  was holding is lost: the casts it took and could not journal, the refused one
  included, go back to its mailbox in order, so a restarted instance handles
  them, and its unanswered calls reject with the crash. Pinned by
  `findings.test.ts` ("no lost casts"). A refusal from a fence is the one
  exception, described in [Several hosts, one key](#several-hosts-one-key).

### Poison messages

Because the journal redelivers an unfinished message first, a message that
throws every time would crash every activation of its key, forever.
`maxAttempts` puts a limit on that:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import { define } from '@nonchalant/core'
import { durable, memoryStore } from '@nonchalant/durable'
import type { DurableProc } from '@nonchalant/durable'
type Order = { status: 'open' | 'charged' | 'shipped'; total: number; charged: number }
type OrderMsg = Cast<{ type: 'add'; price: number }> | Cast<{ type: 'checkout' }>
declare const order: DurableProc<Order, OrderMsg, { id: string }>
-->
```ts
const orderDef = define(
  durable(order, {
    store: memoryStore(),
    key: (a: { id: string }) => a.id,
    seed: { status: 'open', total: 0, charged: 0 },
    maxAttempts: 3,
    onPoison: (key, dead) => console.error(`gave up on ${key} #${dead.seq}: ${dead.error}`),
  }),
  { restart: 'on-crash' },
)
```

Each throw while handling a message is recorded in that message's step
journal, so the count survives the very crash it records. On the last attempt
the message moves to a dead letter, in the same commit that steps the cursor
past it, and the state stays as it was before the message. The crash still
surfaces. With `restart: 'on-crash'`, the next instance carries on from the
message after.

Only the message's own failures count. A store failure is not the message's
fault, and neither is a host dying outright, so neither is an attempt. Without
`maxAttempts`, a message is retried on every activation.
`packages/durable/test/guarantees.test.ts` covers each case.

### Changing the state's shape

A snapshot is committed with the `version` the code declared (default 0).
When the state's shape changes, give the code the new version and a
`migrate`:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'
type Order = { status: 'open' | 'charged' | 'shipped'; total: number; charged: number }
type OrderMsg = Cast<{ type: 'add'; price: number }> | Cast<{ type: 'checkout' }>
import { durable, memoryStore } from '@nonchalant/durable'
-->
```ts
type OrderV1 = Order & { currency: 'EUR' | 'USD' }
declare const orderV1: DurableProc<OrderV1, OrderMsg, { id: string }>

durable(orderV1, {
  store: memoryStore(),
  key: (a: { id: string }) => a.id,
  seed: { status: 'open', total: 0, charged: 0, currency: 'EUR' },
  version: 1,
  migrate: (old, from): OrderV1 =>
    from === 0 ? { ...(old as Order), currency: 'EUR' } : (old as OrderV1),   // version 0 meant EUR
})
```

`migrate` runs once on activation, before the process sees `d.seed`, and
the next commit stores the result under the new version. A snapshot from
another version with no `migrate` refuses to start rather than be misread.

Messages still in the log are replayed as they were written. If a message's
shape changes, the handler has to accept both shapes for as long as old
messages can be pending.

### Several hosts, one key

A mailbox keeps its promises only while one activation writes its log. In a
real deployment two hosts can both come to believe they own a key, after a
lease runs out or a network partition heals, so the store enforces single
ownership rather than trusting it.

It does this with an **epoch**. `load` claims the key by raising the epoch,
and every write after it (`append`, `putStep`, `commit`) is conditional on
that epoch. A write from an activation that has since been superseded changes
nothing and rejects with `Fenced`.

The superseded activation then stops. It ends rather than crashes, so no
supervisor restarts it into a fight over the key. That holds even when the
refusal meets a handler that then throws: the attempt it would have recorded
belongs to the later activation. Pinned by `findings.test.ts` ("fencedEnds").
The one exception is an instance holding casts the fence kept out of the log,
which claims the key back, as described
[under Timers and the scheduler](#timers-and-the-scheduler).

So two hosts that both think they own a key can't interleave one log or
overwrite each other's snapshot. The later claim wins (`guarantees.test.ts`,
"two activations of one key").

Fencing acts at writes, which leaves one small edge. A superseded activation
can still run the effect it was about to run before its next write is
refused. That effect then runs again in the later activation, under the same
idempotency key: the usual at-least-once rule.

How that maps to real storage:

- **Postgres:** `load` is `UPDATE instances SET epoch = epoch + 1 WHERE key = $1
  RETURNING …`; every write runs in a transaction that begins with
  `SELECT epoch FROM instances WHERE key = $1 FOR UPDATE` (or folds
  `WHERE key = $1 AND epoch = $2` into the update) and throws `Fenced` on zero
  rows.
- **Redis:** keep the epoch in a key; `load` is `INCR`. Writes are one Lua
  script that compares the epoch and aborts with `Fenced` on a mismatch (or
  `WATCH epoch` / `MULTI` / `EXEC`, treating a nil reply as `Fenced`).
- **SQLite:** one writer per file already, so `BEGIN IMMEDIATE`, compare the
  stored epoch, write, `COMMIT`. The compare catches a second process on the
  same file.

Fencing keeps the log correct. It doesn't decide who *should* own a key: that
is placement (a registry per node, a lease, a consistent hash), and it stays
outside the library.

### Timers and the scheduler

A process that waits an hour shouldn't have to stay in memory for that hour,
and no in-memory timer survives a restart. So `d.sleep(name, ms)` journals its
deadline as a step, and the same write tells the store when the key next
needs waking.

While the process is live, its own timer fires. If the process is gone by
then (evicted, disposed, or its host stopped), a scheduler wakes it:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'
type Order = { status: 'open' | 'charged' | 'shipped'; total: number; charged: number }
type OrderMsg = Cast<{ type: 'add'; price: number }> | Cast<{ type: 'checkout' }>
declare const order: DurableProc<Order, OrderMsg, { id: string }>
declare const fresh: Order
-->
```ts
import { define, registry } from '@nonchalant/core'
import { durable, memoryStore, scheduler } from '@nonchalant/durable'

const store = memoryStore()
const orders = registry({
  order: define(durable(order, { store, key: (a: { id: string }) => a.id, seed: fresh }), { evict: 60_000 }),
})

// every second: ask the store which keys are due, and look each one up
const timers = scheduler({ store, wake: (id) => orders.lookup('order', { id }) })
// timers[Symbol.dispose]() stops it
```

The scheduler only looks keys up, and a lookup is get-or-spawn. A key that is
already live on this node is left alone. A key that isn't live activates,
replays its log, finds the sleep's deadline already passed, and carries on.
The evicted order above ships an hour later with nothing holding it in memory
in between. A failed attempt under `maxAttempts` is due at once, too, so a
message that crashed is redelivered even where no supervisor restarts it.

The store keeps one wake time per key, and follows one rule: a key with
unacknowledged messages always has a wake time. Each write keeps that true:

- `append` sets it, when the key has none, to `redeliverAfter` (default 30
  seconds) from the append. A message still unacknowledged by then is
  presumed abandoned.
- `putStep` replaces it with a deadline.
- `commit` moves it to `redeliverAfter` from the commit when messages remain
  behind the one it acknowledged, and clears it when none do.

`due(now, until, limit)` returns the due keys, earliest first, and in the
same operation moves each one's wake time to `until`. That is a lease. The
scheduler's default lease is 30 seconds, and it must be positive and finite.
A pass ends once a fetch brings no key it hasn't already woken, so a store
whose lease doesn't hold can't keep one pass going forever.

What that gives you:

- **A wake is at-least-once.** If the woken activation dies before it
  commits, the lease runs out and the key comes due again. A scheduler that
  was down catches up on its first pass, since everything past due is still in
  the store.
- **Two schedulers on one store don't both wake a key.** The first `due`
  leases it, and the second doesn't see it.
- **When they do meet, fencing decides.** If a lease runs out while an
  activation is still working, another scheduler can wake the key elsewhere.
  That later `load` claims the key, and the earlier activation stops at its
  next write. Journaled steps don't run again. The step that was in flight
  runs again under the same idempotency key, which is the usual at-least-once
  rule. Set the lease above your slowest message.

So work in flight is never stranded. If a host stops partway through a
message, its key comes due `redeliverAfter` after that message was journaled,
and a scheduler anywhere on the store resumes it, whether or not anything
looks it up.

Idle state, meanwhile, costs the scheduler nothing. A key whose messages are
all acknowledged has no wake time unless it is asleep, so it stays lazy and
activates on its next lookup. Set `redeliverAfter` above your slowest message.
A live activation that is merely slow gets woken again on its own node (a
lookup that does nothing), or fenced by another node's.

`packages/durable/test/scheduler.test.ts` covers each case with fake timers:
a sleeping process resuming with no other lookup, a restarted scheduler
catching up, two schedulers waking a key once, a lease that runs out
mid-message being fenced, and a message interrupted with no deadline resumed
once it is overdue.

**Eviction waits for work in flight.** A durable process holds `self.busy()`
while a message is unacknowledged, and while a cast it has taken is still
being journaled. A registry doesn't evict a busy entry, whether it is idle or
over its cap. It does let go of one parked on a `sleep`, because the journaled
deadline will wake it wherever it is: the order above is evicted during its
hour-long sleep, not kept in memory for it. An explicit `evict()` still
disposes at once, and that is how work in flight is stopped.

**A cast that meets a fence is claimed back.** A cast is durable once it is
journaled, not before. That leaves a small window: another activation can
claim the key while a cast's append is still in flight, through another
host's lookup, say, or an explicit `evict()` followed by a new lookup. The
append is refused with `Fenced`, because the old activation no longer owns the
log, and that activation stops.

The cast isn't dropped, though. The instance claims the key back: a fresh
`load`, which raises the epoch again and replays the log, including whatever
the other activation journaled in the meantime. Then it journals the refused
cast, and any it took after, before anything new. The other activation is
fenced in turn at its next write.

Two hosts that both keep receiving casts for one key can trade it back and
forth this way. Each claim journals what it was holding, and the fence keeps
the log single-writer throughout. So that the trading has an end, an instance
claims the key back at most `maxReclaims` times (default 3). Past that, a
refused cast goes to `onLost(key, msg)` (default `console.error`), which is
where to route it to the owner.

A call the fence refused is handled differently: it is rejected rather than
carried over, and a retry under its `callId` is safe.

`findings.test.ts` ("lostCasts") pins both the cast and the call case, and
`guarantees.test.ts` ("the later load wins the log …") shows two hosts. The
model's `castsAccounted`, `fencedCastsReclaimed` and `fencedCastsReported`
check it. The idle-eviction case is pinned by `findings.test.ts`
("evictionKeepsCasts") and checked by the model's `evictionKeepsCasts`
(`packages/durable/spec/README.md`).

**A replayed sleep keeps its deadline.** When a replayed `sleep` finds its
deadline still ahead, it writes that deadline back as the key's wake time. A
failed attempt makes the key due at once, so its retry runs. Once the retry
parks on the sleep, the key is due at the deadline again, rather than woken
on every lease until then. Pinned by `scheduler.test.ts` ("a failed attempt
beside a sleep").

### Durable calls

A retry is the ordinary way to survive a lost reply, but retrying "reserve
100" is safe only if the callee can recognize the retry. So a call into a
durable process carries a `callId`. The answer is recorded under that id, and
a retry with the same id receives the recorded answer:

<!-- ts-prelude
import type { Call } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
import type { Durable } from '@nonchalant/durable'
declare const d: Durable<{ reserved: number }>
declare const vault: Process<{ balance: number }, Call<{ type: 'reserve'; amount: number; callId: string }, string>>
-->
```ts
// the caller's side: a step whose idempotency key is the callId, so a replay
// calls with the same one
const receipt = await d.call('reserve', (callId) =>
  vault.call({ type: 'reserve', amount: 100, callId }))
```

Inside a durable process, `d.call` makes the id for you, so a caller that is
itself replayed asks with the same id. From there:

- **A repeated call reuses completed work.** The callee replies from its
  record.
- **Two callers with one id wait for one answer.** The second attaches to the
  first instead of queueing a duplicate.
- **A caller that dies after the answer landed retries and gets the same
  answer.** This matters when one agent delegates to another.
- **An answer is released only once it is committed.** The reply is recorded
  in the same transaction that acknowledges the message, and the caller hears
  it after that lands. So no store, however slow, can acknowledge an answered
  call without its answer, and nobody is told something a crash could take
  back. If the callee dies first, the caller's call rejects, the message is
  replayed from its journal, and the retry gets the answer the replay
  committed.
- **A reply counts once.** The first `reply` in a message is the answer, as
  with an ordinary call. A second is ignored, so the caller and the record
  never disagree.
- **A dead-lettered call is not answered.** Nothing is recorded for it, so its
  caller's call rejects with the error even if the handler replied before it
  threw, and a retry under the same id is journaled and handled afresh.
- **A call `self.latest()` passes over is dropped.** Its caller's call rejects
  with `call dropped` once the commit that skipped it lands, as core's mailbox
  rejects a call it lets go of. A retry under the same id is handled afresh.

`findings.test.ts` pins the last three.

Over the wire these hold per principal, because the host namespaces every
client's `callId` by the connection's principal. A `scope` that names a
stable principal (the user id) keeps retries idempotent across reconnects.
Without one, each connection is its own principal, and a retry after a
reconnect runs the work again ([Hosting](hosting.md#durable-call-ids)).

As [above](#the-transaction-boundary-is-one-message), a reply is released when
the process asks for its next message, so a handler that replies and then
sleeps holds the answer for the sleep. Reply at the end of the handler, or
split the wait into its own message.

A `call` from outside a durable process supplies its own id. That id is the
idempotency key of the whole operation, so it should come from the thing
being done (an order number, a request id), not from a random number.

### Writes to the store's own database: `local`

An idempotency key makes a step exactly-once at a provider that honours it.
A write to the database the store itself lives in has no such provider to
lean on. If the host dies after `fn` wrote but before the step was recorded,
the replay writes again.

The model finds two ways for that to happen, and `findings.test.ts`
("localExactlyOnce") reproduces both against the code:

- **A crash between the write and its record.** The message is redelivered,
  the step has no record, and `fn` runs again.
- **A superseded activation.** Host A takes the message and is about to run
  the step. Host B claims the key and replays the message, so its step
  writes. Then A writes too, because fencing acts at writes and A hasn't been
  refused yet. This is the model's shortest trace: five steps.

When the store can run a step inside its own transaction, `d.local` closes
both. `fn` runs inside the transaction that compares the epoch and records the
result, so the write and its record land together or not at all, and a stale
epoch is refused before `fn` runs:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import type { DatabaseSync } from 'node:sqlite'
import type { DurableTxProc, TransactionalStore } from '@nonchalant/durable'
import { durable } from '@nonchalant/durable'
declare const store: TransactionalStore<DatabaseSync>
-->
```ts
type Item = { id: string; status: 'pending' | 'approved' }
type ItemMsg = Cast<{ type: 'approve' }>

const item: DurableTxProc<Item, ItemMsg, { id: string }, DatabaseSync> = async function* (self, { id }, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'approve': {
        if (s.status !== 'pending') continue
        await d.local('approve', (db) => {
          db.prepare('UPDATE items SET status = ? WHERE id = ? AND status = ?').run('approved', id, 'pending')
          return null
        })
        s = { ...s, status: 'approved' }
        break
      }
    }
    yield s
  }
}

const items = durable(item, {
  store,
  key: (a: { id: string }) => a.id,
  seed: ({ id }) => ({ id, status: 'pending' }),           // a seed can be made from the args
})
```

`d.local` exists only on a `DurableTxProc<T, In, Args, Tx>`. Its store must
be a `TransactionalStore<Tx>`, and `Tx` is what `fn` writes through: here the
`DatabaseSync` connection of [`examples/durable-sqlite`](../examples/durable-sqlite).
The type system rejects a body that uses `local` over `memoryStore()`. The
transactional reference store is `memoryTxStore()`, whose `Tx` is a small
table API.

Choosing between them comes down to where the write goes:

- **`step`, for anything outside the store's database.** A charge, an HTTP
  call, a message to a model. It may run twice, so hand its idempotency key to
  the other side.
- **`local`, for writes to the store's own database.** It runs once, and
  synchronously: `fn` returns a value, not a promise, because a transaction
  must not span an await, and a promise returned from `fn` is refused. A throw
  from `fn` rolls back its writes and counts as the message's failed attempt,
  as any handler throw does.
- **Never both in one.** Nothing inside `fn` may leave the database. A call,
  cast, or fetch made from `fn` runs before the transaction commits, so it can
  report a write that then rolls back, and after a crash it is made again with
  no record of the first.

Without a transactional store, local writes need hand-made replay safety
([Replay-safe local writes](recipes.md#replay-safe-local-writes)).

**Telling another process about the write.** This is the outbox problem: the
message must go out only if the write committed, and must reach the receiver
once. A durable process doesn't need an outbox table for it, because the
message journal already does that job. A message whose handler hasn't
finished is redelivered, and the rest of its code runs again. So send with
`d.call` after `d.local` returns:

<!-- ts-prelude
import type { Call } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
import type { DatabaseSync } from 'node:sqlite'
import type { DurableTx } from '@nonchalant/durable'
declare const d: DurableTx<{ approved: boolean }, DatabaseSync>
declare const id: string
declare const audit: Process<string[], Call<{ type: 'approved'; id: string; callId: string }, number>>
-->
```ts
await d.local('approve', (db) => {
  db.prepare('UPDATE items SET status = ? WHERE id = ?').run('approved', id)
  return null
})
await d.call('tell audit', (callId) => audit.call({ type: 'approved', id, callId }))
```

When the receiver is a durable process, that gives:

- **Delivered only after commit.** The call starts after `d.local` returned,
  which is after its transaction committed.
- **Delivered at least once.** Until the call's answer is recorded, every
  redelivery of the sender's message makes the call again. A crash between
  the commit and the call is one of those redeliveries.
- **Handled once.** Every resend carries the same `callId`, `key#seq#index`.
  The receiver attaches a resend to the copy in flight, or answers it from its
  record, so it journals the call once. Each receiving activation sees it at
  most once, and it is handled once in total for as long as the receiver
  retains answers ([Durable calls](#durable-calls)).
- **The limit is a dead letter.** If the sender's message is dead-lettered
  after the write committed and before the call was answered, the call is
  never made. The dead letter keeps the message and its error, so `onPoison`
  is the place to resend or alert. Keep the code between the two steps small.

A cast has no id for the receiver to deduplicate by, so a replay delivers it
again. Give casts that follow a write an id the receiver checks, or use a
call.

`packages/durable/spec/durable_tx.qnt` checks all of this. The model shows the
plain-step double write, the duplicate from a cast, and that a send from
inside `fn` reaches the receiver before the commit. Against `d.local`
followed by a call, it checks "every write once, together with its record",
"notified after commit", "notified once", and every M1 invariant.
`test/model.test.ts` replays its traces through the real wrapper, and
`crash-points.test.ts` kills a host before and after every write of a
`local`-then-`call` scenario.

### The store is a port

Durable execution usually means adopting a database or running a workflow
server. Here the wrapper and the scheduler know nothing about storage beyond
eight methods, in [`store.ts`](../packages/durable/src/store.ts): `load`,
`append`, `pending`, `putStep`, `steps`, `commit`, `result`, `due`. A
`TransactionalStore` adds a ninth, `stepTx`, for `local`. An adapter is a
plain object, with no base class or registration step, so the storage you
already run can back it.

What an adapter must honour:

- **`commit` is one transaction.** The snapshot, version, cursor, answers,
  dead letter, and the new wake time (moved to the required `wakeAt` if
  messages remain past the cursor, cleared if none do) land together or not
  at all, and the log and step records up to the cursor go.
- **`append` sets a wake time only on a key that has none.**
- **Every write carries the epoch `load` handed out,** and is refused with
  `Fenced` when that epoch is stale, or when the key was never loaded.
- **`putStep` keeps the first record.** At an index already recorded, it
  keeps the first record (what a replay reads) and still applies its wake
  time.
- **`due` reads due keys and leases them in one operation,** and `load`
  leaves the wake time alone, so an activation that dies before committing is
  woken again.
- **Answers outlive the message that produced them.** This is the one
  retention rule, so a real adapter keeps answers for a window and then
  forgets them. `memoryStore().prune(before)` is that window by hand; a real
  adapter runs it as a TTL (`DELETE … WHERE committed_at < $1` on a schedule,
  or `EXPIRE`).

Values are stored as JSON would store them. A read returns a copy, equal to
`JSON.parse(JSON.stringify(value))` of what was written, so mutating a value
after writing it, or after reading it, changes nothing stored. A value JSON
can't hold, such as a BigInt, rejects the write.

The package ships only `memoryStore()`, which serves as the reference
implementation and the target of the crash-consistency tests. It copies on
write and on read, the way a serializing store does. An adapter for a real
store belongs in the repo that owns that driver: `commit` as one transaction,
`append` as one insert, `result` as a lookup in a keyed table with a TTL, and
`due` as an indexed select-and-update on the wake time.

An adapter proves itself against the contract the way a wire host certifies
against the protocol vectors. `@nonchalant/durable/conformance` exports the
contract as tests. It takes the test runner's functions as arguments, so it
imports no test framework:

<!-- ts-prelude
import type { MemoryStore } from '@nonchalant/durable'
declare function myStore(now: () => number): MemoryStore
-->
```ts
import { describe, it, expect } from 'vitest'
import { storeConformance } from '@nonchalant/durable/conformance'

storeConformance((now) => myStore(now), { describe, it, expect })
```

It covers every method: epochs and fencing (a stale write, or one to a key
never loaded, changes nothing), values stored as JSON copies, first-wins step
records, commit atomicity and trimming, answers, dead letters, versions,
`prune`, wake times and `due` (two callers overlapping at staggered points get
a due key once), and ordering.

The suite is itself tested. `memoryStore` runs it in
`packages/durable/test/conformance.test.ts`, which also runs it against
adapters broken on purpose (a `due` that reads, awaits, then leases; a `load`
that clears the wake time) and asserts each fails exactly the test aimed at
it. [`examples/durable-sqlite`](../examples/durable-sqlite) runs it against a
SQLite adapter built on Node's own `node:sqlite`, using the `BEGIN IMMEDIATE`
mapping above. The same example crashes a process partway through a message
on a file and resumes it from the reopened file.

A `TransactionalStore` also runs `transactionalConformance`, with a harness
that writes and reads one row through its database:

<!-- ts-prelude
import type { MemoryTx, MemoryTxStore } from '@nonchalant/durable'
declare function myTxStore(now: () => number): MemoryTxStore
-->
```ts
import { describe, it, expect } from 'vitest'
import { transactionalConformance } from '@nonchalant/durable/conformance'

transactionalConformance((now) => {
  const store = myTxStore(now)
  return {
    store,
    put: (tx: MemoryTx, id: string, value: number) => tx.set('rows', id, value),
    get: (id: string) => store.table('rows').get(id) as number | undefined,
  }
}, { describe, it, expect })
```

It has one test for each point a host can die at inside a local step: before
its transaction, inside `fn` when it throws, at commit (a result the store
can't record), and after commit before the result returns. Each checks that
`fn`'s rows and the step record land together or not at all. It also checks
that a stale epoch is refused before `fn` runs, and that two overlapping calls
for one step run `fn` once.

Three broken adapters each fail exactly the test aimed at them: one lands
rows before it knows the record can be written, one compares the epoch after
`fn`, and one reads the record outside its transaction. `memoryTxStore` and
the SQLite adapter pass. The SQLite example also runs several OS processes on
one file, SIGKILLs them at random, and rebuilds the history from the tables.
It checks that no message was committed twice, no local write happened twice,
and no answer changed (`multiprocess.test.ts`).

Crash consistency is a property test, not a claim.
`packages/durable/test/durable.test.ts` runs generated crash schedules against
generated workloads and asserts the workflow lands exactly where the
uninterrupted run landed. `packages/durable/test/calls.test.ts` does the same
for calls on a store slow enough that every write is overtaken, and asserts
that each call is answered one way and moves the state once.

`packages/durable/test/crash-points.test.ts` makes the kill-at-a-point tests
exhaustive. For each scenario (steps with a sleep, calls, a poison message,
the `examples/job` import) it kills the host before and after every write a
clean run makes, and checks the journal's invariants on every run. The journal
is also a formal model, [`packages/durable/spec/durable.qnt`](../packages/durable/spec),
whose simulator and Apalache runs check those invariants, and whose traces
`packages/durable/test/model.test.ts` replays through the real wrapper, step
by step.

## Agents

An agent is a loop: it receives a question, calls tools, reads their answers,
and reports progress along the way. That is a process, and everything a
process already has (a mailbox, cancellation, observable state, durability)
turns out to be what an agent needs. `examples/agent` has the loop, a stub
model, three tools, and a page bound to their state.

**Tools can be processes, reached with `call()`.** Their state can be
observed, and the registry makes them available by name. A tool can also hold
a request until a person responds:

<!-- ts-prelude
import type { Call, Cast, Proc } from '@nonchalant/core'
-->
```ts
type ApprovalMsg =
  | Call<{ type: 'request'; tool: string; args: string }, boolean>
  | Cast<{ type: 'decide'; ok: boolean }>
type Request = Extract<ApprovalMsg, { type: 'request' }>

// the approval tool holds the reply until somebody decides
const approvals: Proc<{ pending: number }, ApprovalMsg, void> = async function* (self) {
  let waiting: Request[] = []
  yield { pending: 0 }
  for await (const msg of self) {
    switch (msg.type) {
      case 'request':
        waiting = [...waiting, msg]   // the message carries its own reply
        break
      case 'decide': {
        const [head, ...rest] = waiting
        if (head === undefined) continue
        head.reply(msg.ok)
        waiting = rest
        break
      }
    }
    yield { pending: waiting.length }
  }
}
```

The agent waits for the decision with an ordinary `await`. The pending answer
is the pause, so there is no separate interrupt protocol to learn.

**Streaming is a yield per chunk.** Keep the growing text as a `string[]` and
append to it. One array append is one splice op, whereas re-sending a growing
string sends the whole string every time. That matters as soon as the run is
watched over a wire.

**Cancellation is disposal.** A run is a process with a lifetime. Disposing it
aborts `self.signal`, which aborts the request in flight. A durable agent's
unfinished message is then redelivered on its next activation.

**Runs are observable state.** A view can bind to the run locally, and
`connect()` sends remote changes as patches. It is the standard process API
throughout, with no separate streaming representation.

`examples/agent` includes two real model adapters on plain `fetch`:
`claude.ts` (the Messages API) and `openai.ts` (OpenAI-compatible chat
completions, which covers local model servers too). They use native tool
calling for `plan`, stream `say`, and cancel the stream when `self.signal`
aborts. `adapters.test.ts` tests them against fixtures, with no network.

The library stops short of some things. It provides no worker fleet, no
queue, no retry policies beyond `restart` and `maxAttempts`, and no execution
console, and its scheduler wakes journaled work and nothing else. Model SDK
objects must be mapped to plain data before they can be state. Long CPU work
belongs on another thread (`examples/worker`).

## Brokers and work queues

Backends often lean on pub/sub systems and work queues. Both can sit behind
ports, so a process depends on an interface rather than a particular broker.
`examples/messaging` defines these interfaces and provides in-memory
adapters:

<!-- ts-prelude
import type { Json } from '@nonchalant/core'
type Job = { id: string; body: Json }
-->
```ts
export interface Bus {
  publish(topic: string, event: Json): Promise<void>
  subscribe(topic: string, onEvent: (event: Json) => void): () => void
}

export interface Queue {
  push(body: Json): Promise<string>
  reserve(leaseMs: number): Promise<Job | undefined>   // hidden from others until the lease ends
  ack(id: string): Promise<void>
  release(id: string): Promise<void>
}
```

**A subscription can be a process.** Subscribe during setup, pass each event
to `self.cast`, and unsubscribe during disposal. The external stream becomes
state a view can bind to. Looking the process up by topic also lets the
registry share one subscription among every reader of that topic, and release
it when the last reader leaves.

**A worker is a process too.** Reserve, handle, acknowledge, and release on a
failure instead of losing the job. Poll with a timer rather than a bare
`self.cast`: a mailbox loop that casts to itself synchronously never lets the
event loop turn again.

**At-least-once lives in the queue, not in the worker.** A worker that dies
holding a lease acknowledges nothing, the lease expires, and someone else gets
the job with `attempts` one higher. That is the same guarantee `durable()`
gives inside a process, and the two combine well: a durable process consuming
a queue journals the job as a message, so a redelivered job that was already
handled is recognised rather than repeated.

## Multi-agent wiring

Most multi-agent orchestration patterns turn out to be ordinary process code.
`examples/multi-agent` implements the common ones and tests them without a
browser:

| the pattern | what it is here |
|---|---|
| single agent | one process (`examples/agent`) |
| agent delegation | the tool is another agent: `d.call('research', (callId) => researcher.call({ …, callId }))` |
| programmatic handoff | the supervisor passes one agent's output to the next as an argument, with no shared blackboard or history object |
| graph-based control flow | `stage` is a field in the state, the code between yields is the edge, and the graph can be rendered because it is data |
| usage limits | one budget process everybody asks, inside a `d.step` so a replay doesn't spend twice |
| shared dependencies | arguments, or a registry lookup for shared resources |
| message history | whatever the supervisor kept in its own state, which is already durable |

Because delegation uses durable calls, restarting the supervisor during a
pipeline doesn't repeat work other agents already completed.

Two limits apply. Fan-out uses `Promise.all` over several `d.call`s, and each
is keyed by the position it was started at, so the calls must start in the
same order on every replay (a `map` over state does that), and each should
have its own name so a drift is caught by name.

And a supervisor whose node stops mid-pipeline continues on its next
activation. With a [scheduler](#timers-and-the-scheduler) running on its
store, that activation comes on its own: the unfinished message comes due
`redeliverAfter` after it was journaled. Without one, it comes from the next
lookup.

## Hosting

[`@nonchalant/host`](../packages/host) serves a registry over WebSockets, one
session per connection. Before putting one on the internet, read
[Hosting safely](hosting.md): origin policy, authorization, per-connection
scoping, and the limits that are not on by default.
