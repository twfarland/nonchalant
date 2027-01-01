// One host of the multi-process test: opens the shared file, runs the
// accounts behind a registry and a scheduler, and sends them a stream of
// deposits and balance reads until it is killed. Every lookup on this host
// claims the key from whichever host had it, so keys move between processes
// constantly; the parent kills hosts at random on top of that.
//
//   node --experimental-strip-types --conditions=source worker.ts <file> <host> <keys>

import { DatabaseSync } from 'node:sqlite'
import { define, registry } from '@nonchalant/core'
import { durable, scheduler } from '@nonchalant/durable'
import { sqliteStore } from './sqlite-store.ts'
import { TABLES, account, emptyAccount } from './accounts.ts'

const [file, host, keyCount] = process.argv.slice(2) as [string, string, string]
const db = new DatabaseSync(file)
db.exec('PRAGMA journal_mode = WAL')
const store = sqliteStore(db)
db.exec(TABLES)
const heard = db.prepare('INSERT INTO heard (call_id, answer) VALUES (?, ?)')

const accounts = registry({
  account: define(durable(account, { store, key: (a: { id: string }) => a.id, seed: emptyAccount, redeliverAfter: 300 })),
})
scheduler({ store, wake: (id) => accounts.lookup('account', { id }), interval: 20, lease: 300, onError: () => {} })

const keys = Array.from({ length: Number(keyCount) }, (_, i) => `a${i}`)
const pick = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)]!
let n = 0

const tick = (): void => {
  const id = pick(keys)
  const p = accounts.lookup('account', { id })
  if (Math.random() < 0.75) p.cast({ type: 'deposit', id: `${host}-${n++}`, amount: 1 + Math.floor(Math.random() * 9) })
  else {
    // a small set of ids per key, so the same call is asked again, by this host and the others
    const callId = `read-${id}-${Math.floor(Math.random() * 4)}`
    p.call({ type: 'read', callId }).then((answer) => void heard.run(callId, answer), () => {})
  }
  if (Math.random() < 0.05) accounts.evict('account', { id })
  setTimeout(tick, Math.random() * 4)
}
tick()
process.send?.('ready')
