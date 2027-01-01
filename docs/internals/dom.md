# The DOM sink

`packages/dom/src/`. Imports `binding`, `rebind`, `unbind`, and `untracked`
from core and nothing else. It turns `VNode` trees (plain data) into DOM nodes
with `createElement`, `createTextNode`, and `setAttribute`, and keeps them
current. No string is ever parsed as markup.

| module | owns |
|---|---|
| `render.ts` | `mount` and `domSink`: a root region under a marker |
| `region.ts` | regions: `apply`, the bulk clear, placing items (the DOM half of the keyed diff), `flattenDynamic` |
| `keyed.ts` | the keyed diff as plain data, no DOM: `match` (which old item each entry reuses) and `keepers` (the LIS) |
| `element.ts` | `renderElement`, `patchElement`, dispose, and removal through `exit`; `elementNs` |
| `children.ts` | an element's static children, patched by position, and holes (a region fed by a binding, promise, or iterable) |
| `attribute.ts` | attribute values, properties, bindings, `isJavascriptUrl`, `attrText` |
| `events.ts` | the shared listener, handler swap, `handlerProblem` |
| `report.ts` | `onRenderError` and the once-per-message `lint` |

Elements contain holes and regions contain elements, so `element.ts`,
`children.ts`, and `region.ts` import each other. The cycle is safe because no
module uses another's exports at load time, only inside functions.

## Static structure and regions

A view function runs once. Its static structure (elements, text, attributes
with plain values) is built once and never revisited. Everything dynamic is a
*region*:

- a thunk or process in a child position,
- a promise or async iterable in a child position,
- the root passed to `mount`.

