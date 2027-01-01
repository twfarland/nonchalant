# Testing processes

A process takes messages in and yields values out, and nothing else passes
through it unseen. That makes it unusually easy to test: most behavior can be
checked without a browser, a DOM, or fake timers.

This guide works through three levels, from pure functions up to the full
runtime. Each one is cheaper than the next, so the idea is to test as much as
you can at the lowest level that can see it. The examples come from tests in
this repository.

## Level 1: pure functions

Keep computation out of the mailbox loop, in small pure helpers, and most of
the logic can be tested with nothing else around it. A physics step, a filter, or
a formatter is a plain function, and a plain function is tested by calling it.

<!-- ts-prelude
import { expect } from 'vitest'
type MarioState = { x: number; y: number; vx: number; vy: number; dir: 'LEFT' | 'RIGHT' }
type Todo = { id: number; title: string; done: boolean }
declare const step: (delta: number, arrows: { x: number; y: number }, m: MarioState) => MarioState
declare const initialMario: MarioState
declare const visible: (s: { todos: Todo[]; filter: 'all' | 'active' | 'completed' }) => Todo[]
declare const todos: Todo[]
-->
```ts
expect(step(1, { x: 1, y: 0 }, initialMario)).toEqual({ x: 2, y: 0, vx: 2, vy: 0, dir: 'RIGHT' })
expect(visible({ todos, filter: 'active' })).toHaveLength(1)
```

Seen in: `examples/mario/mario.golden.test.ts` (a whole jump arc),
`examples/todomvc/todos.test.ts` (the pure helpers).

A process written with the optional `reducer` sugar is already a pure
function at this level. Call it with a state and a message, and pass a spy as
the `reply` of a `Call` (`examples/shared-cart/shared.test.ts`). The `Proc` it
compiles to can still be driven like any other at the next level.

## Level 2: the generator, driven directly

A process body receives its mailbox as `self`, and `Self` is an interface.
`channel()` implements it, so a test can hand the generator a mailbox of its
own, queue up the messages, and pull the yields out one by one. No `spawn`, no
runtime, no timers, and no DOM are involved:

<!-- ts-prelude
import { channel } from '@nonchalant/core'
import type { Cast, Proc } from '@nonchalant/core'
import { expect } from 'vitest'
type Msg = Cast<{ type: 'add'; title: string }> | Cast<{ type: 'toggle'; id: number }>
type Todo = { id: number; title: string; done: boolean }
declare const todosProc: Proc<{ todos: Todo[] }, Msg, void>
-->
```ts
const self = channel<Msg>()
self.cast({ type: 'add', title: 'milk' })   // script the mailbox up front
self.cast({ type: 'toggle', id: 1 })

const it = todosProc(self, undefined)
const next = async () => {
  const r = await it.next()
  if (r.done) throw new Error('the process ended')
  return r.value
}
expect((await next()).todos).toEqual([{ id: 1, title: 'milk', done: false }])
expect((await next()).todos[0]?.done).toBe(true)
```

Because each state change is one yield, the test reads as a **transcript**:
these messages went in, these states came out. A small
`transcript(proc, msgs)` helper can collect the yields so a whole sequence is
checked in one table (`examples/todomvc/todos.test.ts`).

Two habits make this level reach further:

- **Time is a message.** Mario takes `{ type: 'tick', delta }` instead of
  reading a clock, so a test steps frames exactly and never sleeps. Any
  process that owns a timer can be given its ticks the same way.
- **Dependencies are arguments.** The typeahead process takes `{ api }`. Pass
  a scripted fake, and a race between two searches plays out the same way on
  every run.

## Level 3: the spawned process

Spawn the process when the test is *about* the runtime: lifecycle,
ownership, sharing, or how precisely updates land. Even here, the things you
want to check are ordinary values you can read.

- **Process state.** `p()`, `p.pending`, `p.stale`, and `p.error` are
  synchronous reads. A loading state is checked with
  `expect(p.pending).toBe(true)`, with no render probe in between. `call()`
  returns a promise, and its rejections are how crash behavior is tested
  (`packages/core/test/process.test.ts`).
