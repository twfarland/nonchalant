// The workload the multi-process test runs on one SQLite file: an account per
// key, whose deposits are applied by a local step and whose balance reads are
// durable calls. Shared by the workers (worker.ts) and the checker
// (multiprocess.test.ts).

import type { DatabaseSync } from 'node:sqlite'
import type { Call, Cast } from '@nonchalant/core'
import type { DurableTxProc } from '@nonchalant/durable'

export type Account = { deposits: number; total: number }

export const emptyAccount: Account = { deposits: 0, total: 0 }

export type AccountMsg =
  | Cast<{ type: 'deposit'; id: string; amount: number }>
  | Call<{ type: 'read'; callId: string }, number>

export const TABLES = `
  CREATE TABLE IF NOT EXISTS applied (id INTEGER PRIMARY KEY, key TEXT NOT NULL, msg_id TEXT NOT NULL, amount INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS heard (id INTEGER PRIMARY KEY, call_id TEXT NOT NULL, answer INTEGER NOT NULL);
`

/** One row in `applied` per deposit, written in the transaction that records the step. */
export const account: DurableTxProc<Account, AccountMsg, { id: string }, DatabaseSync> = async function* (self, { id }, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'deposit':
        await d.local('apply', (db) => {
          db.prepare('INSERT INTO applied (key, msg_id, amount) VALUES (?, ?, ?)').run(id, msg.id, msg.amount)
          return null
        })
        s = { deposits: s.deposits + 1, total: s.total + msg.amount }
        break
      case 'read':
        msg.reply(s.deposits)
        continue
    }
    yield s
  }
}