A region is anchored by an empty comment node (its marker) and owns the items
rendered before that marker. A thunk or process region is driven by one
binding (a core effect whose body can be swapped, see
[graph.md](graph.md#bindings-effects-with-a-swappable-body)): its tracked read decides when it wakes, and `region.apply`
runs `untracked`, so bindings inside the items it builds are independent
effects owned by those items, not by the region. A region re-run therefore
never tears down the bindings of the items it keeps.

Those bindings still *follow* the region's binding (see
[graph.md](graph.md#followers-ordered-not-owned)): when a row and the region
above it wake in the same flush, the region runs first, whatever order their
wakes arrived in. So a removed row's bindings are disposed before they can
run, and a row that stays runs each binding once, through the rebind, instead
of once for its wake and again for the rebind.

A function in an attribute position (other than `on*`) is a binding: one
per attribute, stored in the element's `fx` map by name.

```mermaid
flowchart TD
    V["view(): VNode tree"] --> S["static nodes<br/>built once"]
    V --> R["region per dynamic slot<br/>(marker + items)"]
    V --> B["binding per bound attribute"]
    R --> E["binding: tracked read"] --> A["apply(value), untracked"]
    A --> K["keyed diff against current items"]
```

## Reconciling a region

`apply` flattens the new value to strings and vnodes (`flattenDynamic`), then
`match` pairs each with a current item, without touching the DOM:

- Keyed vnodes match by key (`key: 0` is a key: presence, not truthiness)
  and the same tag. Unkeyed vnodes match by tag and ordinal: the nth unkeyed
  `input` reuses the nth unkeyed old `input`, whatever keyed rows or other
  tags came and went around it, so removing a row, or a `cond && el` flipping
  to `false` ahead of an input, keeps the input (and its focus and typed
  text). Text matches the nth old text the same way. Keyed and unkeyed never
  pair. A repeated key warns once (`lint`); only one of the repeats can keep
  the node.
- Each matched element is then patched in place (`patchElement`), in order,
  interleaved with building the unmatched ones. A reference-equal vnode is
  skipped without looking inside. A tag change builds a new element; so does an
  explicit `ns` change, which `patchElement` refuses, turning the match back
  into a new item.
- Items left unmatched are removed (see [Exit](#exit)).

`packages/dom/test/keyed.test.ts` covers `match` and `keepers` as tables;
`keyed.property.test.ts` drives random lists mixing keyed rows, unkeyed
elements, and text through the DOM and checks every survivor that rule
promises keeps its node.

**Moves.** Each surviving item records its old position. `keepers(from)` marks
one longest strictly increasing subsequence of those positions; those nodes are
already in relative order and stay. Every other node is inserted before the
next node from the end, so a reorder costs n − LIS moves for n survivors, the
minimum. When the parent has `moveBefore` and is connected, moves use it, which
keeps focus, selection, and running animations; otherwise `insertBefore`.
Enforced by `packages/dom/test/keyed.property.test.ts` (moves = survivors −
LIS over random permutations) and the swap and move-to-front cases in
`examples/js-framework-benchmark/bench.test.ts` (2 moves and 1 move of 1,000
rows).

**Clear.** When the new value is empty and no item has an `exit` hook, the
region disposes every item and, if it is its parent's whole content, replaces
the parent's children with just its marker in one `replaceChildren` call
instead of one removal per item. The "bulk clear" tests in `render.test.ts` and
the clear case in `bench.test.ts` cover both paths.

## Patching an element

`patchElement` diffs attributes, then children, then the property attributes:

1. Attributes other than `value`, `checked`, and `selected`: names gone from
   the new vnode are removed; names whose value is a different reference are
   re-applied; the same reference (the same binding function included) is left
   alone.
2. Children, position by position (`patchChildren`). A vnode child whose key
   changed (added, removed, or different) is rebuilt, as it would be in a
   region, so `input({ key: id })` resets when `id` does. A text child whose string
   is unchanged writes nothing. A hole whose old and new slots are both
   functions is **rebound**: the new function is swapped into the hole's
   binding (`rebind`), which re-runs once and diffs the region against its
   current items, keeping its DOM.
3. `value`, `checked`, and `selected`, set as properties. They come last
   because a `<select>`'s value can only match options that already exist.

**Rebinding without churn.** A bound attribute replaced by another function
keeps its binding: `rebind` swaps the body and re-runs it once on the same
effect node, so reads both closures make keep their subscriptions and the
attribute never passes through `null`. A binding replaced by a plain value is
unbound. Combined with no-op skipping, a keyed row re-rendered with fresh
closures writes nothing, re-adds no listener, and creates no effect
(`render.test.ts`, "fresh closures rebind in place"; `bench.test.ts` asserts
0 created and 1000 rebound on a 1k-row append, and exactly one re-run each).

**No-op writes are skipped.** `setAttrValue` compares with `getAttribute` (or
the property, for `value`/`checked`/`selected`) before writing, and removes
only attributes that are present. A value bound to a string property is
compared as a string, so `input({ value: 5 })` re-running writes nothing. A
binding that re-runs to the value already in the DOM costs a read.

`null` or `undefined` on a property sets `''` on a string property (never
`"undefined"`), `false` on a boolean one, and removes the attribute on any
other (`progress.value = undefined` would throw). A write the DOM rejects
anyway (an invalid attribute name, a typed property given the wrong type) is
reported through `onRenderError` and the rest of the element still mounts; a
binding whose write fails keeps running.

## Listeners

One module-level function in `events.ts`, `dispatch`, is the only listener the
sink ever adds.
The first `on<type>` handler on an element adds `dispatch` for that event type;
the handler itself goes in a `WeakMap<Element, Record<type, handler>>`.
`dispatch` looks up the current handler for `this` and `e.type` and calls it.

So swapping a handler (every re-render with a fresh arrow function) is a map
write, not a `removeEventListener`/`addEventListener` pair, and disposing an
element is deleting its map entry; a listener still attached then finds
nothing. There is no delegation to a root: each element listens for its own
events, so `stopPropagation` and non-bubbling events behave as the platform
defines them.

A non-function `on*` value clears the handler and warns; a string is never
compiled into script. Event names are used verbatim after `on`, so `onClick`
listens for `Click` (the sink warns once; the attribute types reject it).

## Attribute policy

Names are compared lowercased, because an HTML element's `setAttribute`
lowercases them: `ONCLICK` is an `on*` name and `HREF` a URL attribute. On an
HTML element the name is written lowercased too (`VALUE` sets the property);
SVG and MathML names keep their case (`viewBox`), but the guards still
compare them lowercased.

`setAttrValue` removes a `javascript:` URL from `href`, `src`, `action`,
`formaction`, and `xlink:href`, testing the scheme after stripping
U+0000–U+0020 as browsers do (`isJavascriptUrl`). On an SVG `<animate>` or
`<set>` the same check covers `to`, `from`, `by`, and each `;`-separated entry
of `values`, whatever `attributeName` names, since it may arrive later or be
rebound to `href`. `srcdoc` is refused outright with a lint: the browser parses
it as markup, which would break the rule that no string becomes markup. Set
`el.srcdoc` yourself if you mean it. `aria-*` booleans render as
`"true"`/`"false"` (`attrText`). An object value warns once (it would stringify
to `[object Object]`). Warnings go through `lint`, which prints each distinct
message once, not once per row. `attribute.test.ts` holds the tables for both
pure functions.

## Exit

Removing an item disposes its bindings and listeners first. If its vnode has
an `exit` hook, the element gets `inert` (out of the focus order and the
accessibility tree), the hook is called with it, and the element is removed
when the hook's result settles, whether it resolves or rejects. A hook that
throws synchronously is reported and the element is removed at once. When any
current item has an `exit` hook, a clear takes the per-item path so that hook
still runs.

## Errors

A binding that throws, a rejected slot promise, or a failing slot iterable is
reported through `onRenderError` (default `console.error`) and its region keeps
its previous content. Nothing above the region re-renders and nothing below it
unmounts.

## Invariants to keep

- Construction is a patch from an empty element of the same tag
  (`renderElement` calls `patchElement`), so creation and update cannot
  disagree about attribute order or property timing.
- `region.apply` runs untracked. Tracking there would make a region's effect
  depend on everything its items read.
- A removed row gets no write. Its bindings follow the region's binding, so
  the region runs first in the flush and disposes them; they never run against
  the state that removed them, even when a shared derive above the list wakes
  every row before the region's own read wakes the region.
  `packages/dom/test/render.test.ts` "a removed row" pins zero writes and zero
  runs; the removal budgets in `examples/charts/charts.test.ts` count no
  write on a leaving mark.
- Moves only touch nodes outside the kept subsequence; inserting a kept node
  would still be correct but would break the move-count tests.
- `dropHandlers(el)` on dispose is what makes a disposed element's listener
  do nothing. Without it, an element kept alive by an exit animation would
  still call the handlers of the view that removed it.
