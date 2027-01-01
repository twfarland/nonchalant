// Regenerates the committed model traces under traces/: simulates the `small`
// instance of wire.qnt at a fixed seed, then keeps a few traces that between
// them cover every action and every way a session can turn (each host message
// landing, queue overflow, a half-closed socket, a call rejected at once,
// a reconnect onto changed host state, a reopen with a call pending). Deterministic: same seed, same files.
//
//   node --experimental-strip-types --no-warnings packages/wire/spec/quint/traces.ts

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..', '..', '..')
const out = join(here, 'traces')
const SEED = '0x4d34'
const CANDIDATES = 2000
const KEEP = 8
const STEPS = 40
const Q = 2

const bin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'quint.CMD' : 'quint')
const scratch = mkdtempSync(join(tmpdir(), 'wire-traces-'))

const run = spawnSync(
  bin,
  [
    'run', join(here, 'wire.qnt'), '--main=small', '--mbt',
    `--seed=${SEED}`, `--max-samples=${CANDIDATES}`, `--n-traces=${CANDIDATES}`, `--max-steps=${STEPS}`,
    '--invariant=safety', `--out-itf=${join(scratch, 't_{seq}.itf.json')}`,
  ],
  { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' },
)
if (run.status !== 0) throw new Error(`quint run failed (${run.status ?? 'signal'})`)

type Raw = Record<string, unknown>
const num = (v: unknown): number => Number((v as { '#bigint': string })['#bigint'])
const tag = (v: unknown): string => (v as { tag: string }).tag
const field = (s: Raw, name: string): Raw => s[Object.keys(s).find((k) => k.endsWith('::' + name))!] as Raw

/** What a trace exercises: its actions, and the turns a session can take. */
const features = (states: Raw[]): Set<string> => {
  const seen = new Set<string>()
  for (let i = 1; i < states.length; i++) {
    const before = states[i - 1]!
    const after = states[i]!
    const action = after['mbt::actionTaken'] as string
    seen.add(action)
    seen.add(`${before['mbt::actionTaken'] as string} then ${action}`)
    const net = field(before, 'net')
    const client = field(before, 'client')
    switch (action) {
      case 'DeliverToClient': {
        const head = (net['h2c'] as unknown[])[0]
        const m = head as { value: unknown }
        const ref = typeof m.value === 'object' && m.value !== null && 'ref' in (m.value as Raw)
          ? num((m.value as Raw)['ref'])
          : num(m.value)
        const live = client['live'] === true && num(client['ref']) === ref
        seen.add(`client gets ${tag(head)}${live ? '' : ' (ignored)'}`)
        if (live && tag(head) === 'Reply' && (client['pending'] as { '#set': unknown[] })['#set'].length > 0) seen.add('a reply resolves a call')
        if (live && tag(head) === 'Done' && client['connected'] === true) seen.add('done answered with exit')
        break
      }
      case 'DeliverToHost':
        seen.add(`host gets ${tag((net['c2h'] as unknown[])[0])}`)
        break
      case 'ClientCall':
        if (client['connected'] !== true) seen.add('call rejected at once')
        break
      case 'ClientCast':
        if (client['connected'] !== true && ((field(after, 'ghost')['queuedAll'] as unknown[]).length > Q)) seen.add('queue overflow')
        if (tag(net['link']) === 'Closing') seen.add('cast lost to a closing socket')
        break
      case 'Reopen':
        if ((client['pending'] as { '#set': unknown[] })['#set'].length > 0) seen.add('reopen rejects a pending call')
        if (client['live'] === true) seen.add('reopen looks up again')
        break
      case 'Reconnect': {
        const host = field(before, 'host')
        if (client['live'] === true && JSON.stringify(client['value']) !== JSON.stringify({ tag: 'Has', value: host['log'] }))
          seen.add('reconnect onto changed state')
        if ((client['queue'] as unknown[]).length > 0) seen.add('reconnect flushes queue')
        break
      }
    }
  }
  return seen
}

const files = readdirSync(scratch).filter((f) => f.endsWith('.itf.json')).sort((a, b) => parseInt(a.slice(2)) - parseInt(b.slice(2)))
const candidates = files.map((f) => {
  const text = readFileSync(join(scratch, f), 'utf8')
  return { text, covers: features((JSON.parse(text) as { states: Raw[] }).states) }
})

const covered = new Set<string>()
const kept: string[] = []
while (kept.length < KEEP) {
  let best = -1
  let gain = 0
  candidates.forEach((c, i) => {
    // a session turn outweighs any number of new action pairs
    const g = [...c.covers].filter((x) => !covered.has(x)).reduce((n, x) => n + (x.includes(' then ') ? 1 : 1000), 0)
    if (g > gain) {
      gain = g
      best = i
    }
  })
  if (best < 0) break
  const c = candidates[best]!
  for (const x of c.covers) covered.add(x)
  kept.push(c.text)
  candidates.splice(best, 1)
}

mkdirSync(out, { recursive: true })
for (const f of readdirSync(out)) if (f.endsWith('.itf.json')) rmSync(join(out, f))
// no timestamp or local path in the header, so a regeneration is byte-identical
const stamp = (text: string): string => {
  const doc = JSON.parse(text) as { '#meta': Raw }
  doc['#meta'] = { format: 'ITF', source: 'wire.qnt', status: doc['#meta']['status'], seed: SEED }
  return JSON.stringify(doc)
}
kept.forEach((text, i) => writeFileSync(join(out, `trace-${String(i + 1).padStart(2, '0')}.itf.json`), stamp(text)))
rmSync(scratch, { recursive: true, force: true })
const turns = [...covered].filter((x) => !x.includes(' then ')).sort()
console.log(`kept ${kept.length} of ${files.length} traces, covering ${covered.size - turns.length} action pairs and:\n  ${turns.join('\n  ')}`)
