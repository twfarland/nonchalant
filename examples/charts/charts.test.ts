// @vitest-environment happy-dom
//
// Count budgets over the charts, asserted in CI. Each update is held to the
// DOM work its change requires: one value is one attribute, one new point is
// one node, one removed point is one node and no moves. The spy is the one
// js-framework-benchmark/bench.test.ts uses.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawn } from '@nonchalant/core'
import type { Process, VNode } from '@nonchalant/core'
import { mount } from '@nonchalant/dom'
import {
  niceMax, push, remove, scale, seeded, series, setValue, ticks, walk,
  type Series, type SeriesArgs, type SeriesMsg,
} from './charts.ts'
import { BarChart, LineChart, barX, lineX } from './view.ts'

// The sink's effect lifecycle, counted at the core boundary it calls through.
const fx = vi.hoisted(() => ({ created: 0, rebound: 0, disposed: 0 }))
vi.mock('@nonchalant/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@nonchalant/core')>()
  return {
    ...core,
    binding: (fn: () => void) => (fx.created++, core.binding(fn)),
    rebind: (b: Parameters<typeof core.rebind>[0], fn: () => void) => (fx.rebound++, core.rebind(b, fn)),
    unbind: (b: Parameters<typeof core.unbind>[0]) => (fx.disposed++, core.unbind(b)),
  }
})

const fxSince = (): (() => typeof fx) => {
  const base = { ...fx }
  return () => ({ created: fx.created - base.created, rebound: fx.rebound - base.rebound, disposed: fx.disposed - base.disposed })
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

// ---------- the DOM spy ----------

interface Counts {
  moves: number
  inserts: number
  removes: number
  /** whole-container clears (replaceChildren / textContent) */
  bulk: number
  attrs: number
  texts: number
  listenerAdds: number
  listenerRemoves: number
}

const restores: (() => void)[] = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
})

let depth = 0

function patch(proto: object, name: string, count: (self: Node, args: unknown[]) => void): void {
  const target = proto as Record<string, unknown>
  const orig = target[name]
  if (typeof orig !== 'function') return
  target[name] = function (this: Node, ...args: unknown[]) {
    if (depth === 0) count(this, args)
    depth++
    try {
      return (orig as (...a: unknown[]) => unknown).apply(this, args)
    } finally {
      depth--
    }
  }
  restores.push(() => {
    target[name] = orig
  })
}

function patchSetter(proto: object, name: string, count: (self: Node) => void): void {
  const desc = Object.getOwnPropertyDescriptor(proto, name)!
  Object.defineProperty(proto, name, {
    configurable: true,
    ...(desc.get === undefined ? {} : { get: desc.get }),
    set(this: Node, v: unknown) {
      if (depth === 0) count(this)
      depth++
      try {
        desc.set!.call(this, v)
      } finally {
        depth--
      }
    },
  })
  restores.push(() => Object.defineProperty(proto, name, desc))
}

function spyDom(): Counts {
  const c: Counts = { moves: 0, inserts: 0, removes: 0, bulk: 0, attrs: 0, texts: 0, listenerAdds: 0, listenerRemoves: 0 }
  const arrive = (parent: Node, [node]: unknown[]): void => {
    if ((node as Node).isConnected) c.moves++
    else if (parent.isConnected) c.inserts++
  }
  const live = (bump: () => void) => (self: Node): void => {
    if (self.isConnected) bump()
  }
  patch(Node.prototype, 'insertBefore', arrive)
  patch(Node.prototype, 'appendChild', arrive)
  patch(Element.prototype, 'moveBefore', () => c.moves++)
  patch(Node.prototype, 'removeChild', live(() => c.removes++))
  patch(Node.prototype, 'replaceChild', live(() => c.removes++))
  patch(Element.prototype, 'remove', live(() => c.removes++))
  patch(CharacterData.prototype, 'remove', live(() => c.removes++))
  patch(Element.prototype, 'replaceChildren', live(() => c.bulk++))
  patchSetter(Node.prototype, 'textContent', live(() => c.bulk++))
  patch(Element.prototype, 'setAttribute', live(() => c.attrs++))
  patch(Element.prototype, 'removeAttribute', live(() => c.attrs++))
  patchSetter(CharacterData.prototype, 'data', live(() => c.texts++))
  let et: object = Node.prototype
  while (!Object.hasOwn(et, 'addEventListener')) et = Object.getPrototypeOf(et) as object
  patch(et, 'addEventListener', () => c.listenerAdds++)
  patch(et, 'removeEventListener', () => c.listenerRemoves++)
  return c
}

/** Everything but the work an update is allowed to do. */
const structure = (c: Counts): number => c.moves + c.inserts + c.removes + c.bulk

// ---------- a mounted chart ----------

type Chart = Process<Series, SeriesMsg>

interface Mounted {
  s: Chart
  root: HTMLElement
  marks(): Element[]
  dispose(): void
}

