# Migration guides

If you are coming from React, Solid, or Phoenix LiveView, much of what you
know carries over. Each of those tools got something important right, and
Nonchalant borrows from all three. This guide maps the concepts you already
use onto their counterparts here, explains where the models differ, and is
plain about what you give up.

## From React

React made the idea of a view as a function of state mainstream, and its
component model and ecosystem are hard to beat. Here is how its pieces
translate:

| React | nonchalant |
|---|---|
| `useState` | a closed-over `cell` or another process; there are no hook ordering rules |
| `useReducer` | a `for await (msg of self)` loop, with the generator body handling updates |
| `useEffect` | often scope ownership; for external side effects, `effect(fn)` with a cleanup return |
| `useMemo` / `useCallback` | `derive(fn)` or plain closures; views do not rerender |
| Context / prop drilling | `registry.lookup(name)`, available inside or outside the view tree |
| part of TanStack Query's cache lifecycle | `define(queryProc, { evict })` with `lookup(name, args)`; see the recipes |
| Suspense boundaries | not needed: a pending promise occupies only its own slot |
| the `key` prop | the same `key` attr, same job (and `key: 0` works) |

The biggest difference is that **there is no render loop**. A view function
runs once and returns a tree that contains live bindings. When state changes,
the bindings that read it update their own piece of the page, and the view
function is never called again.

That removes a whole category of work. There are no dependency arrays to keep
in sync, no stable callback identities to preserve, and no memoization to add
after the fact. A closure you create in a view is simply the closure, for as
long as the view lives.

The trade is in how structure changes. In React you return a different tree
and let the reconciler work out what moved. Here, a changing list is a keyed
list, and a part of the page that swaps between shapes is a
[replaceable region](concepts.md#views-and-sinks): a binding that returns a
subtree. In practice this covers the same ground, but you say where the
structure can change instead of rebuilding everything and diffing.

What you give up: JSX (views are function calls such as `div({}, …)`),
server-rendered HTML, and React's very large ecosystem of components and
tools. If those matter most to your project, that is a fair reason to stay.

## From Solid

Solid showed that fine-grained updates without a virtual DOM could be both
fast and pleasant, and if you already think that way most of this will feel
familiar:

| Solid | nonchalant |
|---|---|
| `createSignal` | `cell`, or a `let` variable inside a process |
| `createMemo` | `derive` |
| `createEffect` | `effect` |
| `createResource` | a process that fetches and yields, with `pending`, `stale`, and `error` state |
| `<For>` | a keyed thunk: `() => rows().map(r => li({ key: r.id }, …))` |
| stores + `produce` | plain immutable updates; granularity comes from path tracking on reads |
| ownership / `onCleanup` | scope ownership: children die with their spawner; `finally` in the generator |

The step beyond signals is that state here has a **mailbox and a lifetime** as
well as a value. Solid composes signals; Nonchalant composes processes. A
process can be a widget's state, a cached query, or state that lives on a
server, and in each case it accepts typed messages, handles them one at a
time, and cleans up after itself when its owner goes away.

Because of that, the same code can move. `lookup` resolves a name to a process
on this page, in a worker, or on another machine, and the view reading it does
not change.

What you give up: Solid's JSX ergonomics. Views use function calls, and a
reactive expression is written as a thunk, such as `() => cart().total`,
where Solid's compiler would wrap it for you.

## From Phoenix LiveView

LiveView proved that keeping state in a long-lived server process, and letting
the client follow it, makes a great many applications simpler. Nonchalant
takes that idea and changes what travels over the wire:

| LiveView | nonchalant |
|---|---|
| a LiveView process | the nearest counterpart: state, messages, and a mailbox, but without BEAM isolation |
| `handle_event` | a message arriving in `for await (msg of self)` |
| assigns diffing → HTML over the wire | state diffing → **data patches** over the wire, never HTML |
| `phx-click` | `onclick: () => proc.cast(…)`; the handler may also remain local |
| reconnect and re-render | re-lookup + full state, diffed against what the client kept |
| PubSub | a shared named process that both sides look up |

The Erlang vocabulary transfers directly. `cast` is fire-and-forget, `call`
waits for a reply, `restart: 'on-crash'` restarts from the init args, and
owned children are disposed with their parent.

Sending state instead of rendered templates has a few pleasant consequences.
The client renders however it likes, to the DOM, a canvas, or anything else.
Interactions that only concern the client stay on the client, with no round
trip. And the server does not have to be JavaScript: `docs/PROTOCOL.md` and
the conformance vectors in `packages/wire/spec/` are the whole contract, so a
host in any language can certify against them.

What you give up is the BEAM itself. This is cooperative JavaScript, not OTP.
There is no preemption, so a hot loop still blocks its thread, and worker
threads are the way to isolate heavy work. There is no hot code reloading, no
process isolation, and no supervision trees or escalation hierarchies. If you
rely on those guarantees, they are a real reason to stay on the BEAM.

## A migration path that works

You don't have to move everything at once. An order that tends to go smoothly:

1. Port state first. Write processes with typed message unions, and run them
   under your existing UI through plain reads and `cast`.
2. Move views over gradually. `mount` can manage a single island on a page
   that is otherwise unchanged.
3. Route shared or cached state through a registry as you touch it.
4. Add the wire last. The registry substitution itself is small; most of the
   care goes into authentication, authorization, JSON boundaries, and failure
   handling.
