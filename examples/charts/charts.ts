// A dashboard's state: one process per series, plus the pure geometry the
// charts draw it with. The series is stored by id: `ids` holds the drawing
// order and `values` maps each id to its number, so a mark that reads
// `values[id]` reads its own path and nothing else. Changing one value is then
// one `set` op, which wakes one mark's binding (the selection recipe in
// docs/recipes.md, applied to numbers).

import type { Cast, Proc } from '@nonchalant/core'

// ---------- the series ----------

export type Series = {
  /** Point ids, in drawing order. */
  ids: number[]
  /** id → value. */
  values: Record<number, number>
  /** id → label (the bar chart's categories; the line leaves them empty). */
  labels: Record<number, string>
  /** The id the next point gets. Ids are never reused. */
  next: number
}

export type SeriesMsg =
  | Cast<{ type: 'set'; id: number; value: number }>
  | Cast<{ type: 'push'; label: string; value: number }>
  | Cast<{ type: 'remove'; id: number }>

export type SeriesArgs = {
  /** The most points kept: a push past it drops the oldest. */
  window: number
  seed: readonly { label: string; value: number }[]
}

// ---------- pure helpers ----------

export const emptySeries: Series = { ids: [], values: {}, labels: {}, next: 0 }

/** Point `id` gets `value`; everything else shared. */
export const setValue = (s: Series, id: number, value: number): Series => ({
  ...s,
  values: { ...s.values, [id]: value },
})

/** Point `id` gone from all three. */
export const remove = (s: Series, id: number): Series => {
  const { [id]: _value, ...values } = s.values
  const { [id]: _label, ...labels } = s.labels
  return { ...s, ids: s.ids.filter((x) => x !== id), values, labels }
}

/** A new point at the end, then the oldest dropped while there are more than `window`. */
export const push = (s: Series, label: string, value: number, window: number): Series => {
  let next: Series = {
    ids: [...s.ids, s.next],
    values: { ...s.values, [s.next]: value },
    labels: { ...s.labels, [s.next]: label },
    next: s.next + 1,
  }
  while (next.ids.length > window) next = remove(next, next.ids[0] as number)
  return next
}

export const seeded = ({ window, seed }: SeriesArgs): Series =>
  seed.reduce((s, p) => push(s, p.label, p.value, window), emptySeries)

/** The values in drawing order. */
export const valuesOf = (s: Series): number[] => s.ids.map((id) => s.values[id] ?? 0)

/** The top of the value axis: the smallest 1, 2, 2.5, or 5 × 10ⁿ at or above the largest value (and at least 1). */
export function niceMax(values: readonly number[]): number {
  const m = Math.max(1, ...values)
  const p = 10 ** Math.floor(Math.log10(m))
  for (const k of [1, 2, 2.5, 5]) if (k * p >= m) return k * p
  return 10 * p
}

/** `value` on an axis from 0 to `top`, drawn `px` long, rounded to a tenth of a pixel. */
export const scale = (value: number, top: number, px: number): number => Math.round((value / top) * px * 10) / 10

/** The axis labels: `n` equal steps from 0 to `top`. */
export const ticks = (top: number, n = 4): number[] => Array.from({ length: n + 1 }, (_, i) => (top * i) / n)

/** A random walk's next value: a step of at most ±`spread` from `prev`, kept inside [lo, hi]. `r` is in [0, 1). */
export const walk = (prev: number, r: number, spread = 12, lo = 5, hi = 95): number =>
  Math.min(hi, Math.max(lo, Math.round(prev + (r * 2 - 1) * spread)))

// ---------- the process ----------

export const series: Proc<Series, SeriesMsg, SeriesArgs> = async function* (self, args) {
  let s = seeded(args)
  yield s
  for await (const msg of self) {
    switch (msg.type) {
      case 'set':
        if (s.values[msg.id] === undefined || s.values[msg.id] === msg.value) continue
        s = setValue(s, msg.id, msg.value)
        break
      case 'push':
        s = push(s, msg.label, msg.value, args.window)
        break
      case 'remove':
        if (s.values[msg.id] === undefined) continue
        s = remove(s, msg.id)
        break
    }
    yield s
  }
}
