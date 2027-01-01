# Changelog

Nonchalant is alpha software. Until 1.0, any release may change the API, the
wire protocol, or the store contract; each entry says what breaks.

## 0.1.0-alpha.1 — 2027-01-02

The first tagged release. Nothing is published to npm; use the repository.

### What's in it

- **`@nonchalant/core`**: processes as async generators, with a mailbox,
  `cast` and `call` (typed, abortable through `{ signal }`), ownership and
  restarts; the registry (get-or-spawn by name and arguments, opt-in
  eviction); the reactive graph (a port of alien-signals) with path-aware
  updates; `cell` and `reducer` sugar; `instrument()`.
- **`@nonchalant/durable`**: `durable(proc, opts)`: a message journal, an
  effect journal (`step`), durable calls, journaled `sleep`, a `scheduler`,
  transactional steps (`local`), and the eight-method, epoch-fenced `Store`
  port with its conformance suite. The in-memory store ships;
  `examples/durable-sqlite` certifies a SQLite one.
- **`@nonchalant/wire`**: a JSON protocol of eight operations carrying state
  patches, with WebSocket, worker, BroadcastChannel, and in-memory transports,
  and conformance vectors for hosts in other languages.
- **`@nonchalant/host`**: a Node WebSocket host with origin checks,
  authorization, per-client rate limits, watch and call caps, and call
  timeouts.
- **`@nonchalant/dom`** and **`@nonchalant/inspect`**: views that run once,
  with bindings that update only what changed; an inspector with a process
  tree, timeline, and time travel.
- Quint models of the durable journal and the wire session, replayed through
  the real code in CI, with the bugs they found kept as broken models the
  checks must still catch.

### Recent changes

- **Breaking, durable:** `durable` takes a required `seed` (a value, or a
  function of the lookup args), and a body starts from `d.seed`: the last
  committed state, or the seed for a key that has never committed.
  `d.restored` is removed. Replace `let s: T = d.restored ?? X` with
  `let s = d.seed` and pass `seed: X`. Under `durable`, `reducer` starts from
  the seed, so pass `seed: init`.
- **Durable:** an instance whose append a newer activation fenced off claims
  its key back (up to `maxReclaims`, default 3) and journals the refused casts
  instead of dropping them; past that they go to `onLost`.
- **Wire and host:** `callTimeout` (the host's `callTimeoutMs`, default 60 s)
  raises a call nobody answers and frees its slot; a call can be abandoned
  through `call(msg, { signal })`.
- **Docs and site** rewritten to lead with the server, durable workflows, and
  agents.
