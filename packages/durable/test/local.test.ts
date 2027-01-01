// d.local: a step that writes to the store's own database, inside the
// transaction that records it, so it runs exactly once however the host dies.

import { describe, it, expect } from 'vitest'
import { spawn } from '@nonchalant/core'
import type { Call, Cast, Process } from '@nonchalant/core'
import { durable, memoryStore, memoryTxStore, type DurableProc, type DurableTxProc, type MemoryTx, type MemoryTxStore, type Store } from '../src/index.ts'
import { settle } from './rig.ts'

type Debit = Cast<{ type: 'debit'; id: string; amount: number }>
type Wallet = { balance: number }

interface Hooks {
  /** Awaited before the local step. */
  before?: () => Promise<void>
  /** Awaited after it, before the message's state is yielded. */
  after?: () => Promise<void>
}

const full: Wallet = { balance: 100 }

/** Debits row 'a' (starting at 100) and counts, per debit id, how many times the write was applied. */
const wallet = (hooks: Hooks = {}): DurableTxProc<Wallet, Debit, void, MemoryTx> =>
  async function* (self, _args, d) {
    let s = d.seed
    yield s
    for await (const msg of self) {
      await hooks.before?.()
      const balance = await d.local('debit', (tx) => {
        const row = (tx.get('accounts', 'a') as number | undefined) ?? 100
        tx.set('accounts', 'a', row - msg.amount)
        tx.set('applied', msg.id, ((tx.get('applied', msg.id) as number | undefined) ?? 0) + 1)
        if (msg.amount < 0) throw new Error(`cannot debit ${msg.amount}`)
        return row - msg.amount
      })
      await hooks.after?.()
      s = { balance }
      yield s
    }
  }

const never = (): Promise<void> => new Promise(() => {})
const key = (): string => 'k'

const gate = (): { wait: () => Promise<void>; open: () => void } => {
  let open = (): void => {}
  const p = new Promise<void>((resolve) => (open = resolve))
  return { wait: () => p, open }
}

describe('d.local', () => {
  it('writes once when the host dies after the transaction committed, and the replay returns the recorded result', async () => {
    const store = memoryTxStore()
    const first = spawn(durable(wallet({ after: never }), { store, key, seed: full }), undefined)
    first.cast({ type: 'debit', id: 'd1', amount: 10 })
    await settle()
    expect(store.table('applied').get('d1')).toBe(1)
    first[Symbol.dispose]() // dies holding the message: nothing committed but the local step

    const second = spawn(durable(wallet(), { store, key, seed: full }), undefined)
    await settle()
    expect(second()).toStrictEqual({ balance: 90 })
    expect(store.table('applied').get('d1')).toBe(1)
    expect(store.table('accounts').get('a')).toBe(90)
    expect((await store.load('k')).cursor).toBe(1)
    second[Symbol.dispose]()
  })

  it('a throw inside fn rolls its rows back and counts as an attempt; the last attempt dead-letters the message with nothing written', async () => {
    const store = memoryTxStore()
    const opts = { store, key, seed: full, maxAttempts: 2 }
    const first = spawn(durable(wallet(), opts), undefined)
    first.cast({ type: 'debit', id: 'bad', amount: -5 })
    await settle()
    expect(String(first.error)).toBe('Error: cannot debit -5')
    expect(await store.steps('k', 1)).toStrictEqual([{ index: -1, name: 'attempt', result: 'Error: cannot debit -5' }])
    expect(store.table('applied').size).toBe(0)

    const second = spawn(durable(wallet(), opts), undefined)
    await settle()
    expect(store.dead('k').map((d) => d.error)).toStrictEqual(['Error: cannot debit -5'])
    expect(store.table('applied').size).toBe(0)
    expect(store.table('accounts').size).toBe(0)
    first[Symbol.dispose]()
    second[Symbol.dispose]()
  })

  it('refuses a fn that returns a promise, and lands none of its rows', async () => {
    const store = memoryTxStore()
    const sneaky: DurableTxProc<number, Debit, void, MemoryTx> = async function* (self, _args, d) {
      yield 0
      for await (const _msg of self) {
        await d.local('async', (tx) => {
          tx.set('rows', 'r', 1)
          return Promise.resolve(1) as unknown as number
        })
      }
    }
    const p = spawn(durable(sneaky, { store, key, seed: 0 }), undefined)
    p.cast({ type: 'debit', id: 'd1', amount: 1 })
    await settle()
    expect(String(p.error)).toBe("Error: nonchalant/durable: local step 'async' returned a promise; its transaction cannot span an await")
    expect(store.table('rows').size).toBe(0)
    expect(await store.steps('k', 1)).toStrictEqual([])
  })

  it('a superseded activation’s local step is refused before fn runs, and the activation ends without crashing', async () => {
    const store = memoryTxStore()
    const g = gate()
    const p = spawn(durable(wallet({ before: g.wait }), { store, key, seed: full }), undefined)
    p.cast({ type: 'debit', id: 'd1', amount: 10 })
    await settle()
    await store.load('k') // another host claims the key mid-message
    g.open()
    await settle()
    expect(p.error).toBeUndefined()
    expect(store.table('applied').size).toBe(0)
    expect(await store.steps('k', 1)).toStrictEqual([])
    p[Symbol.dispose]()
  })

  it('throws on a store that is not transactional, for code that got past the types', async () => {
    const untyped = wallet() as unknown as DurableProc<Wallet, Debit, void>
    const p = spawn(durable(untyped, { store: memoryStore(), key, seed: full }), undefined)
    p.cast({ type: 'debit', id: 'd1', amount: 10 })
    await settle()
    expect(String(p.error)).toBe("Error: nonchalant/durable: local step 'debit' needs a TransactionalStore")
  })
})

