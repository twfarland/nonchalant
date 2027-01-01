// M4: one wire session. One client (connect), one host session (expose)
// serving one host process, and a transport that loses everything in flight
// when it drops. Each action is one thing the code does, taken atomically:
// the replay driver (packages/wire/test/model.test.ts) lets the real system
// settle between steps, so a step here is a step there.
//
// The host process is a log: each client cast `add` appends its id, a local
// add appends 0, and a `get` call answers the log's length. Every state
// change is observed at once by every watch (the real host conflates
// observations; patches between observed snapshots compose either way).
//
// Patches are abstract: Full(s) is a snapshot against nothing, Delta(base, s)
// is reconcile(base, s). A delta landing on a snapshot other than its base is
// recorded as badPatch rather than guessed at.
module wire {
  // ---------- parameters ----------

  /** The client's disconnected cast queue (CAST_QUEUE, 64 in code). */
  const Q: int
  const MAX_CASTS: int
  const MAX_CALLS: int
  /** Lookups the client makes over its life (a done or dispose frees the name for another). */
  const MAX_REFS: int
  /** Adds made by a host-local actor while the client may be away. */
  const MAX_LOCAL: int
  /** Transport drops (a closing socket counts once). */
  const MAX_DROPS: int
  /** Host process ends, by crash or by returning. */
  const MAX_ENDS: int
  /** Opens the client sees with no close before them (a bus host announcing). */
  const MAX_REOPENS: int
  /**
   * The transport before the fix: a partition does not empty the channels,
   * it only drops what is delivered while it lasts, so a drop healed before
   * delivery delivers pre-partition messages into the new connection.
   */
  const LEAKY: bool
  /**
   * The client answers a done that ends its live entry with exit. Without it,
   * a re-lookup sent on a reopen and still in flight behind the done leaves
   * the host watching a ref the client has forgotten.
   */
  const EXIT_ON_DONE: bool

  // ---------- types ----------

  type Log = List[int]
  type Snap = Absent | Has(Log)
  /** Closing: the socket is going down; the client still thinks it is open, and its sends are dropped. */
  type Link = Up | Closing | Down

  type CMsg =
    | Lookup(int)
    | CastM({ ref: int, id: int })
    | CallM({ ref: int, id: int })
    | Exit(int)

  type HMsg =
    | Full({ ref: int, s: Log })
    | Delta({ ref: int, base: Log, s: Log })
    | Reply({ ref: int, id: int, n: int })
    | CallRaise({ ref: int, id: int })
    | Raise(int)
    | Done(int)

  /** connect(): its `connected` flag and the one entry it holds (the newest lookup). */
  type Client = {
    connected: bool,
    ref: int,
    live: bool,
    value: Snap,
    stale: bool,
    pump: Snap,
    queue: Log,
    pending: Set[int],
    calls: int,
    casts: int,
  }

  /** expose() and the registry's one process. */
  type Host = {
    alive: bool,
    log: Log,
    gen: int,
    watches: int -> Log,
    local: int,
    ends: int,
  }

  type Net = { link: Link, c2h: List[CMsg], h2c: List[HMsg], drops: int, reopens: int }

  /** What no component reads: the record the invariants are stated over. */
  type Ghost = {
    received: Log,
    queuedAll: Log,
    resolved: int -> int,
    rejected: Set[int],
    answered: Set[int],
    badPatch: bool,
    doubleAnswer: bool,
    doubleSettle: bool,
  }

  var client: Client
  var host: Host
  var net: Net
  var ghost: Ghost

  // ---------- pure helpers ----------

  pure def enqueue(q: Log, id: int): Log =
    if (q.length() < Q) q.append(id) else q.slice(q.length() - Q + 1, q.length()).append(id)

  pure def lastN(l: Log, n: int): Log =
    if (l.length() <= n) l else l.slice(l.length() - n, l.length())

  pure def hRef(m: HMsg): int = match m {
    | Full(x) => x.ref
    | Delta(x) => x.ref
    | Reply(x) => x.ref
    | CallRaise(x) => x.ref
    | Raise(r) => r
    | Done(r) => r
  }

  /** A client send: a closing socket drops it. */
  pure def csend(link: Link, ch: List[CMsg], m: CMsg): List[CMsg] =
    if (link == Up) ch.append(m) else ch

  /** A host send: lost while the link is down. */
  pure def hsend(link: Link, ch: List[HMsg], m: HMsg): List[HMsg] =
    if (link == Down) ch else ch.append(m)

