# Error handling

This page walks through what can fail, how each failure shows up, and what to
do about it. The same three rules hold everywhere:

- A failure never takes down more than the process or region it happened in.
- The last good value stays readable.
- Whatever was waiting on an answer is told.

That is what lets a page keep working while one part of it is broken, and it
means a failure is something a view can show, like any other state.

## Processes

A process fails when its generator throws. From the outside, a crash looks
like this:

| read | after a crash |
|---|---|
| `p()` | the last value it yielded, unchanged |
| `p.stale` | `true` |
| `p.error` | the thrown value |
| `p.pending` | `false` (or `true` while a restart is under way) |
| pending or queued `p.call(...)` | rejects with the thrown value |
| later `p.call(...)` | rejects at once: `nonchalant: call on crashed process` |

The reads are tracked, so a view can show a failure the way it shows anything
else:

<!-- ts-prelude
import type { Process } from '@nonchalant/core'
import { div, p as para } from '@nonchalant/dom/tags'
declare const results: Process<string[]>
-->
```ts
div({},
  para({ hidden: () => !results.stale }, 'showing the last good results'),
  para({}, () => (results.error === undefined ? '' : String(results.error))))
```

**Restarting.** `restart: 'on-crash'` runs the generator again from its
original arguments after a throw, up to `maxRestarts` times (default 3;
`Infinity` is allowed). Readers see `stale` until the restarted instance
yields. Once the budget is spent, the crash is terminal.

What carries over is chosen so nobody is told two different things. Queued
casts survive into the new instance and are handled there. Every call that
was waiting, whether the crashed instance had taken it or it was still
queued, rejects with the thrown value and is removed from the mailbox. A
caller that was told "failed" is therefore never also served by the restarted
instance. Children the crashed instance spawned are disposed with it.

**Throwing on purpose.** Because a crash rejects the pending call, throwing is
a legitimate way to answer one with an error. When the process should survive
the failure, reply with a value that says so instead (`{ ok: false, reason }`)
and keep the loop running, as `examples/form` does.

**Other rejections.** A call also rejects when:

| cause | rejection |
|---|---|
| the process returned | `nonchalant: process ended` |
| the process was disposed | `nonchalant: process disposed` |
| a bounded mailbox dropped the queued call | `nonchalant: call dropped — mailbox overflow or process ended` |
| the call was made after it ended | `nonchalant: call on done process` / `on disposed process` |

**Errors thrown synchronously.** Some misuse throws right where it happens,
instead of crashing anything: `spawn` with an invalid `mailbox` or
`maxRestarts`, `define` with an invalid `evict`, `registry` with a
`maxEntries` that isn't positive, `lookup` of a name the schema doesn't have,
and reading a `derive` that was disposed before it ever produced a value.

**Observing crashes.** By default a crash is visible only on the handle and in
the calls it rejects, and nothing is logged. `onProcessError` routes every
crash to one handler, including those a restart recovers from, which the
handle alone would hide once the restarted instance yields:

<!-- ts-prelude
declare const report: (error: unknown, context: { process: string }) => void
-->
```ts
import { onProcessError } from '@nonchalant/core'

const stop = onProcessError((error, name) => {
  report(error, { process: name })   // name is the generator function's name
})
stop()                               // removes this handler
```

The handler runs a microtask after the crash, so a handler that throws
surfaces as an unhandled rejection rather than disturbing the process. There
is one handler at a time, and installing another replaces it.

Processes spawned with `quiet: true` are skipped. Remote refs from `connect`
are quiet, so a flaky network marks them `stale` without flooding the
handler.

## Derives and effects

A `derive` whose function throws rethrows on read and exposes the error as
`d.error`. Its previous value is kept internally, and the next successful
recompute clears the error. Iterating a failing derive throws from `next()`.

An `effect` that throws on its first run is stopped, and the error is thrown
from `effect()` itself. One that throws on a later run is reported from the
flush that ran it: `flush()` runs every queued effect, then rethrows the first
error. The automatic flush runs on a microtask, so there an effect error
surfaces as an uncaught exception. Catch inside the effect when a failure is
expected.

