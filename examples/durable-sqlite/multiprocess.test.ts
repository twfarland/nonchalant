// Several OS processes on one SQLite file, killed at random. Each worker
// (worker.ts) hosts every account and keeps claiming keys from the others;
// the parent SIGKILLs a random worker every few hundred milliseconds and
// starts a new one. Then every worker is killed, the accounts are drained
// here, and the history is rebuilt from the tables:
//
// - no local write happened twice: one `applied` row per deposit;
// - no message was committed twice: each account's committed state counts
//   exactly the rows its local step wrote, and sums exactly their amounts;
// - no answer changed: every caller of one callId heard the same answer, and
//   it is the one the results table holds.
//
// A few seconds by default; DURABLE_SQLITE_SOAK_MS runs it longer.

import { describe, it, expect } from 'vitest'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from '@nonchalant/core'
import { durable } from '@nonchalant/durable'
import { sqliteStore } from './sqlite-store.ts'
import { TABLES, account, emptyAccount, type Account } from './accounts.ts'

const sqlite = await import('node:sqlite').catch(() => undefined)
const reason = sqlite === undefined ? ' (skipped: node:sqlite is not importable on this Node)' : ''

const here = dirname(fileURLToPath(import.meta.url))
const DURATION = Number(process.env['DURABLE_SQLITE_SOAK_MS'] ?? 3000)
const WORKERS = 3
const KEYS = 6

const settle = async (turns = 20): Promise<void> => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve))
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(sqlite === undefined)(`several processes on one SQLite file, killed at random${reason}`, () => {
  it('commits no message twice, writes no local step twice, and changes no answer', { timeout: DURATION + 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nonchalant-mp-'))
    const file = join(dir, 'accounts.db')
    const setup = new sqlite!.DatabaseSync(file)
    setup.exec('PRAGMA journal_mode = WAL')
    sqliteStore(setup)
    setup.exec(TABLES)
    setup.close()

    // a worker counts as up once it says so; only those are killed, so every kill lands mid-work
    const up = new Set<ChildProcess>()
    const start = (host: string): ChildProcess => {
      const child = fork(join(here, 'worker.ts'), [file, host, String(KEYS)], {
        execArgv: ['--experimental-strip-types', '--no-warnings', '--conditions=source'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      })
      child.once('message', () => up.add(child))
      return child
    }
    const exited = (child: ChildProcess): Promise<void> =>
      new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())))

    let hosts = 0
    const live = Array.from({ length: WORKERS }, () => start(`h${hosts++}`))
    while (up.size < WORKERS) await sleep(20)
    let kills = 0
    const until = Date.now() + DURATION
    while (Date.now() < until) {
      await sleep(50 + Math.random() * 200)
      const ready = live.filter((child) => up.has(child))
      if (ready.length === 0) continue
      const victim = ready[Math.floor(Math.random() * ready.length)]!
      victim.kill('SIGKILL')
      up.delete(victim)
      kills++
      live[live.indexOf(victim)] = start(`h${hosts++}`)
    }
    for (const child of live) child.kill('SIGKILL')
    await Promise.all(live.map(exited))

    // ---------- drain what the killed hosts left ----------

    const db = new sqlite!.DatabaseSync(file)
    const store = sqliteStore(db)
    const keys = db.prepare('SELECT key FROM instances ORDER BY key').all().map((r) => String(r['key']))
    const instance = db.prepare('SELECT cursor, snapshot FROM instances WHERE key = ?')
    const states = new Map<string, Account>()
    for (const key of keys) {
      const p = spawn(durable(account, { store, key: (a: { id: string }) => a.id, seed: emptyAccount }), { id: key })
      for (let i = 0; i < 200; i++) {
        await settle()
        if ((await store.pending(key, Number(instance.get(key)!['cursor']))).length === 0) break
      }
      p[Symbol.dispose]()
      const snapshot = instance.get(key)!['snapshot']
      states.set(key, snapshot === null ? { deposits: 0, total: 0 } : (JSON.parse(String(snapshot)) as Account))
    }

    // ---------- the history, from the tables ----------

    const pendingLeft = Number((db.prepare('SELECT COUNT(*) AS n FROM log l JOIN instances i ON i.key = l.key WHERE l.seq > i.cursor').get() as { n: number }).n)
    const doubled = db.prepare('SELECT key, msg_id, COUNT(*) AS n FROM applied GROUP BY key, msg_id HAVING n > 1').all()
    const perKey = new Map(db.prepare('SELECT key, COUNT(*) AS n, SUM(amount) AS total FROM applied GROUP BY key').all()
      .map((r) => [String(r['key']), { deposits: Number(r['n']), total: Number(r['total']) }]))
    const heard = db.prepare('SELECT call_id, answer FROM heard').all().map((r) => [String(r['call_id']), Number(r['answer'])] as const)
    const recorded = new Map(db.prepare('SELECT key, call_id, answer FROM results').all().map((r) => [String(r['call_id']), Number(JSON.parse(String(r['answer'])))]))
    const changed = heard.filter(([callId, answer]) => recorded.get(callId) !== answer)
    const commits = [...perKey.values()].reduce((sum, k) => sum + k.deposits, 0)
    db.close()
    rmSync(dir, { recursive: true, force: true })

    console.log(`durable-sqlite soak: ${DURATION} ms, ${WORKERS} workers, ${kills} kills, ${commits} deposits committed, ${heard.length} answers heard, ${recorded.size} call ids`)
    expect(pendingLeft).toBe(0)
    expect(doubled).toStrictEqual([])
    for (const key of keys) expect(states.get(key), key).toStrictEqual(perKey.get(key) ?? { deposits: 0, total: 0 })
    expect(changed).toStrictEqual([])
    expect(kills).toBeGreaterThan(0)
    expect(commits).toBeGreaterThan(0)
  })
})