// ---------- telling another process, after the write ----------

type Note = Call<{ type: 'note'; id: string; callId: string }, number>

const notes: DurableProc<string[], Note, void> = async function* (self, _args, d) {
  let s = d.seed
  yield s
  for await (const msg of self) {
    s = [...s, msg.id]
    msg.reply(s.length)
    yield s
  }
}

/** Debits, then tells the receiver under the notify step's callId. */
const notifying = (rx: Process<string[] | undefined, Note>): DurableTxProc<Wallet, Debit, void, MemoryTx> =>
  async function* (self, _args, d) {
    let s = d.seed
    yield s
    for await (const msg of self) {
      const balance = await d.local('debit', (tx) => {
        const row = (tx.get('accounts', 'a') as number | undefined) ?? 100
        tx.set('accounts', 'a', row - msg.amount)
        tx.set('applied', msg.id, ((tx.get('applied', msg.id) as number | undefined) ?? 0) + 1)
        return row - msg.amount
      })
      await d.call('notify', (callId) => rx.call({ type: 'note', id: msg.id, callId }))
      s = { balance }
      yield s
    }
  }

describe('d.local, then a call to another process', () => {
  it('reaches a durable receiver once, though the sender dies after the call was answered and before its record', async () => {
    const rxInner = memoryStore()
    let journaled = 0
    const rxStore: Store = { ...rxInner, append: (...a) => (journaled++, rxInner.append(...a)) }
    const rx = spawn(durable(notes, { store: rxStore, key: () => 'rx', seed: [] }), undefined)

    const inner: MemoryTxStore = memoryTxStore()
    let died = false
    const store: MemoryTxStore = {
      ...inner,
      putStep: async (k, epoch, seq, index, name, result, wakeAt) => {
        if (name === 'notify' && !died) {
          died = true
          throw new Error('host died')
        }
        return inner.putStep(k, epoch, seq, index, name, result, wakeAt)
      },
    }
    const first = spawn(durable(notifying(rx), { store, key, seed: full }), undefined)
    first.cast({ type: 'debit', id: 'd1', amount: 10 })
    await settle()
    expect(String(first.error)).toBe('Error: host died')
    expect(rx()).toStrictEqual(['d1'])

    const second = spawn(durable(notifying(rx), { store, key, seed: full }), undefined)
    await settle()
    expect(second()).toStrictEqual({ balance: 90 })
    expect(inner.table('applied').get('d1')).toBe(1)
    expect(rx()).toStrictEqual(['d1'])
    expect(journaled).toBe(1) // the resend under the same callId was answered from the record
    second[Symbol.dispose]()
    rx[Symbol.dispose]()
  })
})

// ---------- the types ----------

/** Never run: each line below must fail to compile, and tsc checks that it does. */
export const typeChecks = (): void => {
  const plain: DurableProc<number, Debit, void> = async function* (_self, _args, d) {
    // @ts-expect-error a process on a plain store has no local step
    await d.local('w', () => 1)
    yield 0
  }
  const sync: DurableTxProc<number, Debit, void, MemoryTx> = async function* (_self, _args, d) {
    // @ts-expect-error fn is synchronous: a transaction cannot span an await
    await d.local('w', async () => 1)
    yield 0
  }
  durable(plain, { store: memoryTxStore(), key, seed: 0 }) // a plain body runs on a transactional store
  // @ts-expect-error a body with local steps needs a transactional store
  durable(sync, { store: memoryStore(), key, seed: 0 })
}
