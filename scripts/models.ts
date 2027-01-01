// Checks the Quint models: the durable journal and its transactional steps
// (packages/durable/spec) and the wire session (packages/wire/spec/quint). `simulate` runs Quint's random
// simulator over every model; `verify` runs Apalache's bounded model checker,
// which is slower and runs nightly. `--samples n` scales the simulator; the
// default of 5000 samples is sized for a CI run on every change. A `broken`
// check is the model of a bug already fixed, which must still be caught: it
// keeps an invariant from passing by saying nothing.
//
//   node scripts/models.ts simulate [--samples n] [--only name]
//   node scripts/models.ts verify [--only name]

import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

interface Check {
  name: string
  file: string
  main: string
  init?: string
  step?: string
  invariant: string
  /** Simulator trace length. */
  steps: number
  /** Apalache bound, chosen to finish in a few minutes; 0 skips verify. */
  depth: number
  /** The invariant must be violated. */
  broken?: true
}

const CHECKS: Check[] = [
  { name: 'durable', file: 'packages/durable/spec/durable_runs.qnt', main: 'fixed', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 5 },
  { name: 'durable-liveness', file: 'packages/durable/spec/durable_runs.qnt', main: 'fixed', invariant: 'all_', steps: 100, depth: 0 },
  { name: 'durable-tx', file: 'packages/durable/spec/durable_tx.qnt', main: 'durable_tx', init: 'initFixed', step: 'faultyStepTx', invariant: 'txSafety', steps: 40, depth: 5 },
  { name: 'durable-tx-liveness', file: 'packages/durable/spec/durable_tx.qnt', main: 'durable_tx', init: 'initFixed', step: 'stepAll', invariant: 'txAll', steps: 100, depth: 0 },
  { name: 'wire', file: 'packages/wire/spec/quint/wire.qnt', main: 'small', invariant: 'safety', steps: 40, depth: 6 },
  { name: 'durable-double-reply', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyDoubleReply', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-latest-strands', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyLatestStrands', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-fenced-crash', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyFencedCrash', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-evict-mid-append', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyEvictMidAppend', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-silent-fence', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggySilentFence', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-no-reclaim', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyNoReclaim', step: 'faultyStep', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'durable-latest-skips-started', file: 'packages/durable/spec/durable_bugs.qnt', main: 'buggyLatestSkipsStarted', invariant: 'safety', steps: 60, depth: 0, broken: true },
  { name: 'durable-plain-local-write', file: 'packages/durable/spec/durable_tx.qnt', main: 'durable_tx', init: 'initPlain', step: 'faultyStepTx', invariant: 'localExactlyOnce', steps: 30, depth: 0, broken: true },
  { name: 'durable-cast-notify', file: 'packages/durable/spec/durable_tx.qnt', main: 'durable_tx', init: 'initCastNotify', step: 'faultyStepTx', invariant: 'notifiedOnce', steps: 30, depth: 0, broken: true },
  { name: 'durable-send-inside', file: 'packages/durable/spec/durable_tx.qnt', main: 'durable_tx', init: 'initSendInside', step: 'faultyStepTx', invariant: 'notifiedAfterCommit', steps: 30, depth: 0, broken: true },
  { name: 'wire-leaky', file: 'packages/wire/spec/quint/wire.qnt', main: 'leaky', invariant: 'safety', steps: 40, depth: 0, broken: true },
  { name: 'wire-orphaning', file: 'packages/wire/spec/quint/wire.qnt', main: 'orphaning', invariant: 'safety', steps: 40, depth: 0, broken: true },
]

const [mode, ...rest] = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(`--${name}`)
  return i < 0 ? undefined : rest[i + 1]
}
const samples = Number(flag('samples') ?? 5000)
const only = flag('only')

if (mode !== 'simulate' && mode !== 'verify') {
  console.error('usage: models.ts simulate|verify [--samples n] [--only name]')
  process.exit(2)
}

let failed = 0
for (const c of CHECKS) {
  if (only !== undefined && c.name !== only) continue
  if (mode === 'verify' && c.depth === 0) continue
  const common = [c.file, `--main=${c.main}`, `--invariant=${c.invariant}`, ...(c.init === undefined ? [] : [`--init=${c.init}`]), ...(c.step === undefined ? [] : [`--step=${c.step}`])]
  const args = mode === 'simulate'
    ? ['run', ...common, `--max-samples=${samples}`, `--max-steps=${c.steps}`]
    : ['verify', ...common, `--max-steps=${c.depth}`]
  // a fixed seed, so a broken model's counterexample is found the same way every run
  if (c.broken) args.push('--seed=1')
  const started = Date.now()
  console.log(`\n== ${c.name}: quint ${args.join(' ')}`)
  const run = ['--experimental-strip-types', '--no-warnings', resolve(root, 'scripts/quint.ts'), ...args]
  // a broken model passes only by a violation: a parse or type error must not count
  const { status, stdout } = c.broken
    ? spawnSync(process.execPath, run, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    : spawnSync(process.execPath, run, { cwd: root, stdio: 'inherit' })
  const ok = c.broken ? status !== 0 && String(stdout).includes('[violation]') : status === 0
  const what = c.broken ? (ok ? 'counterexample found' : 'NOT CAUGHT') : ok ? 'ok' : 'FAILED'
  console.log(`== ${c.name}: ${what} in ${((Date.now() - started) / 1000).toFixed(0)}s`)
  if (!ok) failed++
}
process.exit(failed === 0 ? 0 : 1)
