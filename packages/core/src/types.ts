// The Process type surface, verified under tsc --strict (TS 7.0.2).
// One noun, two faces: Process (outside) and Self (inside the generator).

/** A one-way message. The `reply?: never` marker is what keeps a cast out of `Calls`. */
export type Cast<Msg> = Msg & { readonly reply?: never }

/** A message that expects an answer. Inside the generator it arrives with `reply`. */
export type Call<Req, Res> = Req & { readonly reply: (res: Res) => void }

export type Calls<In> = Extract<In, { reply: (res: never) => void }>
export type Casts<In> = Exclude<In, { reply: (res: never) => void }>
export type Res<M> = M extends { reply: (res: infer R) => void } ? R : never
type Request<M> = M extends unknown ? Omit<M, 'reply'> : never
type MatchingRequest<In, Req> = Request<Calls<In>> extends infer R
  ? R extends object
    ? Req extends R ? R : never
    : never
  : never
type ReplyFor<In, Req> = Calls<In> extends infer R
  ? R extends { reply: (res: never) => void }
    ? Req extends Omit<R, 'reply'> ? Res<R> : never
    : never
  : never

export interface ProcessBase<T> {
  /** Synchronous read of the latest yield. Tracked inside derive/bindings/effects; a plain pull elsewhere. */
  (): T
  /** Working towards its next yield. */
  readonly pending: boolean
  /** Value survives a crash or a partition. */
  readonly stale: boolean
  /** Last failure, if any. */
  readonly error: unknown
  /** Lossy latest-value stream; each iterator is an independent multicast subscription. */
  [Symbol.asyncIterator](): AsyncIterator<T>
  /** Starts teardown synchronously: closes the mailbox, aborts work, and requests generator return. */
  [Symbol.dispose](): void
  /** Starts teardown and resolves after this process and all owned-child finalizers have settled. */
  [Symbol.asyncDispose](): Promise<void>
}

export type Process<T, In = never> = ProcessBase<T> &
  ([Casts<In>] extends [never] ? {} : { cast(msg: Casts<In>): void }) &
  ([Calls<In>] extends [never]
    ? {}
    : {
        call<Req extends Request<Calls<In>>>(
          msg: Req & Record<Exclude<keyof Req, keyof MatchingRequest<In, Req>>, never>,
          opts?: CallOpts,
        ): Promise<ReplyFor<In, Req>>
      })

export interface CallOpts {
  /**
   * Abandons the answer: on abort the call rejects with the signal's reason
   * and stops holding the process busy. The work is not withdrawn — the
   * message is still handled, and its reply goes nowhere.
   */
  signal?: AbortSignal
}

export interface SpawnOpts<T> {
  /** First readable value; decides `Process<T>` vs `Process<T | undefined>`. */
  initial?: T
  /** 'on-crash' re-runs the generator from its args after a throw. Default 'never'. */
  restart?: 'never' | 'on-crash'
  /** Restart budget for 'on-crash' (default 3); exceeded → terminal crash. */
  maxRestarts?: number
  /** Mailbox bound; overflow drops the oldest message (drop-oldest, dev warning). */
  mailbox?: number
  /** Crashes are expected and surfaced elsewhere (as `stale` and rejected calls); `onProcessError` skips them. */
  quiet?: boolean
}

/** The inside face: what the generator receives. FIFO mailbox, handled sequentially. */
export interface Self<In> extends AsyncIterable<In> {
  /** Aborts on dispose — thread it into every fetch. */
  readonly signal: AbortSignal
  /** Skip to the newest queued message, dropping intermediate queued values. */
  latest(): AsyncIterable<In>
  /** Post to own inbox — the actor self-cast, for tasks reporting back. */
  cast(msg: In): void
  /** Spawn a child this process owns, from anywhere in its body — before or
   * after an `await`. The child dies with this instance: on dispose, return,
   * or crash. Once the instance has ended, the child is disposed at once. */
  spawn<T, I, A>(proc: Proc<T, I, A>, args: A, opts: SpawnOpts<T> & { initial: T }): Process<T, I>
  spawn<T, I, A>(proc: Proc<T, I, A>, args: A, opts?: SpawnOpts<T>): Process<T | undefined, I>
  /** Mark this process busy until the returned handle is disposed: a registry
   * does not evict a busy process, idle or over its cap. Holds nest. */
  busy(): Disposable
}

/** The generator shape `spawn` runs. Yield JSON-shaped plain data: non-plain
 * values (Date, Map, class instances) are tracked as atomic leaves and never
 * cross a transport — see docs/concepts.md, "State is plain data". */
export type Proc<T, In, Args> = (self: Self<In>, args: Args) => AsyncGenerator<T, unknown, undefined>

// ---------- registry ----------

declare const DEF: unique symbol
/**
 * Phantom-typed schema entry: what a name resolves to. `Before` is what a read
 * returns ahead of the first yield — `undefined` unless the definition supplies
 * `initial` (then `never`), so a lookup without one reads `T | undefined`.
 */
export interface Definition<T, In, Args, Before = undefined> { readonly [DEF]: [T, In, Args, Before] }

export type Schema = { [name: string]: Definition<unknown, unknown, unknown> }

export type ProcessOf<D> = D extends Definition<infer T, infer In, infer _A, infer B> ? Process<T | B, In> : never
export type ArgsOf<D> = D extends Definition<infer _T, infer _In, infer A> ? A : never

/** lookup is get-or-spawn: DI, query caching, and remote addressing are one operation. */
export interface Registry<S extends { [K in keyof S]: Definition<unknown, unknown, unknown> }> {
  lookup<K extends keyof S & string>(
    name: K,
    ...args: [ArgsOf<S[K]>] extends [void] ? [] : [ArgsOf<S[K]>]
  ): ProcessOf<S[K]>
}

// ---------- sinks ----------

/** A render target; mount() delegates to it. @nonchalant/dom provides the DOM sink. */
export interface Sink<Out> {
  mount(view: ProcessBase<Out | undefined> | Out): Disposable
}

// ---------- view nodes (plain data; sinks interpret) ----------

export interface VNode {
  readonly tag: string
  readonly ns?: string
  readonly attrs: { readonly [name: string]: unknown }
  readonly children: readonly Slot[]
}

/** Everything a dynamic slot accepts; the sink normalises them all. */
export type Slot =
  | null
  | undefined
  | boolean
  | number
  | string
  | VNode
  | (() => unknown)
  | ProcessBase<unknown>
  | Promise<unknown>
  | AsyncIterable<unknown>
  | readonly Slot[]
