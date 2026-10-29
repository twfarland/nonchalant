// The module a run of durable.qnt picks with --main for the code as it is (the
// buggy* modules are in durable_bugs.qnt). It lives apart from
// the model so that a file importing it (durable_tx.qnt) loads only the
// model: Quint hands Apalache every module of an imported file, and these
// instances would carry it past Apalache's request size.

// ---------- the code as it is ----------

module fixed {
  import durable(BUGS = Set("none")).* from "./durable"
}
