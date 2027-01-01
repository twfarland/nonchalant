# Thinking in processes

This tutorial builds a small shopping cart, one idea at a time. It starts as a
few lines of state, gains a view, learns to answer questions, and finally moves
to a server without the view noticing. Every snippet runs, and most of them
come straight from the `examples/` directory.

## 1. State is a process

Most UI libraries split state across several pieces: a store to hold it,
reducers to change it, selectors to read it, and some way to subscribe. In
Nonchalant all of that is one thing, a **process**.

A process is an async generator. Its local variables are the state, its
mailbox is the input, and each `yield` publishes a new snapshot. `spawn` runs
it and hands back a handle you can read, send messages to, and dispose.

```ts
import { spawn } from '@nonchalant/core'
import type { Cast, Proc } from '@nonchalant/core'

type CounterMsg = Cast<{ type: 'add'; n: number }>

const counter: Proc<number, CounterMsg, void> = async function* (self) {
  let n = 0                       // local state
  yield n                         // publish it
  for await (const msg of self) { // wait for messages
    n += msg.n
    yield n                       // publish again
  }
}

const p = spawn(counter, undefined, { initial: 0 })
p()                    // read the current value: 0
p.cast({ type: 'add', n: 5 })
// a moment later: p() === 5
```

There is nothing to register and no store to configure. The generator keeps
its variables alive while it waits for the next message, so state is just a
`let`, and publishing it is just a `yield`.

The types do the bookkeeping. The message union decides what `cast` will
accept, and the `initial` option decides whether a read can be `undefined`
before the first yield.

## 2. Reading doesn't subscribe

Calling `p()` gives you the current value, and that is all it does. Outside a
tracked context it takes a snapshot and remembers nothing:

<!-- ts-prelude
import type { Cast, Process } from '@nonchalant/core'
declare const p: Process<number, Cast<{ type: 'add'; n: number }>>
declare function celebrate(): void
-->
```ts
if (p() > 10) celebrate()   // reads the value now, remembers nothing
```

This matters more than it first appears. A subscription that happens by
accident is a common source of wasted work and hard-to-trace updates. Here,
subscriptions exist only where you ask for them, so a process can look at
another process's state without becoming tied to it.

There are three ways to ask. `derive` computes a value from other processes
and recomputes when what it read changes. `effect` runs a side effect now, and
again whenever what it read changes; it returns a function that stops it. And
iterating a process with `for await` is a subscription you can see in the code.

<!-- ts-prelude
import type { Cast, Process } from '@nonchalant/core'
declare const p: Process<number, Cast<{ type: 'add'; n: number }>>
-->
```ts
import { derive, effect } from '@nonchalant/core'

const doubled = derive(() => p() * 2)                       // recomputes when p yields
const stop = effect(() => { document.title = `${p()}` })    // re-runs when p yields
for await (const v of p) console.log(v, doubled())          // an explicit subscription
stop()
```

## 3. Use immutable updates

When state changes, yield a new object and reuse everything that didn't
change. In practice that means reassigning the `let` with a spread:

```ts
import type { Cast, Proc } from '@nonchalant/core'

type Item = { id: number; name: string; price: number }
type Cart = { items: Item[]; total: number }
type CartMsg = Cast<{ type: 'add'; item: Item }>

const cartProc: Proc<Cart, CartMsg, void> = async function* (self) {
  let s: Cart = { items: [], total: 0 }
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'add':
        s = { ...s, items: [...s.items, msg.item], total: s.total + msg.item.price }
        break
    }
    yield s
  }
}
```

Each yield is compared with the one before it, and the result is a patch: a
short list of the paths that changed. Branches that kept their identity are
skipped without being looked at. The patch then decides who hears about the
change, so renaming one item does not disturb a binding that only reads
`cart().total`.

The one habit to avoid is mutating state in place and then yielding a deep
clone. It works, but nothing is shared any more, so the comparison has to walk
everything.

## 4. Why structural sharing matters

