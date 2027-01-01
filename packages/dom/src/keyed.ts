// The keyed diff as plain data, no DOM: which old item each new one reuses,
// and which of the reused ones can stay where they are.

import type { VNode } from '@nonchalant/core'
import { lint } from './report.ts'

/** What matching needs to know about a rendered item. */
export type Matchable = { kind: 'text' } | { kind: 'el'; item: { vnode: VNode } }

/** Unkeyed old items of one tag (or text), in order, and how many are taken. */
type Pool = { at: number; ids: number[] }

const TEXT = '#text'

/**
 * For each entry of `flat`, the index of the old item it reuses, or -1 for a
 * new one. Keyed vnodes match by key (`key: 0` is a key — presence, not
 * truthiness) and the same tag. Unkeyed vnodes match by tag and ordinal: the
 * nth unkeyed `input` reuses the nth unkeyed old `input`, whatever keyed items
 * or other tags came and went around it (a removed row, a dropped
 * `cond && el`); text matches the nth old text the same way. Keyed and unkeyed
 * never pair. Each old item matches at most once; `used` is filled with the
 * matched old indices.
 */
export function match(olds: readonly Matchable[], flat: readonly (string | VNode)[], used: boolean[]): number[] {
  const byKey = new Map<unknown, number>()
  let pools: Map<string, Pool> | undefined
  for (let i = 0; i < olds.length; i++) {
    const it = olds[i] as Matchable
    if (it.kind === 'el' && 'key' in it.item.vnode.attrs) {
      const key = it.item.vnode.attrs['key']
      if (byKey.has(key)) duplicate()
      byKey.set(key, i)
      continue
    }
    const sig = it.kind === 'text' ? TEXT : it.item.vnode.tag
    pools ??= new Map()
    const pool = pools.get(sig)
    if (pool === undefined) pools.set(sig, { at: 0, ids: [i] })
    else pool.ids.push(i)
  }
  const from: number[] = []
  for (const r of flat) {
    let i = -1
    if (typeof r !== 'string' && 'key' in r.attrs) {
      const c = byKey.get(r.attrs['key'])
      if (c !== undefined) {
        const cand = olds[c] as Matchable & { kind: 'el' }
        if (used[c]) duplicate()
        else if (cand.item.vnode.tag === r.tag) i = c
      }
    } else {
      const pool = pools?.get(typeof r === 'string' ? TEXT : r.tag)
      if (pool !== undefined && pool.at < pool.ids.length) i = pool.ids[pool.at++] as number
    }
    if (i >= 0) used[i] = true
    from.push(i)
  }
  return from
}

// two items under one key: only one can keep the node, and which one is arbitrary
const duplicate = (): void => lint('duplicate key in a keyed list; keys must be unique among siblings')

/**
 * Marks one longest strictly increasing subsequence of `from` (old positions;
 * -1 = new, never kept). Kept nodes are already in relative order and stay;
 * every other node moves, so moves = survivors − LIS, the minimum possible.
 */
export function keepers(from: readonly number[]): boolean[] {
  const tails: number[] = [] // tails[k]: index ending the best run of length k + 1
  const prev: number[] = []
  for (let i = 0; i < from.length; i++) {
    const v = from[i] as number
    if (v < 0) continue
    let lo = 0
    let hi = tails.length
    // in-order runs (appends, in-place updates) extend the tail without a search
    if (hi > 0 && (from[tails[hi - 1] as number] as number) < v) lo = hi
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((from[tails[mid] as number] as number) < v) lo = mid + 1
      else hi = mid
    }
    prev[i] = lo > 0 ? (tails[lo - 1] as number) : -1
    tails[lo] = i
  }
  const keep: boolean[] = []
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i] as number) keep[i] = true
  return keep
}
