# Concepts

This is the reference for how each part of Nonchalant behaves, exactly. Where
the [tutorial](tutorial.md) tells the story, this page pins down the rules, and
each section ends with the tests that hold those rules in place. If a sentence
here and the code ever disagree, the test named beside it is the one to trust.

## Process (from the outside)

Everything starts with a process: an async generator, run by `spawn`. What you
get back is a `Process<T, In>`, a handle to one running instance. The instance
owns its mailbox, its published snapshots, and its lifecycle; the handle is how
the rest of the program talks to it, whether it came from `spawn` or from a
registry `lookup`.

The handle is small on purpose. Reading, messaging, status, streaming, and
teardown are all there is:

| member | what it does |
|---|---|
| `p()` | Read the latest value synchronously. Inside a tracked context (a view binding, or `derive` and `effect`, both below), this also subscribes by path. |
| `p.cast(msg)` | Fire-and-forget message. Only exists if `In` has `Cast` messages. |
| `p.call(msg)` | Request/response, typed. Only exists if `In` has `Call` messages. Rejects if the process crashes, finishes, or is disposed. |
| `p.pending` | True while the process is working toward its next yield. |
| `p.stale` | True when the value survived a crash or a lost connection; clears on the next good yield. |
| `p.error` | The last failure, if any. |
| `for await (v of p)` | A live stream of values. Lossy on purpose: you always get the latest, never a backlog. |
| `p[Symbol.dispose]()` | Starts teardown immediately: closes the mailbox, aborts the signal, and requests generator return. Owned children are disposed after the generator settles. It does not wait for asynchronous `finally` work. |
| `await p[Symbol.asyncDispose]()` | Starts teardown and waits until this process and its owned-child finalizers have settled. |

`In` is a discriminated union. Each member is spelled `Cast<Msg>` for a one-way
message or `Call<Req, Res>` for one that expects an answer:

<!-- ts-prelude
import type { Call, Cast } from '@nonchalant/core'
type Item = { name: string; price: number }
-->
```ts
type CartMsg =
  | Cast<{ type: 'add'; item: Item }>
  | Call<{ type: 'checkout' }, { ok: boolean; charged: number }>
```

The two wrappers are what let the compiler route messages for you. `Call` adds
the `reply` function the generator answers through, and `Cast` marks its
absence (`reply?: never`). From that one difference, TypeScript sends each
member to `cast` or to `call` and rejects it at the other.

Enforced by `packages/core/test/process.test.ts`. The type rules live in
`types.check.ts`, whose `@ts-expect-error` assertions fail the build if an
invalid operation ever starts compiling.

## Self (from the inside)

Inside the generator, the process sees itself as `Self`. It is the mailbox and
a handful of tools for working with it:

- `for await (msg of self)` reads queued messages in order.
- `self.latest()` drops older queued messages and returns the newest, which is
  what typeahead input usually wants.
- `self.signal` is an AbortSignal that fires on disposal or a crash. Threading
  it into every fetch means abandoned work cancels itself.
