// Regenerates spec/traces/: runs the models' simulators at fixed seeds, reads
// the ITF traces they write, and keeps only what the replay driver
// (test/model.test.ts) compares, each component written only on the steps
// that change it. Committed, so `pnpm test` needs neither Quint nor Java.
// The `tx-` files come from durable_tx.qnt (M2), whose step 0 is a local write.
//
//   node --experimental-strip-types --no-warnings packages/durable/spec/traces.ts

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTrace, type Step, type Value } from '../../../test/itf.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')
const quint = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'quint.CMD' : 'quint')

const M1 = { file: 'durable_runs.qnt', main: 'fixed', init: 'init', invariant: 'all_' }
const M2 = { file: 'durable_tx.qnt', main: 'durable_tx', init: 'initFixed', invariant: 'txAll' }

/** Each batch: a model, a seed, which step relation, how many traces, how long. */
const BATCHES = [
  { ...M1, name: 'drain', step: 'step', seeds: [0x5eed01, 0x5eed02, 0x5eed03, 0x5eed04, 0x5eed05], traces: 8, steps: 60 },
  { ...M1, name: 'faults', step: 'faultyStep', seeds: [0xfa0101, 0xfa0102, 0xfa0103, 0xfa0104], traces: 8, steps: 28 },
  { ...M2, name: 'tx-drain', step: 'stepAll', seeds: [0x7d0101, 0x7d0102, 0x7d0103], traces: 8, steps: 60 },
  { ...M2, name: 'tx-faults', step: 'faultyStepTx', seeds: [0x7f0101, 0x7f0102, 0x7f0103], traces: 8, steps: 28 },
] as const

// ---------- projection ----------

type Rec = Record<string, Value>

const strip = (state: Record<string, Value>): Record<string, Value> =>
  Object.fromEntries(Object.entries(state).map(([k, v]) => [k.split('::').pop()!, v]))

const sortPairs = (v: Value): number[][] => (v as number[][]).map((p) => [...p]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)

/** The observable parts of one model state, as plain JSON. */
export function project(raw: Record<string, Value>): Record<string, unknown> {
  const s = strip(raw)
  const store = s['store'] as Rec
  const acts = s['acts'] as Map<string, Rec>
  const world = s['world'] as Rec
  const ghost = s['ghost'] as Rec
  const msgOf = store['msgOf'] as Map<number, number>
  const act = (a: Rec) => ({
    live: a['live'], id: a['id'], epoch: a['epoch'], handling: a['handling'], stage: a['stage'], idx: a['idx'],
    inflight: a['inflight'], replies: a['replies'], outcome: a['outcome'], newest: a['newest'], broken: a['broken'],
    accepted: (a['accepted'] as number[]).length, rescued: (a['rescued'] as number[]).length, queued: (a['lo'] as number) <= (a['hi'] as number),
  })
  const tx = s['tx'] as Rec | undefined
  const counts = (m: Value): number[][] => [...(m as Map<Value, number>)].filter(([, n]) => n > 0)
    .map(([k, n]) => [...(Array.isArray(k) ? (k as number[]) : [k as number]), n]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)
  return {
    ...(tx === undefined ? {} : {
      tx: { writes: counts(tx['localWrites']!), journaled: counts(tx['rxJournaled']!), answered: [...(tx['rxAnswered'] as number[])].sort() },
    }),
    store: {
      epoch: store['epoch'], appended: store['appended'], cursor: store['cursor'], snapshot: store['snapshot'],
      msgs: Array.from({ length: store['appended'] as number }, (_, i) => msgOf.get(i + 1)),
      steps: sortPairs(store['steps']!), answer: store['answer'], dead: [...(store['dead'] as number[])].sort(), wake: store['wake'],
    },
    h1: act(acts.get('h1')!),
    h2: act(acts.get('h2')!),
    calls: [...(world['calls'] as Map<number, Rec>)].sort(([a], [b]) => a - b).map(([, c]) => c),
    runs: [...(ghost['runs'] as Map<Value, number>)].filter(([, n]) => n > 0).map(([k, n]) => [...(k as number[]), n]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!),
    reported: ghost['reported'],
    now: s['now'],
    drainFor: s['drainFor'],
  }
}

/** Steps as { a, p, ...changed components }; the first carries everything. */
export function compact(steps: Step[]): Record<string, unknown>[] {
  let prev: Record<string, string> = {}
  const out = steps.map((step) => {
    const proj = project(step.state)
    const picks = Object.fromEntries(Object.entries(step.picks).filter(([, v]) => v !== undefined))
    const row: Record<string, unknown> = { a: step.action, p: picks }
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(proj)) {
      next[k] = JSON.stringify(v)
      if (next[k] !== prev[k]) row[k] = v
    }
    prev = next
    return row
  })
  // a drained run ticks on with nothing to do: stop at its first idle tick
  let end = out.length
  while (end > 1 && out[end - 1]!['a'] === 'tick' && Object.keys(out[end - 1]!).every((k) => k === 'a' || k === 'p' || k === 'now' || k === 'drainFor') && (out[end - 2]!['a'] === 'tick')) end--
  return out.slice(0, end)
}

// ---------- the run ----------

function main(): void {
  const outDir = join(here, 'traces')
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir)
  let total = 0
  const seen = new Set<string>()
  for (const batch of BATCHES) {
    for (const seed of batch.seeds) {
      const tmp = mkdtempSync(join(tmpdir(), 'durable-traces-'))
      const args = [
        'run', `--main=${batch.main}`, `--init=${batch.init}`, `--step=${batch.step}`, `--invariant=${batch.invariant}`, '--mbt',
        `--seed=${seed}`, `--max-samples=${batch.traces}`, `--n-traces=${batch.traces}`, `--max-steps=${batch.steps}`,
        `--out-itf=${join(tmp, 't_{seq}.itf.json')}`, join(here, batch.file),
      ]
      const run = spawnSync(quint, args, { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' })
      if (run.status !== 0) throw new Error(`quint run failed for ${batch.name} seed ${seed}`)
      // a trace that does next to nothing, or one another seed already wrote, is not worth its bytes
      const traces = readdirSync(tmp).sort().map((f) => compact(readTrace(join(tmp, f))))
        .filter((t) => t.length >= 8 && !seen.has(JSON.stringify(t)) && (seen.add(JSON.stringify(t)), true))
      writeFileSync(join(outDir, `${batch.name}-${seed.toString(16)}.json`), JSON.stringify({ seed, step: batch.step, traces }) + '\n')
      total += traces.length
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  console.log(`wrote ${total} traces to ${outDir}`)
}

main()