  pure def rejectAll(c: Client, g: Ghost): (Client, Ghost) =
    ({ ...c, pending: Set() },
     { ...g,
       rejected: g.rejected.union(c.pending),
       doubleSettle: g.doubleSettle or c.pending.exists(id => g.rejected.contains(id) or g.resolved.keys().contains(id)) })

  /** The pump crashes: readers keep the value and read stale; its restart starts from nothing. */
  pure def crashPump(c: Client): Client = { ...c, stale: true, pump: Absent }

  pure def applyYield(c: Client, s: Log): Client = { ...c, pump: Has(s), value: Has(s), stale: false }

  /** The client's transport close handler. */
  pure def clientClose(c: Client, g: Ghost): (Client, Ghost) = {
    val r = rejectAll({ ...c, connected: false }, g)
    (if (c.live) crashPump(r._1) else r._1, r._2)
  }

  /** The client's transport open handler: re-lookup, then the queued casts. */
  pure def clientOpen(c: Client, g: Ghost, link: Link, c2h: List[CMsg]): (Client, Ghost, List[CMsg]) =
    if (c.live)
      ({ ...c, connected: true, queue: [] },
       { ...g, queuedAll: [] },
       c.queue.foldl(csend(link, c2h, Lookup(c.ref)), (acc, id) => csend(link, acc, CastM({ ref: c.ref, id: id }))))
    else ({ ...c, connected: true }, g, c2h)

  /** One host message reaching connect(). */
  pure def clientRecv(c: Client, g: Ghost, m: HMsg): (Client, Ghost) =
    if (hRef(m) != c.ref or not(c.live)) (c, g)
    else match m {
      | Full(x) => (applyYield(c, x.s), g)
      | Delta(x) =>
        if (c.pump == Has(x.base)) (applyYield(c, x.s), g)
        else (crashPump(c), { ...g, badPatch: true })
      | Reply(x) =>
        if (c.pending.contains(x.id))
          ({ ...c, pending: c.pending.exclude(Set(x.id)) },
           { ...g,
             resolved: g.resolved.put(x.id, x.n),
             doubleSettle: g.doubleSettle or g.rejected.contains(x.id) or g.resolved.keys().contains(x.id) })
        else (c, g)
      | CallRaise(x) =>
        if (c.pending.contains(x.id))
          ({ ...c, pending: c.pending.exclude(Set(x.id)) },
           { ...g,
             rejected: g.rejected.union(Set(x.id)),
             doubleSettle: g.doubleSettle or g.rejected.contains(x.id) or g.resolved.keys().contains(x.id) })
        else (c, g)
      | Raise(_) => {
        val r = rejectAll(c, g)
        (crashPump(r._1), r._2)
      }
      | Done(_) => {
        val r = rejectAll(c, g)
        ({ ...r._1, live: false, queue: [] }, { ...r._2, queuedAll: [] })
      }
    }

  /** The process changes state: every watch sends a delta from what it last observed. */
  pure def change(h: Host, after: Log, link: Link, h2c: List[HMsg]): (Host, List[HMsg]) =
    ({ ...h, log: after, watches: h.watches.keys().mapBy(r => after) },
     h.watches.keys().fold(h2c, (acc, r) => hsend(link, acc, Delta({ ref: r, base: h.watches.get(r), s: after }))))

  /** The process ends: each watch reports `last` and is dropped. */
  pure def ending(h: Host, link: Link, h2c: List[HMsg], last: int => HMsg): (Host, List[HMsg]) =
    ({ ...h, alive: false, watches: Map(), ends: h.ends + 1 },
     h.watches.keys().fold(h2c, (acc, r) => hsend(link, acc, last(r))))

  pure def unwatch(h: Host, r: int): Host =
    { ...h, watches: h.watches.keys().exclude(Set(r)).mapBy(k => h.watches.get(k)) }

