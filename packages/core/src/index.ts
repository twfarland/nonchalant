// @nonchalant/core — the public surface: the Process type and its runtime
// (spawn/derive/channel, and the cell/reducer sugar), reconcile, the registry,
// and the generic mount.
// The type surface is verified by test/types.check.ts, compiled under strict
// TypeScript with load-bearing @ts-expect-error negative cases.

export type {
  Cast, Call, Casts, Calls, Res,
  Process, ProcessBase, Self, Proc, CallOpts,
  Definition, Schema, Registry, ProcessOf, ArgsOf,
  VNode, Slot, Sink,
} from './types.ts'
export { reconcile, applyPatch } from './reconcile.ts'
export type { Json, Op, Patch } from './reconcile.ts'
export { flush, effect, untracked, binding, rebind, unbind } from './graph.ts'
export type { Binding } from './graph.ts'
export type { SpawnOpts } from './process.ts'
export { define, registry } from './registry.ts'
export type { DefineOpts, RegistryHandle, RegistryOpts } from './registry.ts'
export { channel } from './process.ts'
export { reducer } from './reducer.ts'
export type { Reducer } from './reducer.ts'
export { onProcessError, instrument } from './instrument.ts'
export type { ProcessEvent } from './instrument.ts'

import { computed, source } from './graph.ts'
import { iterate, NONE } from './iterate.ts'
import { spawnProcess, type SpawnOpts } from './process.ts'
import type { Proc, Process, ProcessBase, Self, Sink as SinkT } from './types.ts'

/** Run an async generator as a supervised local process. `initial` decides T | undefined vs T. */
export function spawn<T, In, A>(proc: Proc<T, In, A>, args: A, opts: SpawnOpts<T> & { initial: T }): Process<T, In>
export function spawn<T, In, A>(proc: Proc<T, In, A>, args: A, opts?: SpawnOpts<T>): Process<T | undefined, In>
export function spawn<T, In, A>(proc: Proc<T, In, A>, args: A, opts?: SpawnOpts<T>): Process<T | undefined, In> {
  return spawnProcess(proc, args, opts)
}

/** A pure memoised computation over other processes. No mailbox. */
export function derive<T>(fn: () => T): Process<T> {
  let error: unknown
  let errored = false
  let hasValue = false
  const errorState = source<boolean>(false)
  const wrapped = (): T => {
    try {
      const v = fn()
      hasValue = true
      error = undefined
      if (errored) {
        errored = false
        errorState.publish(false)
      }
      return v
    } catch (e) {
      error = e
      if (!errored) {
        errored = true
        errorState.publish(true)
      }
      throw e
    }
  }
  const c = computed(wrapped)
  let disposed = false
  const closers = new Set<() => void>()

  const read = (): T => {
    if (disposed) {
      if (!hasValue) throw new Error('nonchalant: derive disposed before its first value')
      return c.peek() as T
    }
    const v = c.read()
    // a failed update leaves the graph clean with the stale value; keep throwing
    // until a recompute succeeds and clears `errored`
    if (errored) throw error
    return v
  }

  const asyncIterator = (): AsyncIterator<T> =>
    iterate(() => (disposed ? NONE : read()), closers, !disposed)

  Object.defineProperties(read, {
    pending: { get: () => false },
    stale: { get: () => disposed },
    error: {
      get: () => {
        void errorState()
        return error
      },
    },
  })
  const withSymbols = read as unknown as Record<symbol, unknown>
  withSymbols[Symbol.asyncIterator] = asyncIterator
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const finish of [...closers]) finish()
    c.dispose()
  }
  withSymbols[Symbol.dispose] = dispose
  withSymbols[Symbol.asyncDispose] = async (): Promise<void> => dispose()
  return read as unknown as Process<T>
}

/** Attach a view (a value or a process of values) to a sink. Disposal unbinds everything beneath. */
export function mount<Out>(sink: SinkT<Out>, view: ProcessBase<Out | undefined> | Out): Disposable {
  return sink.mount(view)
}

/**
 * Not a primitive — acknowledged sugar for transient widget state (the useState case).
 * A cell is a leaf process whose messages are its next values.
 */
export function cell<T>(initial: T): Process<T, T> {
  return spawn<T, T, void>(
    async function* (self: Self<T>) {
      for await (const next of self) yield next
    },
    undefined,
    { initial },
  )
}
