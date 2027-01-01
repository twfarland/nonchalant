# Recipes

Most libraries grow a feature for each common pattern: a hook for forms, a
package for queries, another for routing, another for undo. This page takes
the opposite approach. Each recipe below is a pattern you would normally
install, written in a few lines from the primitives you already have.

That is deliberate. When a cache, a router, or a gesture is just a process,
it has the same lifetime rules, the same testing story, and the same way of
crossing a wire as everything else, and there is nothing new to learn. Most
recipes have a runnable version in `examples/`.

## Widget state with `cell`

Plenty of state is small and private: whether a menu is open, the text in a
field. It needs no message types of its own. The process for it is a loop
that yields whatever it is sent:

<!-- ts-prelude
import { spawn } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
-->
```ts
function cell<T>(initial: T): Process<T, T> {
  return spawn<T, T, void>(async function* (self) {
    for await (const next of self) yield next
  }, undefined, { initial })
}
```

`cell` is exactly that loop, exported for convenience. Because it is an
ordinary process, it follows the ordinary ownership rules: a cell created
inside a view belongs to that view and is disposed with it, so there is
nothing to clean up by hand. See `examples/counter`.

## A reducer instead of a loop

Many processes never await anything. They take a message, compute the next
state, and wait for the next message. For those, the loop is a little more
ceremony than the logic needs.

`reducer` from `@nonchalant/core` lets you write just the step function. It
applies when a process only folds messages into state, with no awaiting and
at most one new state per message. It is optional sugar and compiles to the
same `Proc` as the loop:

<!-- ts-prelude
import { reducer } from '@nonchalant/core'
import type { Call, Cast } from '@nonchalant/core'
type Item = { name: string; price: number }
type CartState = { items: Item[]; total: number }
type CartMsg =
  | Cast<{ type: 'add'; item: Item }>
  | Cast<{ type: 'remove'; name: string }>
  | Call<{ type: 'checkout' }, { ok: true; charged: number }>
declare const priced: (items: Item[]) => CartState
-->
```ts
export function cartStep(s: CartState, msg: CartMsg): CartState {
  switch (msg.type) {
    case 'add':
      return priced([...s.items, msg.item])
    case 'remove': {
      const items = s.items.filter((it) => it.name !== msg.name)
      return items.length === s.items.length ? s : priced(items)
    }
    case 'checkout':
      msg.reply({ ok: true, charged: s.total })
      return s.items.length === 0 ? s : priced([])  // the same state: no yield
  }
}

export const cart = reducer((_: { userId: string }) => priced([]), cartStep)
```

