// The code as it was, one bug at a time: each module reproduces one
// counterexample the model found (README.md). Apart from durable_runs.qnt,
// because Apalache takes the whole file a run names, and these instances
// would carry `fixed` past its request size.

module buggyDoubleReply {
  import durable(BUGS = Set("doubleReply")).* from "./durable"
}

module buggyDeadRelease {
  import durable(BUGS = Set("deadRelease")).* from "./durable"
}

module buggyLatestStrands {
  import durable(BUGS = Set("latestStrands")).* from "./durable"
}

module buggyFencedCrash {
  import durable(BUGS = Set("fencedCrash")).* from "./durable"
}

module buggyLatestSkipsStarted {
  import durable(BUGS = Set("latestSkipsStarted")).* from "./durable"
}

module buggyEvictMidAppend {
  import durable(BUGS = Set("evictMidAppend")).* from "./durable"
}

module buggySilentFence {
  import durable(BUGS = Set("silentFence")).* from "./durable"
}

module buggyNoReclaim {
  import durable(BUGS = Set("noReclaim")).* from "./durable"
}