  /** One client message reaching expose(). */
  pure def hostRecv(h: Host, g: Ghost, link: Link, h2c: List[HMsg], m: CMsg): (Host, Ghost, List[HMsg]) =
    match m {
      | Lookup(r) => {
        // get-or-spawn: an ended process is forgotten, so this spawns afresh
        val p = if (h.alive) h else { ...h, alive: true, log: [], gen: h.gen + 1 }
        ({ ...p, watches: p.watches.put(r, p.log) }, g, hsend(link, h2c, Full({ ref: r, s: p.log })))
      }
      | CastM(x) =>
        if (h.watches.keys().contains(x.ref)) {
          val ch = change(h, h.log.append(x.id), link, h2c)
          (ch._1, { ...g, received: g.received.append(x.id) }, ch._2)
        } else (h, g, h2c)
      | CallM(x) => {
        val g2 = { ...g, answered: g.answered.union(Set(x.id)), doubleAnswer: g.doubleAnswer or g.answered.contains(x.id) }
        if (h.watches.keys().contains(x.ref)) (h, g2, hsend(link, h2c, Reply({ ref: x.ref, id: x.id, n: h.log.length() })))
        else (h, g2, hsend(link, h2c, CallRaise({ ref: x.ref, id: x.id })))
      }
      | Exit(r) => (unwatch(h, r), g, h2c)
    }

  // ---------- init ----------