Sharing is what makes updates cost what changed rather than what exists. In
the repository's benchmark, changing one field among 10,000 items takes about
50 µs to diff, because every untouched object is recognised by reference and
skipped at once.

Reads are just as precise. A binding that read `total` and one that read
`items` are recorded separately, and a patch wakes only the readers of the
paths it touched. None of this is left to hope: the test suite checks exact
notification counts, and the Mario demo is held to one view yield and at most
two DOM writes in its busiest frame.

## 5. Views run once

A view is a function that returns a tree. Wherever the tree needs live data,
you place a **binding**: a thunk, or a process. The function runs once to build
the tree, and from then on each binding keeps its own small piece of the DOM
up to date:

<!-- ts-prelude
import type { Cast, Proc } from '@nonchalant/core'
type Item = { id: number; name: string; price: number }
type Cart = { items: Item[]; total: number }
type CartMsg = Cast<{ type: 'add'; item: Item }>
declare const cartProc: Proc<Cart, CartMsg, void>
-->
```ts
import { spawn } from '@nonchalant/core'
import type { Process, VNode } from '@nonchalant/core'
import { mount } from '@nonchalant/dom'
import { button, div, li, span, ul } from '@nonchalant/dom/tags'

const menu = [{ name: 'tea', price: 3 }, { name: 'cake', price: 5 }]
let nextId = 0
const pick = (): Item => {
  const id = nextId++
  return { id, ...menu[id % menu.length]! }
}

function CartView(cart: Process<Cart, CartMsg>): VNode {
  return div({},
    ul({}, () => cart().items.map((it) =>
      li({ key: it.id }, it.name))),             // a keyed list
    span({}, () => String(cart().total)),        // wakes only when total changes
    button({ onclick: () => cart.cast({ type: 'add', item: pick() }) }, 'Add'))
}

const cart = spawn(cartProc, undefined, { initial: { items: [], total: 0 } })
mount(document.getElementById('app')!, CartView(cart))
```

Because the view function never runs again, there is nothing to re-render
and no rules about what it may do. A change travels straight through the
binding that read it to the node that shows it.

Small widgets can own their state by closing over a process of their own, as
`examples/counter` does with `cell(0)`, a short form of `spawn`. Cells created
inside a view process belong to it, and are disposed when it ends.

## 6. When you need an answer, call

A `cast` is one-way: the sender moves on without waiting. Sometimes the caller
needs to know what happened, as when a form wants the result of its own
submission. For that, declare the message as a `Call` and send it with `call`.

TypeScript keeps the two apart. A `Call` cannot be cast, a `Cast` cannot be
called, and the reply comes back typed.

<!-- ts-prelude
import type { Call, Cast, Process } from '@nonchalant/core'
type Item = { id: number; name: string; price: number }
type Cart = { items: Item[]; total: number }
declare let s: Cart
declare const msg: CartMsg
declare const cart: Process<Cart, CartMsg>
-->
```ts
type CartMsg =
  | Cast<{ type: 'add'; item: Item }>
  | Call<{ type: 'checkout' }, { ok: boolean; charged: number }>

// inside the generator, one case per message; a call carries a reply function:
switch (msg.type) {
  case 'add':
    s = { ...s, items: [...s.items, msg.item], total: s.total + msg.item.price }
    break
  case 'checkout':
    msg.reply({ ok: true, charged: s.total })
    s = { items: [], total: 0 }
    break
}

// outside:
const res = await cart.call({ type: 'checkout' })   // the reply, typed
```

Failure is handled for you, too. If a process crashes, its pending calls
reject instead of hanging, and readers keep the last good value marked
`stale: true`. With `restart: 'on-crash'` it starts again from its original
arguments and replays the casts that were waiting. `examples/form` shows this
in a real form, and [Error handling](errors.md) covers every way a call can
reject.

## 7. Share by name

So far the cart has been passed around by hand. When several parts of an app
need the same state, give it a name in a registry instead. `lookup` returns the
process for a name and arguments, starting it the first time it is asked for:

