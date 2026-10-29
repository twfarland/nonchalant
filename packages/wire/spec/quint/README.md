# The wire session model (M4)

`wire.qnt` models one session: one client (`connect`), one host session
(`expose`) serving one registry process, and a transport that loses everything
in flight when it drops. The vectors in `../vectors/` pin what a host says to
each message; this model pins what the client and host do together across
drops, crashes, and reconnects. The model follows the code: `client.ts`,
`entry.ts`, `pump.ts`, `host.ts`, `watch.ts`, `memoryPair`, and the way
`webSocketTransport` drops a send while its socket is not open.

## What it covers

State: the client's `connected` flag, its one entry (ref, live or ended,
value, stale, the pump's running snapshot, the queued casts, the pending call
ids); the host's process (alive, its state, which instance it is) and its
watches, each with the snapshot it last sent; the link (`Up`, `Closing`, or
`Down`) and one FIFO channel per direction.

The host process is a log: a client cast `add` appends its id, a host-local add
appends 0, and a `get` call answers the log's length. Patches are abstract:
`Full(s)` is a snapshot against nothing and `Delta(base, s)` is
`reconcile(base, s)`. A delta that lands on any snapshot but its base is
recorded (`badPatch`) rather than guessed at.

Actions, each one atomic step of the code:

| action | the code |
|---|---|
| `ClientLookup` | `conn.lookup` when no live facade holds the name: a new ref, sent now if connected, else on open |
| `ClientCast` | `facade.cast`: sent if connected (a closing socket drops it), else queued, keeping the newest `Q` |
| `ClientCall` | `facade.call`: pending and sent if connected, rejected at once if not |
| `ClientDispose` | `facade[Symbol.dispose]`: `exit` if connected, pending calls reject |
| `HostAdd` / `HostCrash` / `HostStop` | someone on the host casts to the process; it changes, throws, or returns |
| `DeliverToHost` / `DeliverToClient` | the oldest message in one direction lands |
| `StartClosing` | the socket starts closing: neither end has seen close, and the client's sends are dropped |
| `Disconnect` | the link drops: both ends see close, everything in flight is lost |
| `Reconnect` | the link heals or first opens: the client looks its entry up again, then sends its queued casts |
| `Idle` | nothing in flight and no socket half closed |

Parameters bound the run: `Q` (the cast queue; 64 in code, 2 here), and caps
on casts, calls, lookups, host-local adds, drops, and process ends. `LEAKY`
models `memoryPair` before its fix (see below). The `small` instance is the
one everything runs; `leaky` is the same with `LEAKY = true`.

## Invariants

| invariant | says |
|---|---|
| `callSettlesOnce` | every call id is pending, resolved, or rejected, exactly one and once; none is pending once nothing is in flight |
| `castsInOrder` | the casts the host receives (across process instances) are a subsequence of those sent: in order, never twice |
| `queueBounded` | the queue holds at most `Q` casts, and they are the newest `Q` queued since it was last flushed |
| `convergence` | link up, nothing in flight, the facade live and watched: its value is the host's state and it is not stale |
| `staleWhileOut` | disconnected: a live facade is stale, or has no value yet |
| `unwatchedReadsStale` | link up, nothing in flight, the facade live but unwatched (its process crashed): it reads stale |
| `patchesCompose` | every delta lands on the snapshot it was computed against |
| `oneAnswerPerCall` | the host answers each call id once |
| `noOrphanWatch` | link up, nothing in flight: the host watches no ref the client does not hold live |
| `oneWatch` | the host holds at most one watch for this client |

`safety` is their conjunction. `staleWhileOutLiteral` (disconnected implies
stale) is kept to show why `staleWhileOut` is worded as it is: a facade looked
up while disconnected has never had a value, and reads pending, not stale.

The witnesses (`callResolved`, `queueOverflowed`, `convergedAfterDrop`,
`reconnectedOntoNewProcess`, `crashedWhileWatched`) are states the runs must
reach, so a green run is not a vacuous one.

## Running it

From the repository root (the `quint` script starts Apalache's server on
Windows, where Quint cannot launch it itself):

```sh
# simulator, every invariant, with witness counts
pnpm quint run packages/wire/spec/quint/wire.qnt --main=small \
  --invariants callSettlesOnce castsInOrder queueBounded convergence staleWhileOut \
    unwatchedReadsStale patchesCompose oneAnswerPerCall noOrphanWatch oneWatch \
  --witnesses callResolved queueOverflowed convergedAfterDrop reconnectedOntoNewProcess crashedWhileWatched \
  --max-samples=200000 --max-steps=40

# bounded model checking (Apalache)
pnpm quint verify packages/wire/spec/quint/wire.qnt --main=small --invariant=safety --max-steps=6

# the pre-fix transport: finds a delta on the wrong snapshot, and an orphaned watch
pnpm quint run packages/wire/spec/quint/wire.qnt --main=leaky --invariant=noOrphanWatch --max-samples=100000 --max-steps=40
pnpm quint verify packages/wire/spec/quint/wire.qnt --main=leaky --invariant=noOrphanWatch --max-steps=7
```

## How the traces drive the code

`traces/` holds a few ITF traces of the `small` instance, picked by
`traces.ts` from 2000 simulated runs at a fixed seed so that between them they
cover every action, every kind of host message landing (on a live facade and
on an ended one), queue overflow, a half-closed socket, a call rejected at
once, and a reconnect onto changed host state. Regenerate them with:

```sh
node --experimental-strip-types --no-warnings packages/wire/spec/quint/traces.ts
```

`../../test/model.test.ts` replays each one through the real `connect` and
`expose` over `memoryPair({ manual: true, disconnected: true })`, with
`castQueue` set to the model's `Q`. Manual mode holds every message until the
replay delivers it, so the replay can pick which direction moves next, as the
model's two channels do; `disconnect` and `reconnect` are memoryPair's own.
`StartClosing` maps to a wrapper on the client's end that drops sends. After
each step the real system settles with nothing in flight moving, and the test
checks both channels message by message (yields by their effect, since patch
bytes are the host's choice), the facade's value and stale flag, every call's
outcome, and the host process's state and the casts it received. CI runs the
replay without Quint or Java.

## What it found

- **memoryPair delivered pre-partition messages into the healed connection.**
  Its in-flight messages were microtasks that checked only "connected?" when
  they ran, so a drop healed before they ran delivered them anyway. The
  `leaky` instance shows two consequences: a delta landing on the restarted
  pump's empty snapshot (`patchesCompose`), and a `lookup` sent before the drop
  for a facade disposed during it, which reaches the host after the heal and
  leaves a watch nobody will ever exit (`noOrphanWatch`, `oneWatch`). A
  pre-partition `done` arriving after the re-lookup ends the facade while the
  host serves a fresh process to it. Fixed: memoryPair numbers its connections
  and drops a message sent on an earlier one (regression tests in
  `test/partition.test.ts`). Real WebSockets were never affected: a new
  connection is a new socket.
- Ruled out: a call sent while a closing socket drops it is pending until the
  close event, which rejects it, so none hangs (`callSettlesOnce` with
  `StartClosing`). Casts queued while disconnected follow the re-lookup on the
  same FIFO channel, so the host has the new watch before they arrive. A
  reconnect onto a process that changed or ended while the client was away
  converges through the full snapshot.
- By design, and now stated in `docs/PROTOCOL.md`: after a process-level raise
  the client does not look up again until the transport reconnects. The facade
  reads stale (`unwatchedReadsStale`), and casts sent to it meanwhile are
  dropped by the host.