async function mounted(chart: (s: Chart) => VNode, args: SeriesArgs, marks: string): Promise<Mounted> {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const s = spawn(series, args, { initial: seeded(args) })
  const view = mount(root, chart(s))
  await tick()
  return {
    s,
    root,
    marks: () => [...root.querySelectorAll(marks)],
    dispose: () => {
      view[Symbol.dispose]()
      s[Symbol.dispose]()
      root.remove()
    },
  }
}

const seed = (values: number[]): SeriesArgs['seed'] => values.map((value, i) => ({ label: `r${i}`, value }))

// values under 100, so the axis top is 100 until something crosses it
const SIX = seed([42, 67, 31, 88, 54, 23])
const bars = (window = 8): Promise<Mounted> => mounted(BarChart, { window, seed: SIX }, 'g.bar')
const TWELVE = seed([40, 46, 43, 51, 58, 55, 62, 60, 49, 44, 47, 53])
const lines = (window = 24): Promise<Mounted> => mounted(LineChart, { window, seed: TWELVE }, 'g.line > line')

// ---------- the series ----------

describe('the series', () => {
  it('stores points by id in drawing order, and drops the oldest past its window', () => {
    let s = seeded({ window: 3, seed: seed([1, 2, 3]) })
    expect(s.ids).toStrictEqual([0, 1, 2])
    s = push(s, 'r3', 4, 3)
    expect(s.ids).toStrictEqual([1, 2, 3])
    expect(s.values).toStrictEqual({ 1: 2, 2: 3, 3: 4 })
    expect(s.labels).toStrictEqual({ 1: 'r1', 2: 'r2', 3: 'r3' })
    expect(s.next).toBe(4)
  })

  it('shares everything an update did not change', () => {
    const s = seeded({ window: 8, seed: SIX })
    const set = setValue(s, 2, 99)
    expect(set.ids).toBe(s.ids)
    expect(set.labels).toBe(s.labels)
    const gone = remove(s, 2)
    expect(gone.ids).toStrictEqual([0, 1, 3, 4, 5])
    expect(2 in gone.values || 2 in gone.labels).toBe(false)
  })

  it('ignores a set that changes nothing and a remove of an id it does not hold', async () => {
    const s = spawn(series, { window: 8, seed: SIX }, { initial: seeded({ window: 8, seed: SIX }) })
    await tick()
    const before = s()
    s.cast({ type: 'set', id: 0, value: 42 })
    s.cast({ type: 'set', id: 99, value: 1 })
    s.cast({ type: 'remove', id: 99 })
    await tick()
    expect(s()).toBe(before)
    s[Symbol.dispose]()
  })

  it('puts the axis top at the next 1, 2, 2.5, or 5 × 10ⁿ', () => {
    expect([niceMax([]), niceMax([0.4]), niceMax([88]), niceMax([101]), niceMax([176]), niceMax([240]), niceMax([501])])
      .toStrictEqual([1, 1, 100, 200, 200, 250, 1000])
    expect(ticks(100)).toStrictEqual([0, 25, 50, 75, 100])
    expect(scale(42, 100, 160)).toBe(67.2)
  })

  it('walks within its bounds', () => {
    expect(walk(50, 0.5)).toBe(50)
    expect(walk(94, 0.999)).toBe(95)
    expect(walk(6, 0)).toBe(5)
  })
})

// ---------- the bar chart ----------

describe('bar chart count budgets', () => {
  it('draws one group per bar, each bar a single height bound to its value', async () => {
    const b = await bars()
    expect(b.marks().length).toBe(6)
    expect(b.marks().map((g) => g.querySelector('rect')?.getAttribute('height')))
      .toStrictEqual(['67.2', '107.2', '49.6', '140.8', '86.4', '36.8'])
    expect(b.marks()[0]?.namespaceURI).toBe('http://www.w3.org/2000/svg')
    b.dispose()
  })

  it('changing one value writes exactly one attribute and wakes no structure', async () => {
    const b = await bars()
    const c = spyDom()
    const bindings = fxSince()
    b.s.cast({ type: 'set', id: 3, value: 90 })
    await tick()
    expect(c.attrs).toBe(1)
    expect(c.texts).toBe(0)
    expect(structure(c)).toBe(0)
    expect(bindings()).toEqual({ created: 0, rebound: 0, disposed: 0 }) // the keyed hole stayed asleep
    expect(b.marks()[3]?.querySelector('rect')?.getAttribute('height')).toBe('144')
    b.dispose()
  })

  it('appending a bar inserts exactly one node and writes nothing else', async () => {
    const b = await bars()
    const before = b.marks()
    const c = spyDom()
    const bindings = fxSince()
    b.s.cast({ type: 'push', label: 'r6', value: 50 })
    await tick()
    expect(c.inserts).toBe(1)
    expect(c.moves + c.removes + c.bulk).toBe(0)
    expect(c.attrs + c.texts).toBe(0) // the new bar is built detached
    expect(c.listenerAdds).toBe(1)
    // the new bar's height binding, and the six existing ones swapped in place
    expect(bindings()).toEqual({ created: 1, rebound: 6, disposed: 0 })
    expect(b.marks().slice(0, 6)).toStrictEqual(before)
    b.dispose()
  })

  it('removing the last bar removes exactly one node, moves none, and writes nothing', async () => {
    const b = await bars()
    const c = spyDom()
    b.s.cast({ type: 'remove', id: 5 })
    await tick()
    expect(c.removes).toBe(1)
    expect(c.moves + c.inserts + c.bulk).toBe(0)
    expect(c.attrs).toBe(0)
    expect(c.texts).toBe(0)
    expect(c.listenerRemoves).toBe(0)
    b.dispose()
  })

  it('removing a middle bar removes one node, moves none, and slides only the bars after it', async () => {
    const b = await bars()
    const before = b.marks()
    const c = spyDom()
    b.s.cast({ type: 'remove', id: 1 })
    await tick()
    expect(c.removes).toBe(1)
    expect(c.moves + c.inserts + c.bulk).toBe(0)
    expect(c.attrs).toBe(4) // one transform for each of the four bars to its right
    expect(c.texts).toBe(0)
    expect(b.marks()).toStrictEqual([before[0], ...before.slice(2)])
    expect(b.marks().map((g) => g.getAttribute('transform'))).toStrictEqual([0, 1, 2, 3, 4].map((i) => `translate(${barX(i)},0)`))
    b.dispose()
  })

  it('a value past the axis top rescales: every height and the four changed axis labels, no structure', async () => {
    const b = await bars()
    const c = spyDom()
    const bindings = fxSince()
    b.s.cast({ type: 'set', id: 0, value: 150 }) // the top goes from 100 to 200
    await tick()
    expect(c.attrs).toBe(6)
    expect(c.texts).toBe(4) // 0 stays 0; 25, 50, 75, 100 become 50, 100, 150, 200
    expect(structure(c)).toBe(0)
    expect(bindings()).toEqual({ created: 0, rebound: 0, disposed: 0 })
    b.dispose()
  })
})