<!-- ts-prelude
import type { Proc } from '@nonchalant/core'
type Cart = { items: { id: number; name: string; price: number }[]; total: number }
declare const cartProc: Proc<Cart, never, void>
declare const userQuery: Proc<{ name: string }, never, { userId: string }>
declare const userId: string
-->
```ts
import { define, registry } from '@nonchalant/core'

const shop = registry({
  cart: define(cartProc),
  user: define(userQuery, { evict: 30_000 }),   // idle 30s after its last watcher → cleaned up
})
const cart = shop.lookup('cart')
const user = shop.lookup('user', { userId })
```

This one mechanism does the work of several. It is dependency injection, since
any component can look up what it needs without prop drilling. It is a cache,
since each name and set of arguments maps to one instance. And it tidies up
after itself: it counts watchers, disposes an entry defined with `evict` once
it has sat idle that long, and starts a fresh process on the next lookup.

When the arguments come from user input, cap the cache with
`registry(defs, { maxEntries: 1_000 })`. Past the cap, the least recently
looked-up entries that nobody is watching are disposed. These lifecycle rules
are covered by `packages/core/test/registry.test.ts`.

## 8. Use a remote registry

The registry has a third job, and it is where the design pays off.
`connect(transport)` returns the same lookup interface, backed by a server. The
shared-cart example switches between the two with one line:

<!-- ts-prelude
import { define, registry } from '@nonchalant/core'
import type { Proc } from '@nonchalant/core'
declare const cartProc: Proc<{ total: number }, never, void>
-->
```ts
const shop = registry({ cart: define(cartProc) })                    // in this tab
// const shop = connect<Shop>(webSocketTransport('ws://…:4321/'))    // on the server
```

Neither the cart nor the view changes, because both depend on the registry's
interface rather than on where the process runs.

The precision survives the trip. Updates cross the wire as the same small
patches used locally, so remote reads are just as fine-grained. If the
connection drops, readers keep the last value with `stale: true`. On
reconnecting, the client fetches the state again and compares it with what it
kept, so bindings whose data didn't change are never woken.

The server is a few lines (`examples/shared-cart/server.ts`):

<!-- ts-prelude
import type { IncomingMessage } from 'node:http'
import type { Proc } from '@nonchalant/core'
declare const cartProc: Proc<{ total: number }, never, void>
declare function sessionFromRequest(request: IncomingMessage): Promise<{ user: string } | undefined>
-->
```ts
import { define } from '@nonchalant/core'
import { serve } from '@nonchalant/host'

const host = await serve({ cart: define(cartProc) }, {
  port: 4321,
  allowedOrigins: ['https://shop.example'],
  authorize: async (request) => Boolean(await sessionFromRequest(request)),
})
```

The open default suits the local example, and it is not a security policy.
A deployment decides access in layers:

- origin checks protect browser handshakes;
- `authorize` decides who may connect;
- the `scope` option decides which processes each connection's lookups can
  reach. The gateway it returns can also `admit` or refuse each message a
  client sends, and name a `principal` so one client's call ids cannot collide
  with another's;
- lookups are rate-limited per connection.

Processes can also check record and operation access themselves.
[Hosting safely](hosting.md) walks through each deployment shape.

## Where to next

- [Concepts](concepts.md): the exact behaviour of each idea, with links to the
  tests that enforce it. Its
  [Layers](concepts.md#layers-the-primitive-and-its-sugar) section covers the
  optional sugar (`cell`, `reducer`) and when to write the generator instead.
- [API reference](api.md): every export, with its signature.
- [Error handling](errors.md): what fails, how it surfaces, and what to do.
- [Recipes](recipes.md): typeahead, undo/redo, routing, forms, and drag.
- [Migration](migration.md): guidance for React, Solid, and LiveView users.
- [Hosting safely](hosting.md): authentication and deployment boundaries.
- [Protocol](PROTOCOL.md): the language-independent wire format.