## Rendering

A binding that throws, or a promise in a slot that rejects, is contained to
its own region. The region keeps its previous content, and the rest of the
page keeps updating. The failure is reported to `console.error` unless you
route it:

```ts
import { onRenderError } from '@nonchalant/dom'

const restore = onRenderError((what, error) => {
  console.warn(`render failed: ${what}`, error)   // or send it to your error reporting
})
restore()                                          // back to the previous handler
```

A view process that crashes is a process crash, so its region keeps the last
tree it yielded.

## The wire

A remote process has the same face as a local one, and it fails the same
way. Every remote failure arrives as a `WireError`, whose `detail` is the JSON
the host sent (at least `{ message }`; the host never sends stacks).

| what happened | `p.stale` / `p.error` | pending calls |
|---|---|---|
| the remote process crashed | `true` / `WireError` | reject with the host's error |
| the host rejected one call | unchanged | that call rejects with the host's error |
| the remote process ended | unchanged | reject: `process ended` |
| the connection dropped | `true` / `WireError('transport disconnected')` | reject: `transport disconnected` |
| the facade was disposed | `true` | reject: `process disposed` |
| lookup of a name not in the host's schema | `true` / `WireError` | reject |
| lookup past the host's watch cap | `true` / `WireError('watch limit reached')` | reject |
| lookup past the host's rate limit | `true` / `WireError('lookup rate exceeded')`, marked `retry: true`; the client looks it up again after a backoff (`lookupRetry`) | reject |
| lookup past the host's rate limit across all connections | `true` / `WireError('host lookup rate exceeded')` | reject |
| lookup with a different protocol revision | `true` / `WireError('protocol mismatch: host speaks 3, lookup carried …')` | reject |
| a call whose message is not an object with a string `type` | unchanged | that call rejects: `invalid message: expected an object with a string type` |
| a call the gateway's `admit` refused (returned `undefined` or threw) | unchanged | that call rejects: `message refused` |
| a call on a ref the host is not watching | unchanged | that call rejects: `no such process` |
| a call to a process that accepts no calls | unchanged | that call rejects: `not callable` |
| a call whose type the gateway's `calls` does not list for that name | unchanged | that call rejects: `message refused: not a call` |
| a call past the session's `maxCalls`, or past its `messageRate` | unchanged | that call rejects with the host's error |
| a call unanswered past the session's `callTimeout` | unchanged | that call rejects: `call timed out` |
| a reply the host cannot encode as JSON (a BigInt, a cycle) | unchanged | that call rejects with the encoding error |
| the transport reopened without closing first (a BroadcastChannel host announcing again) | unchanged | reject: `transport reopened` |

**A dropped connection is not terminal.** On reconnect, the client looks every
live process up again, receives its full state, and diffs it against the value
it kept. Readers of unchanged paths never wake, and `stale` clears.

A call is not retried across a disconnect, because the host may or may not
have run it. A caller that needs at-least-once delivery retries itself, and
one that needs exactly-once calls a durable process with a call id.

**Casts have nowhere to report to.** A cast that fails the same checks
(malformed, refused by `admit`, or sent to an unknown ref) is dropped without
a reply. Casts made while disconnected aren't lost, though: the client queues
the newest 64 per ref and sends them right after the re-lookup.

**Replies are not ordered against yields.** After `await p.call(...)`, the
value `p()` may not yet show that call's effect, so return what the caller
needs in the reply.

## Durable processes

`durable(proc)` doesn't hide crashes; it turns them into redeliveries. Each
case below says what happens and why it is safe:

- **The process throws while handling a message.** It crashes like any other
  process. Nothing was committed for that message, so on the next activation
  (a restart, or the next lookup after eviction) the message is delivered
  again, and the `step` effects it had completed are answered from the
  journal. Use `restart: 'on-crash'` on the definition to reactivate at once.