`cartStep` is tested as a plain function, and because the result is still a
`Proc`, `cart` works unchanged with `define`, `connect`, and `durable`. See `examples/shared-cart`, and
[Layers](concepts.md#layers-the-primitive-and-its-sugar) for what the sugar
covers and when to go back to a generator.

## Typeahead with the latest queued input

A search box fires a query on every keystroke, but only the newest one
matters. Usually this means debounce timers, request ids, and care to throw
away responses that arrive out of order.

A process already handles one message at a time, so most of that falls away.
`self.latest()` reads the mailbox in "skip to newest" mode. While a search is
in flight the loop isn't listening, and when it comes back it picks up the
most recent query and skips everything in between. `self.signal` cancels the
in-flight request if the process is disposed.

<!-- ts-prelude
import { spawn } from '@nonchalant/core'
import type { Self } from '@nonchalant/core'
type Result = { id: string; title: string }
declare const api: { search(q: string, opts: { signal: AbortSignal }): Promise<Result[]> }
-->
```ts
const typeahead = spawn(async function* (self: Self<{ q: string }>) {
  let results: Result[] = []
  for await (const { q } of self.latest()) {
    yield { q, results, pending: true }
    try {
      results = await api.search(q, { signal: self.signal })
      yield { q, results, pending: false }
    } catch { /* aborted or failed; keep going */ }
  }
}, undefined)
```

This prevents a backlog, but it does not cancel the request already in
flight. That request completes and publishes its yield before the newest
queued query begins, which is why each yield carries its own `q`.

If even a brief stale result matters, don't await in the loop. Stamp each
request with an epoch, run it in the background, `self.cast` the result back,
and ignore results whose epoch is old. `examples/typeahead`.

## Forms that wait for a result

A form usually submits, then watches a status field until it turns into
success or failure, and has to work out which submission that status belongs
to.

Make the submit a `Call` message instead. The form gets a typed promise for
its own result and simply awaits it. If the process crashes or is disposed
first, the promise rejects rather than hanging. `examples/form`.

## A small query cache

A query cache has to do three things: share one fetch among everyone asking
for the same data, keep the result while someone is looking at it, and let it
go some time after the last one leaves. Those are the registry's jobs already,
so a cache is a registry entry with an eviction delay:

<!-- ts-prelude
import { define, registry } from '@nonchalant/core'
type User = { id: number; name: string }
declare const fetchUser: (id: number) => Promise<User>
-->
```ts
const users = registry({
  user: define(async function* (self, { id }: { id: number }) {
    yield await fetchUser(id)
    for await (const _ of self) void _      // stay alive while anyone watches
  }, { evict: 30_000 }),
})
users.lookup('user', { id: 1 })   // deduped by key, shared, evicted when idle
```

Lookups with the same key share one fetch. The entry is removed 30 seconds
after its last watcher leaves, and the next lookup starts a new fetch
(`packages/core/test/registry.test.ts` verifies this lifecycle).

`examples/query` grows this into a fuller cache: loading and error states,
retries, stale-while-refetch, and mutations written as `call()` on the query.
It uses write-through updates instead of an invalidation graph. The schema is
tested headlessly in `examples/query/shop.test.ts`, and the demo page explains
the reasoning.

## Routing with a URL process

A router looks like its own subsystem, but the current route is state like
any other, and a page can be a view process.

The router iterates the route. On each change it disposes the outgoing page,
which tears down that page's whole scope, yields a loading state,
`await import()`s the next chunk, and yields the new page. Navigation, loading
states, code splitting, and teardown all come out of a small amount of
process code, and nothing from an old page outlives it.

The router in `examples/lib/router.ts` includes the route process,
`navigate`, and spreadable `link()` attributes that replace history by
default; `examples/router` uses it. It comes in two flavors: `hashRouter`, and
`historyRouter` for real paths through pushState and popstate (which needs
history-fallback hosting).

## Undo and redo by wrapping a process

Undo usually has to be designed into a store from the start. Here it can be
added from outside, because a process is a function and middleware is
function composition.

Wrap a proc, give the inner one a private `channel`, and keep the history in
the wrapper. The inner process never knows it is being recorded. The same
shape gives you logging, persistence, and replay. See `examples/undo-redo`; a
variant that groups a whole slider drag into one undo step is in
`examples/7guis/circle-drawer.ts`.

## A process for a drag gesture

A drag has a clear lifetime: it begins on pointerdown and ends on pointerup.
The usual difficulty is remembering to undo everything it set up along the
way.

Give the gesture its own process. Start it on pointerdown, yield offsets
while the pointer moves, and dispose it on pointerup. The gesture's state
exists only while the gesture does, and the one pointerup handler undoes
everything the gesture set up.

<!-- ts-prelude
import { effect, spawn } from '@nonchalant/core'
import type { Self } from '@nonchalant/core'
declare const el: HTMLElement
declare const applyOffset: (o: { dx: number; dy: number }) => void
-->
```ts
el.addEventListener('pointerdown', (down: PointerEvent) => {
  const gesture = spawn(async function* (self: Self<PointerEvent>) {
    for await (const move of self)
      yield { dx: move.clientX - down.clientX, dy: move.clientY - down.clientY }
  }, undefined)
  const stop = effect(() => { const o = gesture(); if (o) applyOffset(o) })
  const onMove = (e: PointerEvent): void => gesture.cast(e)
  const onUp = (): void => {
    removeEventListener('pointermove', onMove)
    removeEventListener('pointerup', onUp)
    stop()
    gesture[Symbol.dispose]()
  }
  addEventListener('pointermove', onMove)
  addEventListener('pointerup', onUp)
})
```

Runnable version, with a draggable box: `examples/drag`.

## Selecting one row of thousands

A binding wakes when a path it read changes. If every row compares itself
against one selected id, every row has read the same value, so changing the
selection wakes all of them.

The fix is in the shape of the state. Yield a set-shaped object and have each
row read only its own entry. Changing the selection then removes one key and
adds another, which wakes exactly two rows. This is what `createSelector`
does in signal libraries; here it needs no special API, only a process that
yields the right shape:

<!-- ts-prelude
import { spawn } from '@nonchalant/core'
import type { Cast, Proc } from '@nonchalant/core'
import { a, td, tr } from '@nonchalant/dom/tags'
declare const row: { id: number; label: string }
-->
```ts
type Selection = { readonly [id: number]: true }
type SelectMsg = Cast<{ type: 'select'; id: number }>

const selection: Proc<Selection, SelectMsg, void> = async function* (self) {
  let sel: Selection = {}
  yield sel
  for await (const msg of self) {
    switch (msg.type) {
      case 'select':
        sel = { [msg.id]: true }
        break
    }
    yield sel
  }
}

const selected = spawn(selection, undefined, { initial: {} })

tr({ key: row.id, class: () => (selected()[row.id] === true ? 'danger' : '') },
  td({}, a({ onclick: () => selected.cast({ type: 'select', id: row.id }) }, row.label)))
```

Multi-select uses the same shape, adding or removing one key per message.
`examples/js-framework-benchmark` holds it to budget: selecting a row among
1,000 runs two bindings and writes two attributes (`bench.test.ts`).
`examples/charts` stores a chart's series the same way, as ids plus a record of
values, so changing one value writes one SVG attribute (`charts.test.ts`).

## A spreadsheet built from derives

A spreadsheet is a dependency graph that the user draws at runtime, which
makes it a good test of any reactive system. Here it needs no graph code of
its own.

Give every cell a derive that parses its formula and reads the cells it
references. The dependency tracking comes for free. Edit A1, and only the
formulas that mention A1, directly or indirectly, recompute. A formula whose
result didn't change wakes nothing downstream. A reference cycle comes back
as `#CYCLE` instead of a hang. `examples/7guis/cells.ts` has the test that
proves each of those claims.

## Using the wire between tabs

Keeping several tabs in agreement usually means a storage event protocol of
your own. The wire already solves this, because it needs a transport, not a
server.

One tab wins a Web Lock and hosts over a `BroadcastChannel` transport, and
every tab connects to it as a client. When the hosting tab closes, another
tab acquires the lock and takes over. The processes and views are the same
ones you would write for a single tab. `examples/multi-tab`.

## Using the wire with a Web Worker

Moving heavy work off the main thread normally means designing a message
format and keeping two copies of the state in step. With the wire, the worker
is just another place a registry can live.

A transport carries ordered, reliable strings, and the port to a worker is
one. The worker calls `expose(registry({...}), portTransport(workerEndpoint()))`, the tab
calls `connect(portTransport(new Worker(...)))`, and a heavy process runs off
the thread that draws while its state arrives as data patches. `portTransport`
takes a port rather than making one, so a `MessagePort` or worker_threads'
`parentPort` works the same way, and it needs no reconnect story: a port does
not drop.

Two things to keep in mind when a process works through a long task on its
own:

- Chunk the work and drive the next chunk with a **timer**, not a bare
  `self.cast`. A mailbox loop that casts to itself synchronously resolves in
  microtasks, and the event loop never turns again, so nothing else is heard.
- Yield the small thing. Keep the working set in the process (a plain local
  array) and let `call()` fetch it when someone actually wants it; every yield
  is a diff that has to cross.

`examples/worker`.

## Brokers behind a port

A message bus or a work queue is infrastructure your code should not be
welded to. Define each as a small interface, a port, with an adapter behind
it, and the processes that use them stay the same whichever broker you run.

A subscription process subscribes during setup and unsubscribes on disposal,
so its lifetime is the subscription's lifetime. Looking it up by topic lets
the registry keep one subscription per topic, shared by everyone who asks. A
queue worker reserves a job under a lease, handles it, and acknowledges it;
if the worker dies, the lease expires and another worker can receive the job.
See `examples/messaging` and [Processes on the server](server.md).

## Delegation as a call tree

An agent that hands work to sub-agents produces a tree of activity, and
showing it live usually means a separate tracing system. Processes make the
tree a plain value instead.

Make every tool run a process that yields its own trace node, and make an
agent a tool whose run spawns one run per tool call. The agent merges its
children's streams and folds each snapshot into its node's `children`. The
root's state is then the whole live call tree: one plain value that a view
draws recursively and a test iterates.

```ts nocheck
n = { ...n, status: 'calling', children: [...n.children, ...queued] }
yield n
const runs = calls.map((c) => self.spawn(c.use.run, c.run, { initial: c.node }))
for await (const [i, child] of merge(runs, self.signal)) {
  n = { ...n, children: n.children.with(at + i, child) }
  yield n
}
```

Two details carry the lifecycle. The runs are spawned with `self.spawn`, so
they are owned and die with the agent, even though the loop has already
awaited the model by then. And `merge` takes `self.signal`. A disposed process
unwinds only once its pending await settles, and its children are disposed
after that, so a merge still waiting on them must give up on abort. `examples/delegation`
(`delegation.test.ts`, "aborts every run in the tree when the root is disposed").

## Where are the operators?

If you come from RxJS or another stream library, you might look for a long
list of operators. There isn't one, because most operators exist to express
state and control flow that a process loop expresses directly. Common ones
map onto what is already here:

| operator | here |
|---|---|
| `map` / `filter` / `scan` over values | `derive(() => f(p()))` or code in the process loop |
| `combineLatest` | one derive reading several processes |
| `fold` / reducers | the `for await` loop *is* the fold; `reducer` writes it as a function |
| queued-input conflation | `self.latest()` |
| `startWith` | `initial` |
| retry / error channels | `restart` policies, `stale`, `error` |

Most of these are short enough to write next to the code that uses them.
Two carry a little more lifecycle logic, so they are shown here:

<!-- ts-prelude
import { channel, spawn } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
-->
```ts
// merge: pump several processes into one mailbox
function merge<T>(...sources: Process<T>[]): Process<T | undefined, T> {
  return spawn<T, T, void>(async function* (self) {
    for (const s of sources)
      void (async () => {
        for await (const v of s) {
          if (self.signal.aborted) break
          self.cast(v)
        }
      })()
    for await (const v of self) yield v
  }, undefined)
}

// debounce: yield ms after the source goes quiet
function debounced<T>(source: Process<T>, ms: number): Process<T | undefined> {
  return spawn<T, never, void>(async function* (self) {
    const settled = channel<T>(self.signal)
    let timer: ReturnType<typeof setTimeout> | undefined
    void (async () => {
      for await (const v of source) {
        if (self.signal.aborted) break
        clearTimeout(timer)
        timer = setTimeout(() => settled.cast(v), ms)
      }
    })()
    for await (const v of settled) yield v
  }, undefined)
}
```

A pump loop notices disposal when the source next produces a value. That is
usually enough for UI streams. If a source may stay silent indefinitely, call
`it.return()` from an abort listener.

## A chat room over the wire

A chat room is a good example of state that has to live somewhere shared.
Here it is a process that reduces posts into a capped history, exactly as it
would be if it ran in the page.

Host it with `serve`, look it up by name from every tab, and the whole
client-server chat uses the same process code as local state. Posts are
casts, the history arrives as patches, and a dead server shows as
`stale: true` until the reconnecting transport finds it again.
`examples/chat`.

## Switching a registry to a remote host

Because callers reach shared state through a registry by name, where that
state lives is a single decision. When they depend only on the registry
interface, a local registry can be replaced with
`connect(webSocketTransport(url))`, and the process and view stay the same.

The code change is small, but the deployment is not: it adds JSON
boundaries, latency, disconnection, authentication, and authorization. `examples/shared-cart` shows the code
change; [Hosting safely](hosting.md) covers the operational boundary.

## Durable processes with loading, checkpoints, and eviction

Some state has to outlive the process that holds it: an account balance,
an order. Process state lives in generator locals, so the simplest form of
durability is a contract you write yourself. Load before the first yield,
checkpoint at transition boundaries, and let eviction deactivate the process
when it goes idle.

<!-- ts-prelude
import { define, registry } from '@nonchalant/core'
import type { Cast, Self } from '@nonchalant/core'
type Account = { balance: number }
type AccountMsg = Cast<{ type: 'deposit'; amount: number }>
declare const initialAccount: Account
declare const step: (s: Account, msg: AccountMsg) => Account
declare const store: {
  load(id: string): Promise<Account | undefined>
  save(id: string, s: Account): Promise<void>
}
-->
```ts
const accounts = registry({
  account: define(async function* (self: Self<AccountMsg>, { id }: { id: string }) {
    let s = (await store.load(id)) ?? initialAccount   // hydrate on activation
    yield s
    for await (const msg of self) {
      s = step(s, msg)                                 // pure reducer
      yield s
      await store.save(id, s)                          // checkpoint at the boundary
    }
  }, { evict: 60_000 }),                               // deactivate when idle
})
```

That is a virtual-actor lifecycle, written in application code.
`lookup('account', { id })` activates the process, loading hydrates it, and
`evict` deactivates it. The next lookup starts and hydrates it again.

Because the mailbox is the single writer, checkpoints are ordered with no
application-level locking. The same shape gives event sourcing: append the
message instead of saving the snapshot, and replay to hydrate. To keep
persistence out of the domain code, wrap the proc, the same way as
[undo and redo](#undo-and-redo-by-wrapping-a-process).

When you need more than this, `@nonchalant/durable` adds message and effect
journals and commits state together with its cursor; see
[Processes on the server](server.md).

One caution. The mailbox has a single writer only while one node owns its
name. If several hosts can activate the same ID, the store needs leases or
fencing, and this recipe does not provide that coordination.
[Hosting safely](hosting.md) covers the boundary.

## Long batch jobs, one message per item

`@nonchalant/durable` commits once per message: the state, the cursor past
the message, and any call answers are written together when the process asks
for its next message ([the transaction boundary](server.md#the-transaction-boundary-is-one-message)).

That makes the obvious way to write a batch job the wrong one. A job that
loops over N items inside one message commits nothing until the end. A crash
at item N − 1 redelivers the whole message: its completed steps come back from
the journal, but the restored state is from before item 0, and that one
message's step journal holds N records. The loop also never reads its
mailbox, so a cancel or an approval waits until the last item.

The process-shaped answer is to handle one item per message. The job casts
itself a `next` tagged with its run and position, and each item commits on
its own. Progress, cancellation, and approval then all fall out of the
ordinary mailbox:

<!-- ts-prelude
import type { Call, Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'
-->
```ts
type Item = { id: string; risky: boolean }

interface Source {
  /** The item at a position. Items stay in their source; the snapshot holds a position. */
  item(at: number): Promise<Item>
  /** Write one item, refusing a key it has already applied. */
  write(id: string, key: string, signal: AbortSignal): Promise<string>
}

type Batch = {
  status: 'idle' | 'running' | 'waiting' | 'cancelled' | 'done'
  run: number                  // each start is a new run
  at: number                   // the next item to handle
  total: number
  written: number
  skipped: number
  approved: boolean | null     // the decision on the risky item at `at`
}

type BatchMsg =
  | Cast<{ type: 'start'; total: number }>
  | Cast<{ type: 'next'; run: number; at: number }>
  | Cast<{ type: 'cancel' }>
  | Call<{ type: 'decide'; ok: boolean; callId: string }, boolean>

const idle: Batch = { status: 'idle', run: 0, at: 0, total: 0, written: 0, skipped: 0, approved: null }

const batch: DurableProc<Batch, BatchMsg, { id: string; source: Source }> = async function* (self, { source }, d) {
  let s = d.seed                                // durable(batch, { …, seed: idle })
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'start':
        if (s.status === 'running' || s.status === 'waiting') continue
        s = { ...idle, status: 'running', run: s.run + 1, total: msg.total }
        self.cast({ type: 'next', run: s.run, at: 0 })
        break
      case 'cancel':
        if (s.status !== 'running' && s.status !== 'waiting') continue
        s = { ...s, status: 'cancelled' }
        break
      case 'decide':
        if (s.status !== 'waiting') {
          msg.reply(false)
          continue
        }
        s = { ...s, status: 'running', approved: msg.ok }
        msg.reply(true)
        self.cast({ type: 'next', run: s.run, at: s.at })
        break
      case 'next': {
        if (s.status !== 'running' || msg.run !== s.run || msg.at !== s.at) continue   // a replayed or stale token
        const item = await d.step(`read ${s.at}`, () => source.item(s.at))
        if (item.risky && s.approved === null) {
          s = { ...s, status: 'waiting' }            // nothing is cast: the decision resumes the job
          break
        }
        if (item.risky && !s.approved) s = { ...s, skipped: s.skipped + 1 }
        else {
          await d.step(`write ${item.id}`, (key) => source.write(item.id, key, self.signal))
          s = { ...s, written: s.written + 1 }
        }
        const at = s.at + 1
        s = { ...s, at, approved: null, status: at < s.total ? 'running' : 'done' }
        if (s.status === 'running') self.cast({ type: 'next', run: s.run, at })
        break
      }
    }
    yield s
  }
}
```

The parts that matter:

- **The token ignores a duplicate.** A replayed message runs its `self.cast`
  again, so after a crash there can be two `next` messages for one position.
  The first one handles the item and moves `at`. The second no longer matches
  `s.at` and is dropped with `continue`, which means no state change and no
  yield. The run number does the same for a token left over from a
  cancelled or finished run.
- **Progress is the state.** `at`, `written`, and `skipped` are what a progress
  bar binds to, locally or over the wire, and a restart resumes from the last
  committed position.
- **Cancel and the gate are messages.** They queue behind the item in flight,
  so they act between items and never in the middle of one. At the gate the
  job yields `waiting` and casts nothing, so the waiting is committed and
  survives a restart. The decision is a `call` whose `callId` names the
  decision (`gate-${run}-${at}`), so a retried click gets the recorded answer.
- **The write is a step,** and its idempotency key goes to the destination.
  The item is read in a step as well, so a replay sees the same item even if
  the source has changed since.

Keep per-run lists out of the snapshot, or keep them small. Every commit
writes the whole snapshot, so a state that lists every item, with a status for
each, makes each item's commit cost grow with the length of the run. Hold a
position and counters, read the items from their source by position, and cap
anything you do keep, such as the ids of the last few failures.
`examples/job` keeps its twelve records in state because twelve is small.

Each `next` here awaits real I/O, so the event loop turns between items. A
batch of purely local work should wait on a timer between items instead, as
[the Web Worker recipe](#using-the-wire-with-a-web-worker) explains.

`examples/job` is this shape, with a destination that counts its own writes.
`job.test.ts` kills it mid-item, after a write landed but before its answer
was journaled, and at the gate, and asserts with exact counts that each record
is written once and that cancel stops after the item in flight.

## Replay-safe local writes

A `step` executes at least once and is recorded exactly once
([what it guarantees](server.md#what-it-guarantees-and-what-it-does-not)).
If the process dies after `fn` has written but before the step's result is
recorded, the replay runs `fn` again under the same idempotency key,
`key#seq#index`. A remote service takes that key and refuses a repeat.

A write to your own table needs the same protection when the store can't
commit the write and the step's record in one transaction. When it can (a
`TransactionalStore`, such as the SQLite example), use
[`d.local`](server.md#writes-to-the-stores-own-database-local) instead; it
writes once and needs none of what follows.

A versioned write, compare-and-set on a `version` column, is where the
problem shows. The first attempt moved the row from version 7 to 8. The replay
expects 7, finds 8, and reports a conflict. The message throws on every
attempt. With `maxAttempts` it ends up dead-lettered
([poison messages](server.md#poison-messages)). The row was changed, but the
process state never recorded that change. Without `maxAttempts` the message
is retried on every activation, and the key never gets past it.

The fix is small: store, on each row, the idempotency key of the step that
last changed it. A write that finds its own key there is a replay of a write
that already landed, and it counts as success:

<!-- ts-prelude
import type { Cast } from '@nonchalant/core'
import type { DurableProc } from '@nonchalant/durable'
-->
```ts
type Row = { id: string; balance: number; version: number; lastKey: string | null }

interface Table {
  get(id: string): Row | undefined
  /** Store `next` only if the row is still at version `expected`. */
  replace(next: Row, expected: number): boolean
}

declare const accounts: Table

/** Move a balance by `delta`, once per idempotency key. */
function adjust(table: Table, id: string, delta: number, key: string): number {
  const row = table.get(id)
  if (row === undefined) throw new Error(`no account ${id}`)
  if (row.lastKey === key) return row.balance        // this step already landed: success
  const next = { ...row, balance: row.balance + delta, version: row.version + 1, lastKey: key }
  if (!table.replace(next, row.version)) throw new Error(`account ${id} changed underneath`)
  return next.balance
}

type Wallet = { balance: number | null }
type WalletMsg = Cast<{ type: 'debit'; amount: number }>

const wallet: DurableProc<Wallet, WalletMsg, { id: string }> = async function* (self, { id }, d) {
  let s = d.seed                                // durable(wallet, { …, seed: { balance: null } })
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'debit': {
        const balance = await d.step('debit', (key) => adjust(accounts, id, -msg.amount, key))
        s = { ...s, balance }
        break
      }
    }
    yield s
  }
}
```

Without the `lastKey` check, the replay after a crash between `replace` and
the step's record is the conflict described above. With it, the replay
returns the balance the first attempt wrote, the step is recorded, and the
message commits.

The `lastKey` column remembers only the last write. That is enough when one
process owns the row, because the replay of a message is that process's next
write: nothing else can change the row between the crash and the replay. If
several writers share a row, another write can replace `lastKey` before the
replay arrives, and the replay would apply twice. For shared rows, record the
applied keys in their own table, written in the same local transaction as the
row, the way the destination in `examples/job` keeps `applied`.

## A deadline on `call`

A pending call already rejects when the process crashes, finishes, or is
disposed, and a remote call also rejects on disconnect. What none of those
cover is a handler that simply never replies, or a caller that stops caring
before the answer comes.

`call` takes a `signal` for this, so a deadline is an ordinary abort signal
rather than a feature of its own:

<!-- ts-prelude
import type { Call, Process } from '@nonchalant/core'
type Receipt = { ok: true; charged: number }
declare const cart: Process<unknown, Call<{ type: 'checkout' }, Receipt>>
-->
```ts
const receipt = await cart.call({ type: 'checkout' }, { signal: AbortSignal.timeout(5_000) })
```

When the signal aborts, the call rejects with the signal's reason and stops
holding the process busy, so an idle registry entry can still be evicted. The
work is not withdrawn: the message is still handled, and its reply goes
nowhere. The same signal can come from a route change or a cancel button,
and remote handles take the same option
(`packages/core/test/process.tracking.test.ts`, "a call abandoned through its
signal").

A host can set a deadline on its side too: `serve` ends a call left
unanswered past `callTimeoutMs` (60 seconds by default), as
[Hosting safely](hosting.md) describes.

## Reading connection status

A connection indicator usually needs its own event stream. Here it needs
nothing new, because connection state is reported through the status reads
every process already has.

When the transport drops, each remote handle keeps its last value, sets
`stale`, and records the error. A successful re-lookup clears both. Because
`stale` and `error` are reactive, the indicator is one derive:

<!-- ts-prelude
import { derive } from '@nonchalant/core'
import type { Process } from '@nonchalant/core'
declare const cart: Process<unknown>
-->
```ts
const status = derive(() => (cart.stale ? 'reconnecting…' : 'live'))
```

Reconnecting is quiet, too. Readers of unchanged paths are not notified,
because the full snapshot is compared with the value the client kept (`packages/wire/test/wire.test.ts`,
"reconnect is a re-lookup").