- **Exact wake counts.** Granularity is observable. Count effect runs or DOM
  writes and assert the precise number, because the model promises exactness
  rather than "roughly as few as possible" (`packages/core/test/graph.test.ts`,
  `packages/dom/test/dom.test.ts`, and `examples/query/shop.test.ts` for
  write-through mutations and failure resync).
- **Ownership and leaks.** Dispose the process and check that it was released,
  with `WeakRef` and `gc({ execution: 'async' })`
  (`packages/core/test/process.leaks.test.ts`). Plain `gc()` false-fails under
  V8's conservative stack scanning, so the async form matters. When an
  assertion depends on an asynchronous `finally` block, use
  `await p[Symbol.asyncDispose]()`; synchronous disposal only starts teardown.
- **The wire without sockets.** `memoryPair()` is a transport with
  `disconnect()`, `reconnect()`, and `settle()`, so a network partition is a
  method call and a partition test stays short
  (`packages/wire/test/wire.test.ts`). The conformance vectors in
  `packages/wire/spec/` apply the same idea across languages.
- **Properties, where a contract covers every case.** Five claims are about
  *every* state, patch, message, or crash schedule, not just the cases someone
  thought to write down, so they are fast-check properties:
  `reconcile(prev, next)` round-trips and never mutates its inputs
  (`reconcile.test.ts`); a reader wakes whenever what it read changed and never
  for a write that landed elsewhere (`graph.test.ts`); a decoded message is
  always well formed and never decodes as the other direction
  (`wire.test.ts`); and the client ends up holding exactly the host's state
  whatever the order of messages and partitions (`wire.test.ts`); and a durable
  workflow lands where the uninterrupted run landed no matter where it was
  killed (`packages/durable/test/durable.test.ts`). When you add one, break
  the implementation on purpose and confirm the property fails, so you know
  it is really checking the contract.

## Views are data

A view function returns a `VNode` tree made of plain objects,
`{ tag, attrs, children }`. Nothing is attached to a document until a sink
mounts it, so a test can call the view, look at the tree, and call its
handlers directly.

A child is typed as `Slot`, because a slot may also hold a string, a thunk, or
a process, so the test narrows to the one it expects:

```ts
import { cell } from '@nonchalant/core'
import type { Process, VNode } from '@nonchalant/core'
import { input, label } from '@nonchalant/dom/tags'
import { expect } from 'vitest'

function Toggle(done: Process<boolean, boolean>): VNode {
  return label({},
    input({ type: 'checkbox', checked: done, onchange: () => done.cast(!done()) }),
    'done')
}

const done = cell(false)
const box = Toggle(done).children[0] as VNode       // plain data; this slot is a VNode
expect(box.tag).toBe('input')

const onchange = box.attrs['onchange'] as () => void
onchange()                                          // handlers are closures
await new Promise((r) => setTimeout(r, 0))          // the cast reaches the mailbox
expect(done()).toBe(true)                           // the process moved
```

The handler is a closure over `cast`, so the final assertion is about the
state process rather than the tree. One macrotask turn gives the mailbox time
to deliver the message before the process publishes its next value.

When you do want real nodes, happy-dom runs the sink quickly, and the
DOM-write spies in `packages/dom/test/dom.test.ts` show how to hold a view to
an exact write budget against it.

## Summary

Each of these follows from the shape of a process rather than from a testing
library:

| advantage | why it exists |
|---|---|
| the mailbox is injectable | `Self` is an interface; `channel()` implements it |
| tests are transcripts | one yield per message is an assertable sequence |
| no fake timers | time arrives as messages you cast |
| loading/error states are reads | `pending` / `stale` / `error` are the process face |
| request/response is `await` | `call()` returns a promise |
| views test without a DOM | trees are plain data; handlers are closures |
| granularity is countable | wakes and DOM writes are exact, so assert exact numbers |
| partitions are a method call | the in-memory transport can split and heal |
| contracts can be quantified | states, patches, and messages are plain data, so fast-check can generate them |