- **The store rejects a write.** A failed `append` crashes the process the
  next time it asks for a message, since handling a message that was never
  recorded is the one thing durability can't survive. A failed `commit` or
  `putStep` crashes it where it happens. Either way the journal still says
  where to resume, and casts the process took but couldn't journal go back to
  its mailbox for the restarted instance.
- **Steps run in a different order on replay.** `step` throws
  `nonchalant/durable: step order drifted in '<key>' #<seq>: step <n> was 'a', now 'b'`.
  The order of steps within a message must not depend on anything
  unrecorded, so put the non-deterministic input inside a `step`.
- **A retried call.** A call carries a `callId`. If the process already
  answered that id, the retry gets the recorded answer and nothing runs again.
  A call without a string `callId` is refused before it is journaled: it
  rejects with `nonchalant/durable: a call needs a callId`.
- **A message that crashes every time.** With `maxAttempts: n`, each crash
  while handling a message is recorded against it in the step journal (store
  failures and a host dying outright don't count). On the `n`th crash the
  message is committed as a dead letter: the state rolls back to what it was
  before the message, the cursor steps past it, `onPoison(key, dead)` is
  called with the message and the last error, and the crash still happens, so
  the next activation starts on the following message. A dead-lettered call's
  caller rejects with the handler's error, even if the handler replied before
  it threw, because nothing recorded that answer. Without `maxAttempts`, a
  poison message is redelivered on every activation.
  `memoryStore().dead(key)` lists a key's dead letters.
- **A call `latest()` passed over.** Skipping queued messages acknowledges
  them, so the caller of a skipped call rejects with
  `nonchalant/durable: call dropped — latest() passed over it` once the commit
  lands. A retry under the same id is handled.
- **Two activations of one key.** Each `load` raises the key's epoch, and
  every write carries the epoch its activation loaded. A write from an older
  activation rejects with `Fenced` and changes nothing. The durable process
  that meets it ends quietly rather than crashing, and leaves the key to the
  newer activation, so callers still attached to the old one see a finished
  process. A call the fence refused rejects, and can be retried under its
  `callId`. The one exception is an instance the fence kept casts from: it
  claims the key back to journal them, up to `maxReclaims` times, and past
  that hands each to `onLost` ([Processes on the server](server.md#several-hosts-one-key)).
- **Disposed partway through a message.** A `sleep` in progress ends by
  rejecting with the signal's reason, and a `step` that hasn't started yet
  refuses to run, so a disposed process never goes on to perform the effects
  after its sleep. Nothing is committed for the message, and it is
  redelivered on the next activation. Disposal doesn't count as an attempt.
- **A scheduler's `wake` or `due` throws.** The error goes to `onError`
  (default `console.error`) and the pass goes on. A key whose wake failed
  comes due again once its lease runs out, and a failed `due` is retried on
  the next pass.
- **A scheduler configured out of range.** `scheduler({ limit })` below 1
  throws `nonchalant/durable: scheduler limit must be at least 1` at once: a
  pass that fetches exactly `limit` keys fetches again, so a limit below 1
  would never finish. A `lease` that isn't a positive finite duration throws
  likewise. A pass stops once a fetch brings no key it hasn't already woken.
- **A snapshot from another version.** A key committed under a different
  `version` is passed through `migrate(old, from)` on load. With no
  `migrate`, the process crashes on activation with
  `nonchalant/durable: no migrate for '<key>' from version <from> to <to>`,
  before any message is handled.

## Hosting

`serve` refuses a bad connection before any process sees it. A failed
`authorize` or origin check rejects the upgrade, and a `scope` that throws
rejects it with a 500.

Once connected, a message larger than `maxPayloadBytes` closes the socket with
code 1009, a missed heartbeat terminates it, and so does more than
`maxBufferedBytes` of output queued for a client that has stopped reading. On
the client, all of these look like a dropped connection. [Hosting safely](hosting.md) covers which limits to set.