  action init = all {
    client' = {
      connected: false, ref: 0, live: false, value: Absent, stale: false, pump: Absent,
      queue: [], pending: Set(), calls: 0, casts: 0,
    },
    host' = { alive: false, log: [], gen: 0, watches: Map(), local: 0, ends: 0 },
    net' = { link: Down, c2h: [], h2c: [], drops: 0, reopens: 0 },
    ghost' = {
      received: [], queuedAll: [], resolved: Map(), rejected: Set(), answered: Set(),
      badPatch: false, doubleAnswer: false, doubleSettle: false,
    },
  }

  // ---------- the client's user ----------

  /** conn.lookup(name) when no live facade holds it: a new ref; sent now if connected, else on open. */
  action ClientLookup = all {
    not(client.live),
    client.ref < MAX_REFS,
    val r = client.ref + 1
    all {
      client' = { ...client, ref: r, live: true, value: Absent, stale: false, pump: Absent, queue: [] },
      net' = if (client.connected) { ...net, c2h: csend(net.link, net.c2h, Lookup(r)) } else net,
      ghost' = { ...ghost, queuedAll: [] },
      host' = host,
    },
  }

  /** facade.cast: sent if connected (a closing socket drops it), queued drop-oldest if not. */
  action ClientCast = all {
    client.live,
    client.casts < MAX_CASTS,
    val id = client.casts + 1
    if (client.connected) all {
      client' = { ...client, casts: id },
      net' = { ...net, c2h: csend(net.link, net.c2h, CastM({ ref: client.ref, id: id })) },
      ghost' = ghost,
      host' = host,
    } else all {
      client' = { ...client, casts: id, queue: enqueue(client.queue, id) },
      ghost' = { ...ghost, queuedAll: ghost.queuedAll.append(id) },
      net' = net,
      host' = host,
    },
  }

  /** facade.call: pending and sent if connected; rejected at once if not. */
  action ClientCall = all {
    client.live,
    client.calls < MAX_CALLS,
    val id = client.calls + 1
    if (client.connected) all {
      client' = { ...client, calls: id, pending: client.pending.union(Set(id)) },
      net' = { ...net, c2h: csend(net.link, net.c2h, CallM({ ref: client.ref, id: id })) },
      ghost' = ghost,
      host' = host,
    } else all {
      client' = { ...client, calls: id },
      ghost' = { ...ghost, rejected: ghost.rejected.union(Set(id)) },
      net' = net,
      host' = host,
    },
  }

  /** facade[Symbol.dispose]: exit if connected; pending calls reject; the facade reads stale. */
  action ClientDispose = all {
    client.live,
    val r = rejectAll(client, ghost)
    all {
      client' = { ...r._1, live: false, stale: true, queue: [] },
      ghost' = { ...r._2, queuedAll: [] },
      net' = if (client.connected) { ...net, c2h: csend(net.link, net.c2h, Exit(client.ref)) } else net,
      host' = host,
    },
  }

  // ---------- the host's own actors ----------

  action HostAdd = all {
    host.alive,
    host.local < MAX_LOCAL,
    val ch = change({ ...host, local: host.local + 1 }, host.log.append(0), net.link, net.h2c)
    all { host' = ch._1, net' = { ...net, h2c: ch._2 }, client' = client, ghost' = ghost },
  }

  /** The process throws: each watch raises without an id. */
  action HostCrash = all {
    host.alive,
    host.ends < MAX_ENDS,
    val e = ending(host, net.link, net.h2c, r => Raise(r))
    all { host' = e._1, net' = { ...net, h2c: e._2 }, client' = client, ghost' = ghost },
  }

  /** The process returns: each watch sends done. */
  action HostStop = all {
    host.alive,
    host.ends < MAX_ENDS,
    val e = ending(host, net.link, net.h2c, r => Done(r))
    all { host' = e._1, net' = { ...net, h2c: e._2 }, client' = client, ghost' = ghost },
  }

  // ---------- the transport ----------

  action DeliverToHost = all {
    net.link != Down,
    net.c2h.length() > 0,
    val res = hostRecv(host, ghost, net.link, net.h2c, net.c2h.head())
    all {
      host' = res._1,
      ghost' = res._2,
      net' = { ...net, c2h: net.c2h.tail(), h2c: res._3 },
      client' = client,
    },
  }

  /** A done that ends the live entry is answered with exit while connected: a re-lookup may be in flight behind it. */
  action DeliverToClient = all {
    net.link != Down,
    net.h2c.length() > 0,
    val m = net.h2c.head()
    val ends = EXIT_ON_DONE and client.live and client.connected and (match m { | Done(r) => r == client.ref | _ => false })
    val res = clientRecv(client, ghost, m)
    all {
      client' = res._1,
      ghost' = res._2,
      net' = { ...net, h2c: net.h2c.tail(), c2h: if (ends) csend(net.link, net.c2h, Exit(client.ref)) else net.c2h },
      host' = host,
    },
  }

  /** The socket starts closing: neither end has seen close yet, and the client's sends are dropped. */
  action StartClosing = all {
    net.link == Up,
    net.drops < MAX_DROPS,
    net' = { ...net, link: Closing },
    client' = client,
    host' = host,
    ghost' = ghost,
  }

  /** The link drops: both ends see close; what is in flight is lost (unless LEAKY). */
  action Disconnect = all {
    net.link == Closing or (net.link == Up and net.drops < MAX_DROPS),
    val cc = clientClose(client, ghost)
    all {
      client' = cc._1,
      ghost' = cc._2,
      host' = { ...host, watches: Map() },
      net' =
        if (LEAKY) { ...net, link: Down, drops: net.drops + 1 }
        else { ...net, link: Down, c2h: [], h2c: [], drops: net.drops + 1 },
    },
  }

  /** The link heals (or first opens): both ends see open; the client re-looks-up and flushes its queue. */
  action Reconnect = all {
    net.link == Down,
    val co = clientOpen(client, ghost, Up, net.c2h)
    all { client' = co._1, ghost' = co._2, net' = { ...net, link: Up, c2h: co._3 }, host' = host },
  }

  /**
   * The client sees open while it is connected (a bus host that restarted
   * and announced): its pending calls reject, and the live entry looks up
   * again on the same ref. Its pump keeps its snapshot; nothing is dropped.
   */
  action Reopen = all {
    net.link == Up,
    client.connected,
    net.reopens < MAX_REOPENS,
    val r = rejectAll(client, ghost)
    all {
      client' = r._1,
      ghost' = r._2,
      net' = { ...net, reopens: net.reopens + 1, c2h: if (client.live) csend(net.link, net.c2h, Lookup(client.ref)) else net.c2h },
      host' = host,
    },
  }

  /** LEAKY only: a message delivered while the link is down is lost. */
  action LoseToHost = all {
    LEAKY,
    net.link == Down,
    net.c2h.length() > 0,
    net' = { ...net, c2h: net.c2h.tail() },
    client' = client,
    host' = host,
    ghost' = ghost,
  }

  action LoseToClient = all {
    LEAKY,
    net.link == Down,
    net.h2c.length() > 0,
    net' = { ...net, h2c: net.h2c.tail() },
    client' = client,
    host' = host,
    ghost' = ghost,
  }

  /** Nothing in flight and nothing half-closed: the run may rest here. */
  action Idle = all {
    settled,
    client' = client,
    host' = host,
    net' = net,
    ghost' = ghost,
  }

  action step = any {
    ClientLookup,
    ClientCast,
    ClientCall,
    ClientDispose,
    HostAdd,
    HostCrash,
    HostStop,
    DeliverToHost,
    DeliverToClient,
    StartClosing,
    Disconnect,
    Reconnect,
    Reopen,
    LoseToHost,
    LoseToClient,
    Idle,
  }

  // ---------- invariants ----------

  /** Nothing in flight and no socket half-closed. */
  val settled = net.c2h.length() == 0 and net.h2c.length() == 0 and net.link != Closing

  /** Settled, with the link up. */
  val quiet = settled and net.link == Up

  val watched = host.watches.keys().contains(client.ref)

  /** Every call id is pending, resolved, or rejected: exactly one, once; none is pending once settled. */
  val callSettlesOnce = and {
    not(ghost.doubleSettle),
    ghost.resolved.keys().intersect(ghost.rejected) == Set(),
    client.pending.intersect(ghost.rejected.union(ghost.resolved.keys())) == Set(),
    1.to(client.calls).forall(id => client.pending.contains(id) or ghost.rejected.contains(id) or ghost.resolved.keys().contains(id)),
    settled implies client.pending == Set(),
  }

  /** The casts the host receives are a subsequence of those sent: in order, never duplicated. */
  val castsInOrder = ghost.received.indices().forall(i => and {
    ghost.received[i] >= 1,
    ghost.received[i] <= client.casts,
    i == 0 or ghost.received[i - 1] < ghost.received[i],
  })

  /** The queue holds at most Q casts, and they are the newest Q queued since the last flush. */
  val queueBounded = client.queue.length() <= Q and client.queue == lastN(ghost.queuedAll, Q)

  /** Quiet, and the host watches the live facade's ref: it holds exactly the host state and is fresh. */
  val convergence = (quiet and client.live and watched) implies (client.value == Has(host.log) and not(client.stale))

  /** As literally asked: disconnected implies every live facade reads stale. Fails (see README). */
  val staleWhileOutLiteral = (not(client.connected) and client.live) implies client.stale

  /** Disconnected: no live facade presents a value as fresh (it is stale, or has no value yet). */
  val staleWhileOut = (not(client.connected) and client.live) implies (client.stale or client.value == Absent)

  /** Quiet and live but unwatched (the process crashed): the facade reads stale. */
  val unwatchedReadsStale = (quiet and client.live and not(watched)) implies client.stale

  /** Patches compose: every delta lands on the snapshot it was computed against. */
  val patchesCompose = not(ghost.badPatch)

  /** One reply per call id. */
  val oneAnswerPerCall = not(ghost.doubleAnswer)

  /** Once quiet, the host watches nothing the client does not hold live. */
  val noOrphanWatch = quiet implies host.watches.keys().subseteq(if (client.live) Set(client.ref) else Set())

  /** One client holds at most one watch on the host at a time. */
  val oneWatch = host.watches.keys().size() <= 1

  // ---------- witnesses: states the runs should reach ----------

  val callResolved = ghost.resolved.keys().size() > 0
  val queueOverflowed = ghost.queuedAll.length() > Q
  val convergedAfterDrop = net.drops > 0 and quiet and client.live and watched and host.log.length() > 0
  val reconnectedOntoNewProcess = net.drops > 0 and host.gen > 1 and quiet and client.live and watched
  val crashedWhileWatched = quiet and client.live and not(watched) and client.value != Absent
  val convergedAfterReopen = net.reopens > 0 and quiet and client.live and watched and ghost.rejected.size() > 0

  val safety = and {
    callSettlesOnce,
    castsInOrder,
    queueBounded,
    convergence,
    staleWhileOut,
    unwatchedReadsStale,
    patchesCompose,
    oneAnswerPerCall,
    noOrphanWatch,
    oneWatch,
  }
}

// The instance the simulator, Apalache, and the committed traces use.
module small {
  import wire(Q = 2, MAX_CASTS = 3, MAX_CALLS = 2, MAX_REFS = 2, MAX_LOCAL = 1, MAX_DROPS = 2, MAX_ENDS = 1, MAX_REOPENS = 1, LEAKY = false, EXIT_ON_DONE = true).*
}

// The pre-fix memoryPair: in-flight messages survive a partition healed before they land.
module leaky {
  import wire(Q = 2, MAX_CASTS = 3, MAX_CALLS = 2, MAX_REFS = 2, MAX_LOCAL = 1, MAX_DROPS = 2, MAX_ENDS = 1, MAX_REOPENS = 1, LEAKY = true, EXIT_ON_DONE = true).*
}

// The client before it exited on done: a reopen's re-lookup behind a done orphans a watch.
module orphaning {
  import wire(Q = 2, MAX_CASTS = 3, MAX_CALLS = 2, MAX_REFS = 2, MAX_LOCAL = 1, MAX_DROPS = 2, MAX_ENDS = 1, MAX_REOPENS = 1, LEAKY = false, EXIT_ON_DONE = false).*
}
