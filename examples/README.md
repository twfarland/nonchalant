# Examples

The examples are ordered from introductory to advanced. CI type-checks all of
them with `pnpm check`, and entries marked ⏱ have dedicated tests or performance
budgets. Most run entirely in the browser; the chat example uses the included
local server, and durable-sqlite is Node-only and runs as a test.

| example | shows |
|---|---|
| `counter/` | widget state as a closed-over `cell`; a Process as a live slot |
| `todomvc/` | ⏱ one state process + one view; the keyed list patches one row at a time; `?inspect` docks the inspector |
| `typeahead/` | `latest()` queue conflation, lifetime abort via `self.signal` |
| `form/` | a submission that receives its result through `call()` (try someone@taken.com) |
| `router/` | pages as view processes over the userland router in `lib/router.ts` |
| `undo-redo/` | middleware as function composition over `channel` |
| `query/` | ⏱ server state the process way: queries as definitions, mutations as `call()` |
| `drag/` | a process that lasts from pointerdown to pointerup |
| `bounce/` | one physics process rendered through both DOM and canvas output |
| `multi-tab/` | one tab auto-elected host (Web Locks) over BroadcastChannel |
| `worker/` | ⏱ the wire over a Web Worker port, keeping expensive work off the UI thread |
| `agent/` | ⏱ an agent loop as a process: tools as processes, human approval, durable; `?inspect` docks the inspector |
| `job/` | ⏱ a durable job served over the wire: streamed progress, cancel, a `call()` approval gate, a client partition, and a worker kill, all in one tab |
| `multi-agent/` | ⏱ delegation, hand-off, a state-machine supervisor, shared usage limits |
| `delegation/` | ⏱ agents as tools, parallel tool calls, nested streams folded into one live call tree; stop cancels the tree |
| `messaging/` | ⏱ pub/sub and a work queue as ports, with in-memory adapters |
| `durable-sqlite/` | ⏱ a durable `Store` on `node:sqlite`, certified by the conformance suite (Node only, no page) |
| `chat/` | a client-server chat room over the wire protocol (`pnpm chat-server`) |
| `shared-cart/` | the same cart and view using either a local or remote registry; the cart uses the optional `reducer` sugar |
| `mario/` | ⏱ the golden demo: 1 view yield, at most 2 DOM writes in any frame, CI-asserted |
| `7guis/` | the classic seven; ⏱ cells last (it stresses derivations) |
| `js-framework-benchmark/` | ⏱ the standard krausest benchmark app, keyed, with exact DOM-operation counts |
| `charts/` | ⏱ bar and line charts as keyed SVG marks over a series stored by id, held to the same exact DOM-write counts |
| `inspector/` | `enable.ts`: the `?inspect` switch that docks `@nonchalant/inspect` on a page |

`lib/` contains reusable code built from the public primitives. It currently
includes hash and History API routers with replace-by-default navigation.
There is no separate plugin API or set of framework hooks. Each demo explains
its implementation beside the running example and links to its source.

## Running them

```sh
pnpm dev          # vite; opens the gallery at /examples/
```

Notes:

- **mario:** Use the arrow keys to walk and press up to jump. The golden test
  (`mario/mario.golden.test.ts`) also pins the classic input bug: holding a
  key down must never double-step the physics.
- **bounce:** Click either panel. Both renderers read the same process, so
  they stay in lockstep.
- **multi-tab:** Open several tabs of the same page. One automatically
  becomes the host. Close it and the job moves to another tab.
- **worker:** Press Start, then move the calculation between the worker and the main
  thread. The numbers are identical; the frame meter is not. Its tests run
  both halves of the wire over a `MessageChannel`
  (`worker/primes.test.ts`) and assert that the bindings follow the grinder
  across the switch (`worker/switch.test.ts`).
- **agent:** The agent loop, tools, and human approval queue all run as
  processes in the tab. The page binds to their state like any other demo.
  Press *kill the machine* during a question to see `durable()` recover the
  process from its journal.
  The stub model is the default; `?model=claude` or
  `?model=openai&id=…&base=…` runs a real one, with the key held in memory only.
- **job:** Press *start import*, then break things while it runs. *Disconnect
  client* leaves the job running on the worker and marks the page's view
  stale until *reconnect*. *Kill worker* disposes the process mid-record;
  *restart worker* starts a scheduler that wakes the job once its interrupted
  message is overdue, and the job replays the journal from the last committed
  snapshot, with or without the client connected. Each
  row shows the destination's own counts: a record in flight at a kill is
  attempted twice and written once, because its write carries an idempotency
  key. The job stops before three records that would overwrite and waits for
  a `call()`; that wait survives a kill too. `job/job.test.ts` asserts each
  case with exact counts and a hand-turned clock.
- **multi-agent:** Brief the team, then press *kill the supervisor* while it
  is writing: the brief replays and the researcher's run count does not move,
  because the delegated call is answered from its record. Drop the budget to
  watch the pipeline stop at *out of budget* instead of half-finishing.
- **delegation:** Ask about several topics at once: the lead fans out one
  researcher per topic, each researcher searches twice in parallel, and the
  tree fills in as they stream. Press *stop* mid-run and every model call and
  search under the root aborts.
- **messaging:** Publish to a topic and watch the subscription processes
  update; push jobs and watch two workers share them. Press *kill* while a
  worker holds a job: its lease expires and the other one finishes it, to see
  at-least-once delivery in practice.
- **chat:** Run `pnpm chat-server`, then open the page in several tabs or
  browsers and hop between rooms. Each room is one server-side process,
  started by the first lookup and evicted when idle. An idle room is about
  7 KB of heap (`test/room-memory.test.ts` holds it under 8 KB), so one Node
  process holds thousands of them. Kill the server mid-conversation to watch
  stale reads and the reconnect.
- **shared-cart:** The default version runs by itself. To use the server, run
  `pnpm cart-server` in another terminal, then swap the one commented line at
  the top of `shared-cart/main.ts`.
- **7guis/cells:** Type `=A1+1` into B1, `=B1*2` into C1, then edit A1.
  Only dependent cells recompute, which its test verifies by counting
  evaluations.
- **durable-sqlite:** Not a page. `sqlite-store.ts` maps the eight-method
  `Store` port onto Node's built-in `node:sqlite`, and
  `sqlite-store.test.ts` runs `@nonchalant/durable/conformance` against it,
  then crashes a process mid-message, reopens the file, and checks that the
  process resumes without repeating its charge and that a scheduler wakes a
  sleep the crash cut short. Its [README](durable-sqlite/README.md) shows the
  SQL behind each method.
- **inspector:** Add `?inspect` to the todomvc or agent page. `enable.ts` is
  imported first, so the recorder is installed before the page spawns
  anything; the panel shows the process tree, a timeline of messages and
  yields, and the state of any process at any recorded moment.
- **js-framework-benchmark:** The app is implemented here. `bench.test.ts`
  holds it to exact counts at 1,000 rows: swapping two rows is two moves,
  select writes two class attributes, and appending a row inserts one and
  rebinds the existing bindings in place without creating any. Submitting it
  to the benchmark harness repo is a separate, external step.
- **charts:** Click *change one value* and watch the meter under the bar
  chart: one attribute. Click a bar to remove it, *add a bar*, or *spike one*
  to push a value past the axis top and see what a rescale costs. The line
  streams a point every tick; once its window is full each tick is one
  insert, one removal, and one transform. `charts/charts.test.ts` asserts
  each count, with the spy from the benchmark's test.
