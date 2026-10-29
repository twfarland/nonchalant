# CLAUDE.md — nonchalant

A UI library built on one primitive: a **Process** (written as an async
generator — plain-`let` state, message in, yields out; `spawn` runs it and
returns the typed handle; location-transparent). Read `docs/concepts.md` for
the model; `README.md` is the front page.

## Commands
- `pnpm check` — strict tsc over all packages, examples, and tests; then
  `check:boundaries` (core/wire/durable compile with no DOM lib, host with
  Node only) and `check:docs` (every ```ts block in README.md and docs/
  type-checks; `<!-- ts-prelude -->` supplies context, ```ts nocheck opts out)
- `pnpm test` — vitest (unit, property, leak, perf, and golden budgets)
- `pnpm size` — report each entry point's min+gzip size (a report, not a gate)
- `pnpm bench` — time the whole update path (reducer, reconcile, readers, DOM
  under happy-dom, wire) and retained heap; the tables in docs/performance.md
  (a report, not a gate)
- `pnpm coverage` — the unit project under v8 coverage, with floors (95%
  statements/lines/functions, 92% branches) that CI enforces
- `pnpm build` — emit each package's `dist/` (.js + .d.ts; gitignored)
- `pnpm verify:pack` — build, pack, and lint the tarballs (publint, attw)
- `pnpm dev` — vite; the doc site at /, the example gallery at /examples/
- `pnpm build:site` — the static Pages build (doc site + gallery) into `dist/`
- `pnpm cart-server` / `pnpm chat-server` — the demos' WebSocket hosts
- `pnpm models` — the Quint simulator over the durable and wire models, plus
  the fixed bugs they must still catch (`--samples n`, `--only name`);
  `pnpm models:verify` — Apalache bounded checking (minutes; nightly).
  `pnpm quint …` runs Quint itself (it starts Apalache's server on Windows,
  where Quint's own launch fails)
- `node --experimental-strip-types --no-warnings --expose-gc --conditions=source bench/soak.ts --duration 10m`
  — the chat and cart hosts under synthetic load, heap against the room budget
CI (`.github/workflows/ci.yml`) runs check + test on Node 22 and 24, and
verify:pack, on every push and pull request; `models.yml` runs `pnpm models`
on changes to durable or wire, and Apalache nightly.

## Hard rules
- `strict` TS everywhere; zero `any` in public signatures. The
  `@ts-expect-error` lines in `packages/core/test/types.check.ts` are
  load-bearing regression checks — if one stops erroring, the type surface
  broke.
- No committed build output. ESM only. `packages/core` must never touch the
  DOM; `packages/wire` must stay isomorphic and DOM-free (host-universal
  globals like AbortSignal/WebSocket via `globalThis` are fine).
- Immutable-update style in examples and docs (`let` + spread) — structural
  sharing is what makes reconcile O(changed). Mutate-then-clone is the
  documented anti-pattern.
- **Budgets are CI assertions. Tighten them if you can; never loosen one to
  make a change fit.** They live in: `reconcile.perf.test.ts` (1-of-10k
  ≤ 100µs; the env override can only tighten), `examples/mario/mario.golden.test.ts`
  (1 view yield, exactly 2 DOM writes in the busiest frame, 0 structural ops),
  `examples/js-framework-benchmark/bench.test.ts` (exact move/write/listener
  counts per keyed-list operation), `examples/charts/charts.test.ts` (one
  attribute per changed value, one node per appended point, zero writes to a
  removed mark),
  `test/room-memory.test.ts` (heap per idle chat room),
  `process.leaks.test.ts` (nothing retained after dispose).
- Bundle size is not capped. Features, elegance, and replacing a stack of
  libraries matter more; keep size within reason and check it with
  `pnpm size`, but don't bend a design to shave bytes.
- The Quint models (`packages/durable/spec/`, `packages/wire/spec/quint/`)
  describe the code as it is: a change to the journal or the session updates
  the model, regenerates its traces, and keeps `pnpm models` green.
- `packages/wire/spec/` is a cross-language contract. Changing the protocol or
  patch semantics means updating the vectors and `spec/README.md` together —
  external hosts certify against those files.
- `packages/core/src/system.ts` is a faithful port of alien-signals (MIT,
  attributed). Keep it 1:1 with upstream semantics; layer changes go in
  `graph.ts`, not the core.
- New public concepts must dissolve at least two existing problems to earn a
  place (the registry earned its spot by being DI + query cache + remote
  addressing at once). Prefer userland recipes — `docs/recipes.md` is where
  patterns live.

## Conventions
- House style: no semicolons, 2-space indent, single quotes. Comments state
  constraints the code can't; no narration, no history.
- Test names describe behavior in plain words; assertions prefer exact counts
  over "at least" where the mechanism promises exactness (wake counts, DOM
  writes, re-eval counts).
- Docs are plain and concrete; claims about performance or granularity must
  point at the test that enforces them. Every code sample anywhere — docs,
  READMEs, demo-page explainers — is TypeScript, never untyped JS.
- Don't reference a concept before it's introduced (docs and READMEs read top
  to bottom).

## Writing nonchalant code (the style guide)

State:
- One process owns one piece of state. Its message type is a discriminated
  union of `Cast<Msg>` and `Call<Req, Res>` members, matching the `cast` and
  `call` methods on the handle; the generator body is the reducer; one yield
  per state change.
- Dispatch with `switch (msg.type)`, one `case` per member, never an
  if/else-if chain — the closest thing JS gives us to pattern matching. Name
  every case; no `default`. A `case` that declares a binding gets braces.
  Inside the mailbox loop `break` falls through to the trailing `yield` and
  `continue` skips it, which is how "no state change, no yield" is written.
- Immutable updates, always: `let` + spread, sharing everything that didn't
  change. That sharing is what makes diffs O(changed).
- Keep computation out of the loop: pure helpers (`step`, `visible`) in their
  own exports, testable as plain functions.
- A process that only folds messages (no await, at most one state per message,
  nothing hidden from readers) may be written with `reducer` from
  `@nonchalant/core`. It is optional sugar that compiles to a `Proc`;
  docs and the site present the generator first and the sugar as a shorter
  form of it, never as a second model.
- Time and dependencies arrive from outside: ticks and clocks as messages,
  APIs as args, `self.signal` threaded into every fetch. This is what makes
  tests deterministic.
- Inside a process body, spawn children with `self.spawn` — owned across
  `await`. A bare `spawn` there attaches only in the synchronous window, so it
  is for children meant to outlive the process. Remember a process that
  returns is over — a view process that owns state
  idles on its mailbox until disposed.

Views:
- Break substantial views into small named sub-view functions — one component,
  one concern — composed in an `App()` at the bottom. Components take their
  process(es) as parameters.
- Blank lines between substantial blocks; `// ---------- section ----------`
  dividers between a file's regions (state / components / the app).
- Values flow through bindings (thunks and processes in the tree); the view
  function runs once. Re-yield only for structural change. Keyed lists get
  stable keys.
- Reads outside tracked contexts are snapshots — subscribe deliberately
  (bindings, `derive`, `effect`, or iteration), never by accident.

Structure:
- Separate the schema/state module from the view module when either is
  substantial (`todos.ts` + `main.ts`, `shop.ts` + `main.ts`) — the state
  module is where the headless tests attach.
- Shared or cached state goes through a registry by name; widget state is a
  closed-over spawn. Per-row processes in big lists are the documented
  anti-pattern.
- New abstractions must dissolve at least two existing problems; otherwise
  write a recipe (`docs/recipes.md`). Operators, routers, and query caches
  are userland — keep them looking like it.
- Example pages carry a "How it works" aside: short prose plus the
  load-bearing code, generated with the plain highlighter (keywords, strings,
  comments — nothing fancier).

## Map
- `packages/core` — types (`types.ts`); reconcile/patches (`reconcile.ts` +
  `pointer.ts`); the reactive graph (`system.ts` port + `graph.ts`, with
  `watch.ts` for watched-reader counting and `queue.ts` for effect
  scheduling); read tracking (`track.ts` + `paths.ts` for patch matching +
  `unwrap.ts`); the process runtime (`process.ts` + `mailbox.ts`, `scope.ts`
  for ambient ownership, `calls.ts`, `instrument.ts` for `onProcessError`
  and the `instrument()` sink — one null check per event site when unused);
  the registry (`registry.ts` + `key.ts`). `graph.ts` also holds
  `binding`/`rebind`, an effect whose body swaps in place (how dom rebinds
  without recreating; a binding created under `untracked` inside a running
  effect *follows* it — queued after it, never owned by it — which is why a
  removed keyed row gets no write), and a source's internal `commit(base, next, patch)`:
  publication without discovery, for producers that already know their ops
  (`docs/internals/publication.md`; `paths.ts` alone decides what an op
  wakes). `reducer.ts` is optional sugar, like `cell`.
- `packages/dom` — `h.ts`/`tags.ts` constructors, `attrs.ts` (type-only
  per-tag attribute and event typing), and the sink: `render.ts` (mount)
  over `element.ts`, `children.ts`, `region.ts`, `keyed.ts` (pure LIS move
  planning), `attribute.ts`, `events.ts`, `report.ts`.
- `packages/wire` — `protocol.ts` codec, transports, `client.ts` (connect,
  with `pump.ts`/`entry.ts`), `host.ts` (expose, with `screen.ts`/`watch.ts`),
  `spec/` conformance vectors (including `session-*` reconnect vectors);
  `spec/quint/` the session model, whose committed traces `test/model.test.ts`
  replays through real `connect`/`expose` over a manual `memoryPair`. A
  transport never delivers a message from an earlier connection into a
  healed one (`test/partition.test.ts`).
- `packages/durable` — `durable(proc)`: a message journal, an effect journal
  (`step`), durable calls (`call`), timers with a `scheduler`, and the
  eight-method `Store` port (epoch-fenced; answers commit atomically with the
  cursor; a key with unacknowledged messages always has a wake time, so a
  `scheduler` resumes interrupted work with nothing looking it up). A durable
  process holds `self.busy()` while a message is unacknowledged, so a registry
  never evicts it mid-message. `@nonchalant/durable/conformance` is the suite every adapter must
  pass. The in-memory adapter is the only one in packages/, deliberately — a
  real store belongs wherever its driver does; `examples/durable-sqlite` shows
  one (built-in `node:sqlite`) certified against the suite.
  A `TransactionalStore<Tx>` adds `stepTx`, which gives a body `d.local`: a
  synchronous write to the store's own database, recorded in the same
  transaction, so it happens once (`memoryTxStore` is the reference;
  `transactionalConformance` certifies; the SQLite example implements it and
  kills worker processes on one file in `multiprocess.test.ts`). `spec/` holds
  the Quint models (`durable.qnt` the journal and scheduler, `durable_tx.qnt`
  transactional steps, `durable_bugs.qnt` the fixed bugs they must catch);
  `test/model.test.ts` replays their committed traces through the real
  wrapper, `crash-points.test.ts` kills the host at every store write, and
  `findings.test.ts` pins each bug the models found.
  Backend-facing but isomorphic; `docs/server.md` is its front page.
- `packages/host` — the Node WebSocket host: `index.ts` (`serve`) over
  `options.ts` (validation), `rate.ts` (token buckets keyed per client),
  `http.ts` (upgrade gate, /schema, and standing in front of a shared app
  server's handlers), `session.ts` (per-connection wiring). Defaults suit a
  local app: loopback bind, loopback origins, a watch cap; `docs/hosting.md`
  has the threat model per deployment shape.
- `packages/inspect` — the inspector (process tree, timeline, time travel),
  built on `instrument()` and rendered with nonchalant itself; `?inspect` on
  the todomvc and agent examples; `docs/inspect.md`.
- `examples/` — the demo ladder (see its README); `mario/`, `7guis/cells`,
  `worker/`, `agent/`, `durable-sqlite/` (Node-only), and
  `js-framework-benchmark/` and `charts/` (count budgets) carry their own test files. `agent/` is the
  full-stack claim in miniature: an agent loop, its tools, and a human-approval
  gate, all processes, all durable, rendered by the same bindings as the
  counter; `claude.ts` and `openai.ts` are real `Model` adapters on plain
  `fetch`, tested against hand-written fixtures. `multi-agent/` adds delegation, hand-off, and a shared budget;
  `delegation/` folds parallel sub-agent streams into one live call tree;
  `messaging/` puts a bus and a work queue behind ports with in-memory
  adapters. `job/` is the overview's lead demo: a durable import job on an
  in-tab worker, read over a wire cable that can be cut (`rig.ts`), with
  progress, cancel, a `call()` approval gate, a client partition, and a worker
  kill; `job.test.ts` pins each failure case with exact counts.
- `bench/` — the `pnpm bench` harness (state, views, run); its output is the
  measured tables in `docs/performance.md`. `bench/soak.ts` is the long-run
  heap check for the chat and cart hosts.
- `docs/internals/` — contributor notes on core's mechanisms and invariants
  (reconcile, track, graph, process, registry, the DOM sink), with an architecture overview
  in its README. Update these when you change how a mechanism works.
- `index.html`, `guide.html`, `anywhere.html`, `server.html` + `site/` — the
  GitHub Pages doc site, read in that order (overview → guide → run anywhere →
  server and agents); `site/pages.ts` lists the pages. A page shows a demo by
  naming it in a `data-demo` slot; `site/demos.ts` loads only the demos a page
  names, each imported twice, as code that runs and as text that is displayed,
  so a listing can never drift from its demo. `site.test.ts` drives every demo
  and checks every page's links, anchors, demo slots, and diagrams.
  `site/docs.ts` renders `docs/**/*.md` as site pages (`docs/**/*.html`,
  gitignored, written by `vite.config.ts` for dev and build): anchors follow
  GitHub's slugs so links work in both places, and a new top-level doc must be
  added to its `docOrder`. `vite.config.ts` builds the pages with the example
  gallery.

## Known sharp edges (leave signposts if you touch them)
- Ambient ownership (a bare `spawn` inside a body) covers only the synchronous
  window of a process resumption; after an await the child runs unowned.
  `self.spawn` is the explicit form and is owned anywhere in the body; a
  spawn from an ended instance (crashed-and-restarted, or reaped) is disposed
  at once. (A `finally` that disposal triggers is resumed inside the
  process's scope, so a bare spawn there before any other await is owned.)
- `packages/durable` imports only types from core, which keeps the core
  runtime out of its bundle; importing a runtime helper from core pulls it in.
- Leak tests need `gc({ execution: 'async' })` — plain `gc()` false-fails
  under V8 conservative stack scanning.
- happy-dom's MutationObserver misses characterData; DOM-write tests spy on
  `Text#data` and `setAttribute` instead.
- A container that is both traversed and escaped records as traversal only
  (the read proxy can't see identity use) — documented approximation in
  `track.ts`.
- A derive result is unwrapped only where it may hold read proxies, and a
  container once found proxy-free is not walked again: only a container that
  was proxy-free when first returned and later mutated in place to hold a
  proxy (the mutate-in-place anti-pattern) can leak one out. Immutable
  updates never hit this (`unwrap.test.ts` pins the limit).

## Status
Implementation and docs are complete and tested. The Pages site is built and
deployed by `.github/workflows/pages.yml` — it needs Settings → Pages → Source
set to "GitHub Actions" once. Packages build and pass publint/attw but stay
`private`; publishing to npm is not a current goal. Not yet done:
js-framework-benchmark submission (the app exists in examples/).