// ---------- the line chart ----------

describe('line chart count budgets', () => {
  it('draws the line as one keyed segment per point after the first', async () => {
    const l = await lines()
    expect(l.marks().length).toBe(11)
    expect(l.marks()[0]?.getAttribute('y1')).toBe('96') // 160 − 40% of 160
    expect(l.marks()[0]?.getAttribute('y2')).toBe('86.4')
    l.dispose()
  })

  it('changing one value writes exactly two attributes: the ends of the two segments that meet there', async () => {
    const l = await lines()
    const c = spyDom()
    const bindings = fxSince()
    l.s.cast({ type: 'set', id: 5, value: 70 })
    await tick()
    expect(c.attrs).toBe(2)
    expect(c.texts).toBe(0)
    expect(structure(c)).toBe(0)
    expect(bindings()).toEqual({ created: 0, rebound: 0, disposed: 0 })
    expect(l.marks()[4]?.getAttribute('y2')).toBe('48')
    expect(l.marks()[5]?.getAttribute('y1')).toBe('48')
    l.dispose()
  })

  it('changing the newest value writes exactly one attribute', async () => {
    const l = await lines()
    const c = spyDom()
    l.s.cast({ type: 'set', id: 11, value: 70 })
    await tick()
    expect(c.attrs).toBe(1)
    expect(structure(c) + c.texts).toBe(0)
    l.dispose()
  })

  it('appending a point inserts exactly one node and writes nothing else', async () => {
    const l = await lines()
    const before = l.marks()
    const c = spyDom()
    const bindings = fxSince()
    l.s.cast({ type: 'push', label: '', value: 50 })
    await tick()
    expect(c.inserts).toBe(1)
    expect(c.moves + c.removes + c.bulk).toBe(0)
    expect(c.attrs + c.texts).toBe(0)
    // the new segment's two ends, and the eleven existing segments' two ends swapped in place
    expect(bindings()).toEqual({ created: 2, rebound: 22, disposed: 0 })
    expect(l.marks().slice(0, 11)).toStrictEqual(before)
    l.dispose()
  })

  it('a full window scrolls: one insert, one removal, one transform, and no moves', async () => {
    const l = await lines(12)
    const before = l.marks()
    const c = spyDom()
    l.s.cast({ type: 'push', label: '', value: 50 })
    await tick()
    expect(c.inserts).toBe(1)
    expect(c.removes).toBe(1)
    expect(c.moves + c.bulk).toBe(0)
    expect(c.attrs).toBe(1) // the group's transform
    expect(c.texts).toBe(0)
    expect(l.root.querySelector('g.line')?.getAttribute('transform')).toBe(`translate(${-lineX(1)},0)`)
    expect(l.marks().slice(0, 10)).toStrictEqual(before.slice(1))
    l.dispose()
  })

  it('removing the newest point removes exactly one node, moves none, and writes nothing', async () => {
    const l = await lines()
    const c = spyDom()
    l.s.cast({ type: 'remove', id: 11 })
    await tick()
    expect(c.removes).toBe(1)
    expect(c.moves + c.inserts + c.bulk).toBe(0)
    expect(c.attrs).toBe(0)
    expect(c.texts).toBe(0)
    l.dispose()
  })
})
