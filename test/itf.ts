// Reads Quint's ITF traces (https://apalache-mc.org/docs/adr/015adr-trace.html)
// into plain values, for tests that replay a model's runs against the code.
// Integers become numbers, sets and tuples arrays, maps Maps; records and
// variants stay objects. Traces written with `quint run --mbt` also say which
// action each step took and what its `nondet`s picked.

import { readFileSync } from 'node:fs'

export type Value = number | string | boolean | Value[] | Map<Value, Value> | { [field: string]: Value }

export interface Step {
  /** The action this step took (`mbt::actionTaken`); 'init' for the first. */
  action: string
  /** Each `nondet` binding: its pick, or undefined where the action did not pick it. */
  picks: Record<string, Value | undefined>
  /** The model's variables after the step. */
  state: Record<string, Value>
}

export function decode(v: unknown): Value {
  if (typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return v
  if (Array.isArray(v)) return v.map(decode)
  if (typeof v !== 'object' || v === null) throw new Error(`itf: unexpected value ${JSON.stringify(v)}`)
  const o = v as Record<string, unknown>
  if ('#bigint' in o) return Number(o['#bigint'])
  if ('#set' in o) return (o['#set'] as unknown[]).map(decode)
  if ('#tup' in o) return (o['#tup'] as unknown[]).map(decode)
  if ('#map' in o) return new Map((o['#map'] as [unknown, unknown][]).map(([k, x]) => [decode(k), decode(x)]))
  if ('#unserializable' in o) throw new Error(`itf: unserializable value ${String(o['#unserializable'])}`)
  const out: { [field: string]: Value } = {}
  for (const [k, x] of Object.entries(o)) out[k] = decode(x)
  return out
}

const pick = (choice: Value): Value | undefined => {
  const c = choice as { tag: string; value: Value }
  return c.tag === 'Some' ? c.value : undefined
}

/** One ITF trace, as its steps. */
export function parseTrace(text: string): Step[] {
  const doc = JSON.parse(text) as { states: Record<string, unknown>[] }
  return doc.states.map((raw) => {
    const state: Record<string, Value> = {}
    let action = 'init'
    let picks: Record<string, Value | undefined> = {}
    for (const [k, x] of Object.entries(raw)) {
      if (k === '#meta') continue
      if (k === 'mbt::actionTaken') action = x as string
      else if (k === 'mbt::nondetPicks')
        picks = Object.fromEntries(Object.entries(decode(x) as Record<string, Value>).map(([n, c]) => [n, pick(c)]))
      else state[k] = decode(x)
    }
    return { action, picks, state }
  })
}

export const readTrace = (path: string): Step[] => parseTrace(readFileSync(path, 'utf8'))