- `self.cast` posts to the process's own mailbox.
- `self.spawn` starts a child the process owns (see [spawn](#spawn)).
- `self.busy()` returns a hold that keeps a registry from evicting the process
  until the hold is disposed. Wrap work that must not be cut off in
  `using _ = self.busy()`.

For middleware and tests, `channel(signal?)` gives you a disposable standalone
mailbox with the same shape.

## spawn

`spawn(proc, args, opts?)` starts a process. The options are few:

- `initial`: the first readable value. With it, `p()` is `T`; without it,
  `T | undefined` until the first yield.
- `restart: 'on-crash'`: rerun the generator from `args` after a throw, up to
  `maxRestarts` times. Queued casts replay. Pending and queued calls reject,
  and a rejected call never runs in the restarted instance.
- `mailbox: n`: cap the queue. On overflow the oldest message is dropped and a
  warning is logged.

[Error handling](errors.md) shows what a crash, a restart, and each kind of
call rejection look like from the outside.

### Ownership

Processes form a tree, and cleanup follows it. Inside a process body, start
children with `self.spawn(proc, args, opts?)`. It takes the same arguments as
`spawn` and returns the same handle, and the child belongs to this process
wherever the call happens, before or after an `await`.

An owned child ends with its parent: when the parent is disposed, returns, or
crashes. A restarted instance starts with no children. A child spawned by an
instance that has already ended (from a stray callback, say) is disposed at
once. A `finally` that disposal runs can still use `self.spawn` for cleanup
work, such as a flush or a goodbye message, and async disposal waits for it.

A bare `spawn` inside a body also attaches to the process, but only during the
synchronous part of a step. After an `await` it runs unowned, so moving it
below an `await` quietly changes its lifetime. Use `self.spawn` unless you mean
the child to outlive the process.

Registry processes are deliberately unowned. Shared state should not end just
because the caller that happened to start it went away.

### Disposal

Disposal is cooperative. The synchronous symbol marks the point of teardown,
but it cannot make an awaited promise settle. Use the async symbol when a test,
a shutdown path, or a resource handoff needs to know that finalizers have
finished. Either way, pass `self.signal` to long-running operations: if one
ignores abort and never settles, async disposal has to wait for it.

A process that returns has finished, and its children are disposed with it.
So a view process that spawns page-local state must stay alive after its
yield. It can wait on the mailbox (`for await (const _ of self) void _`) and
let whoever disposes it end the wait. `examples/router/about.ts` shows the
pattern.

## derive

`derive(fn)` is a memoized computation with the full Process interface: it can
be read, iterated, and disposed, and it carries `error`. It recomputes when
something it read changes, and it notifies its own readers only when its
*result* changes.

That last rule is what keeps chains of derivations cheap. A recomputation that
lands on the same answer stops there, and nothing downstream wakes.

## effect and untracked

`effect(fn)` runs `fn` now, and again whenever something it read changes. It
returns a function that stops it. `fn` may return a cleanup, which runs before
each re-run and when the effect stops.

Effects are the bridge to things that aren't processes: the document title, a
scroll position, a log. For the rare read inside a tracked context that should
not subscribe, `untracked(fn)` runs `fn` without recording its reads.

## The graph (why updates are exact)

Every yield takes the same short path. The new value is diffed against the old
(`reconcile`), the new snapshot is kept, and only the readers whose recorded
paths the diff touched are woken. A process nobody reads skips the diff
entirely, since there is no one to wake.

```mermaid
flowchart LR
    Y["yield next"] --> R["reconcile(prev, next)<br/>= a patch of changed paths"]
    R --> G{"did this reader's<br/>recorded paths change?"}
    G -->|yes| W["recompute it"] --> E{"did its result<br/>change?"}
    G -->|no| S["it sleeps"]
    E -->|yes| D["its own readers wake"]
    E -->|no| S2["its readers sleep<br/>(the equality cut)"]
```

Two well-understood pieces make this work. Propagation is a faithful port of
alien-signals (`core/src/system.ts`). Path tracking sits on top of it: a read
inside a tracked context goes through a short-lived, read-only proxy that
records which paths were used, and each diff is matched against that record.

State should be JSON-shaped: objects, arrays, and primitives. Other values,
such as a `Date`, a `Map`, or a class instance, are treated as an *atomic
leaf*. Reads return them untouched and changes compare by identity, so they
work locally. There is no path tracking inside them, though, and only JSON
crosses a transport, so they don't survive a remote `lookup`.

Effects run in a batch once per microtask, and `flush()` runs them
immediately. Derives need neither: reading one always gives a consistent
answer, and no half-updated value is ever visible.

Enforced by `graph.test.ts` (exact wake counts, and the diamond test for glitch
freedom), `reconcile.test.ts` (property-based round-trips, minimal splices),
`reconcile.perf.test.ts` (1 change in 10k items diffs in ≤ 100 µs, in CI), and
`process.test.ts` ("non-plain immutable values are tracked as atomic leaves").

## Views and sinks

A view is a function call that produces plain data, a `VNode`. A sink turns
that data into something real. Keeping the two apart is what lets the view run
once: the DOM sink renders the static structure a single time, and each thunk
or process in the tree becomes a small live region with its own effect.

### Changing structure

Since the view function never runs again, structure changes in two places.

A binding that returns a subtree (a thunk returning a `VNode`, or a view
process yielding one) is a **replaceable region**. When it produces a
different tree, the sink patches the region in place where tags match and
replaces it where they don't. Nothing outside the region is touched.

Lists reconcile by key, within the list. Matching keys patch existing nodes,
`key: 0` is a valid key, and identical vnodes are skipped entirely. Removals
can wait for an `exit` transition; an exiting element is marked `inert`, so it
leaves the focus order and the accessibility tree while it animates.

Moves are minimal. Surviving nodes that are already in relative order stay
put, and only the rest move: n − LIS moves for n survivors whose longest
increasing subsequence of old positions has length LIS. Where the browser has
`moveBefore`, the sink uses it, so focus and running animations survive the
move.

A write the DOM already holds is skipped. A binding that re-runs, or a row
re-rendered with fresh closures, costs only a read.

### Async and failure

A promise in a slot occupies only its own slot while it is pending. A binding
that throws keeps its previous content and reports the failure;
`onRenderError(handler)` sends those reports to your error reporting instead of
the console.

### Attributes

Attribute values follow the platform: `false` and `null` remove an attribute,
`true` sets it to the empty string, and anything else is stringified. The
exception is `aria-*`, which takes enumerated strings rather than presence, so
a boolean there renders as `"true"` or `"false"`. An absent `aria-pressed`
means "not a toggle", which is not what `false` is claiming.

Attributes are typed per tag. `input({ value })` checks `value`, a misspelled
or camelCase listener (`onClick`) is a type error, and a listener's
`currentTarget` has the element's type. SVG listeners are typed but SVG
attributes are not, because the DOM lib doesn't describe them. For a tag or
attribute the DOM lib doesn't know, `h(tag as string, attrs)` takes untyped
attributes.

### Markup safety

Strings are never parsed as markup. Text becomes text nodes and attribute
values go through `setAttribute`, so HTML in application data stays inert
text.

The attribute-level routes are closed too, whatever the name's case:

- a `javascript:` URL in `href`, `src`, `action`, `formaction`, or
  `xlink:href` (or in an SVG animation's values) is removed, checked after
  stripping the control and space characters browsers ignore;
- `srcdoc` is refused;
- an `on*` attribute accepts only a function, never a string of script.

Other URLs pass through as given, so treat user-supplied URLs as untrusted.
The sink's full attribute policy is listed under `@nonchalant/dom` in the
[API reference](api.md#nonchalantdom).

### What the sink doesn't do

There is no server-side rendering or hydration yet. The DOM sink builds every
node on the client; a server holds processes and sends state over the wire,
never HTML.

Enforced by `packages/dom/test/dom.test.ts` (tables, SVG, the common
string-renderer failure modes, and one text write for one changed label in a
50-row list), `keyed.property.test.ts` (minimal moves),
`examples/mario/mario.golden.test.ts` (one view yield and at most 2 DOM writes
per frame), and `examples/js-framework-benchmark/bench.test.ts` (exact insert,
move, write, and listener counts for each operation on 1,000 rows; swapping two
rows is two moves).

## Registry

A registry gives processes names. You declare a schema with
`registry(defs)` and `define(proc, opts)`, and ask for an instance with
`lookup(name, args)`, which returns the running process or starts one.

That single mechanism covers three jobs that usually need separate tools:
dependency injection, query caching, and remote addressing over a transport.

The rules:

- The key is the name plus the arguments. Argument order is ignored, so
  `{a, b}` and `{b, a}` are the same key.
- A read returns `T | undefined` until the first yield, unless the definition
  has `initial`.
- Subscribers to values or lifecycle metadata count as watchers: an effect, or
  a derive or iterator that an effect reads through. Plain reads don't count,
  and neither does a derive that is only ever read as a snapshot.
- The idle timer starts at lookup and restarts when the last watcher leaves.
  After eviction, the next lookup starts fresh.
- `registry(defs, { maxEntries })` caps the cache. Past the cap, the least
  recently looked-up unwatched entries are disposed, so distinct arguments
  cannot grow memory without bound.

Enforced by `registry.test.ts`.

## Wire

The wire protocol is eight JSON ops: `lookup`, `cast`, `call`, and `exit` from
the client, and `yield`, `reply`, `done`, and `raise` from the host. It carries
state patches, never markup or code.

```mermaid
flowchart LR
    subgraph client
        B["bindings and derives"] --> F["Process handle<br/>(a local patch-applying process)"]
        F -->|"cast / call"| T["transport"]
        T -->|"yield: patch"| F
    end
    subgraph host
        T2["transport"] --> X["expose()"]
        X -->|"lookup = get-or-spawn"| REG["registry schema<br/>(the whitelist)"]
        REG --> P[["the process"]]
        P -->|"yields → reconcile → patches"| X
    end
    T <--> T2
```

### The two ends

On the host, `expose(reg, transport, opts?)` serves a registry, or any object
with a `lookup` method. That looser shape is the seam for per-connection
scoping. The same gateway can `admit` each client message (pass it through,
replace it, or refuse it) and carry a `principal` that namespaces the
session's call ids. `opts` carries `maxWatches`, which caps how many refs one
session may hold open, and `lookupRate`, which limits how fast it may look
them up. The full list is in the [API reference](api.md#nonchalantwire).

On the client, `connect(transport)` returns the same lookup interface, backed
by the other side. Each remote process is, underneath, a local process that
applies incoming patches. That is why remote reads keep the same path-level
precision as local ones: the same graph serves both.

### Failure and reconnection

A host crash shows up as `stale: true`. Reconnecting repeats the lookup,
receives the full state, and compares it with the retained value, so only
bindings whose data actually changed are woken.

The WebSocket transport redials on its own, with exponential backoff jittered
to 50–100% of each step so a fleet of clients doesn't stampede a restarting
host. `retryDelay` tunes the base.

### Transports

A transport is only `send` plus `subscribe`, which makes new ones easy to
write. A Web Worker port is one: `portTransport(new Worker(...))` on this side,
`portTransport(workerEndpoint())` on the other, and a heavy process moves to
another thread with the calling code unchanged (`examples/worker`).
`@nonchalant/host` puts the protocol on real WebSockets; each connection is its
own session and cleans up after itself.

### What stays true across the wire

A matching interface does not erase the network. Wire values are JSON,
requests can fail, and access must be authorized at the host and inside
application processes. [Hosting safely](hosting.md) covers each of those.

The format is documented for other languages in `packages/wire/spec/`. Its JSON
vectors are the contract, and they also run in this repository's CI.

## Layers: the primitive and its sugar

Everything above rests on one primitive: an async generator run by `spawn`. A
few exports are shorter ways to write a common case of it. Each one compiles to
the primitive, so the runtime, the registry, the wire, and the inspector all
see an ordinary process.

That gives the sugar a useful property: anything written with it can be
rewritten by hand without its callers noticing. All of it is optional.

| sugar | what it stands for | import |
|---|---|---|
| `cell(initial)` | `spawn` of a loop that yields each message it receives, with `initial` | `@nonchalant/core` |
| `reducer(init, reduce)` | the loop-switch-yield process: yield `init(args)`, then yield `reduce(state, msg)` whenever it returns a new state | `@nonchalant/core` |
| `div(attrs, …children)` and the other tags | `h('div', attrs, …children)`; `tagFn(name)` makes one for any tag | `@nonchalant/dom/tags` |

Beside the sugar sits a second layer, *wrappers*: functions that take a `Proc`
and return a `Proc`, adding behavior rather than shortening syntax.
`durable(proc)` from `@nonchalant/durable` ([Processes on the
server](server.md)) is one, and so is the undo/redo middleware in
`examples/undo-redo`. Because sugar produces a `Proc` and wrappers accept one,
they compose: `durable(reducer(init, reduce), opts)` is a durable process whose
snapshot is its reducer state.

### reducer

Most processes in the examples share one shape: a loop, a `switch` over the
message, and one `yield` after it. `reducer` writes that shape as a plain
function of the state and the message. Here is the same process both ways:

<!-- ts-prelude
import { reducer } from '@nonchalant/core'
import type { Cast, Call, Proc } from '@nonchalant/core'
-->
```ts
type Msg =
  | Cast<{ type: 'add'; by: number }>
  | Call<{ type: 'get' }, number>

// the primitive
const counter: Proc<number, Msg, void> = async function* (self) {
  let n = 0
  yield n
  for await (const msg of self) {
    switch (msg.type) {
      case 'add':
        n += msg.by
        break
      case 'get':
        msg.reply(n)
        continue // no state change, no yield
    }
    yield n
  }
}

// the same process, as sugar
function count(n: number, msg: Msg): number {
  switch (msg.type) {
    case 'add':
      return n + msg.by
    case 'get':
      msg.reply(n)
      return n // the same state: nothing is yielded
  }
}
const counter2 = reducer(() => 0, count)
```

The rules:

- `init` receives the spawn (or lookup) arguments and runs once per start, and
  again after an `on-crash` restart. Under `durable`, the body starts from
  `d.seed` instead, so pass the same function as the seed:
  `durable(reducer(init, count), { store, key, seed: init })`.
- Returning the state it was given (`===`) means "no change", so nothing is
  yielded. This takes the place of choosing between `break` and `continue` in
  the loop.
- A `Call` answers through `msg.reply` before `reduce` returns. A throw is a
  crash, just as a throw in a generator is.
- The process is named after the `reduce` function, which is the name the
  inspector and `onProcessError` report.
- The first yield is `init(args)`, but the type of a read cannot see that. Pass
  `initial` to `spawn` or `define` when you want `T` rather than
  `T | undefined`.

`reduce` is synchronous, and its state is exactly what readers see. Anything
beyond that is a job for the generator:

- awaiting: a fetch, a call to another process, a timer;
- more than one yield per message: progress states, or streaming like the
  agent loop's one yield per word;
- state readers should not see: a reply parked for a later message, an abort
  controller, a timer handle;
- a different way of receiving: `self.latest()`, or a phase with its own loop;
- `finally` cleanup, owned children, `self.signal`, `self.cast`.

Moving a process from one form to the other rewrites that one definition. Its
message type, its handle, its callers, and any test that drives it through
`channel` stay the same.

### Why layers instead of a second primitive

- **One set of semantics.** Mailbox order, restarts, ownership, call
  rejection, `stale`, the wire, and the inspector are defined once, on the
  generator. Sugar inherits them rather than restating them, so there is no
  second model to learn or keep consistent.
- **Unused sugar is free.** Core is marked side-effect free, so a bundler
  drops `cell` and `reducer` from an application that never imports them.
- **No migration cliff.** When a reducer needs to await or stream, rewrite
  that one process as a generator. Nothing else changes.
- **Two levels of testing.** The `reduce` function is a plain function you can
  call with a state and a message (`examples/shared-cart/shared.test.ts`), and
  the `Proc` it compiles to drives through `channel` like any generator.

Enforced by `packages/core/test/reducer.test.ts` (identity skip, calls,
restart, naming, registry), `packages/durable/test/reducer.test.ts` (resuming
from a snapshot), and the reducer cases in `types.check.ts` (per-case reply
types).

## What updates cost, measured

The structural diff sits at the heart of the write path, so its costs are
worth knowing. These figures were measured on Node v22.12 with a 10k-item list
of small objects; the 1-of-10k case is also the CI budget.

| situation | cost per yield | verdict |
|---|---|---|
| immutable update, 1 of 10,000 items changed | ~46 µs | within the repository's frame budget |
| immutable append to 10,000 | ~38 µs | similar cost |
| immutable update, 1 of 100,000 | ~760 µs | reasonable for occasional interaction; measure frame loops |
| zero structural sharing, 10,000 items (mutate-and-clone) | ~4,900 µs | reuse unchanged objects to avoid this case |
| small state (a form, a game HUD), even with zero sharing | ~4 µs | unlikely to be the bottleneck |

The lesson is short: reuse unchanged objects, and keep frame-rate snapshots
small. These numbers come from one benchmark environment, so measure your own
data shapes when the write path matters.
[Performance](performance.md) times the whole update path (diff, readers,
bindings, DOM, and wire) for edits, reorders, fresh snapshots, and streams, and
separates what the budgets below assert from what they don't.

## The budgets, in one place

These are CI assertions. They can be tightened, and they are never loosened to
make a change fit.

| budget | enforced in |
|---|---|
| reconcile: 1 change in 10k ≤ 100 µs | `reconcile.perf.test.ts` |
| Mario: 1 view yield, ≤ 2 DOM writes/frame, 0 node churn | `mario.golden.test.ts` |
| js-framework-benchmark: exact DOM operation counts per operation (swap = 2 moves, clear = one bulk removal) | `bench.test.ts` |
| an idle registry process (a chat room) ≤ 8 KB of heap | `test/room-memory.test.ts` |
| nothing retained after dispose | `process.leaks.test.ts` |
