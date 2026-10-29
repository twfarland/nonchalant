// The charts, as keyed SVG marks. Each structural hole maps ids to marks and
// reads nothing else; each mark binds its own geometry to `values[id]` and to
// the axis top. So a changed value wakes one mark, a new point builds one
// node, and a removed point takes one away (charts.test.ts counts each).

import { derive } from '@nonchalant/core'
import type { Process, VNode } from '@nonchalant/core'
import { h } from '@nonchalant/dom'
import { button, div, h2, span } from '@nonchalant/dom/tags'
import { niceMax, scale, ticks, valuesOf, walk, type Series, type SeriesMsg } from './charts.ts'

type Chart = Process<Series, SeriesMsg>

/** DOM writes seen under one chart in its last update, counted by a MutationObserver (main.ts). */
export type Writes = { attrs: number; texts: number; added: number; removed: number } | null

export const BAR_CAP = 8
export const LINE_WINDOW = 24

const PLOT_H = 160
const BAR_STEP = 56
const BAR_W = 40
const LINE_STEP = 20
const GUTTER = 36

export const barX = (i: number): number => i * BAR_STEP + (BAR_STEP - BAR_W) / 2
export const lineX = (id: number): number => id * LINE_STEP

const yOf = (value: number, top: number): number => PLOT_H - scale(value, top, PLOT_H)

const label = (n: number): string => String(Math.round(n * 10) / 10)

const REGIONS = ['north', 'south', 'east', 'west', 'core', 'edge', 'lab', 'dock']

export const regionFor = (id: number): string => REGIONS[id % REGIONS.length] as string

// ---------- components ----------

/** Gridlines at fixed heights; only their labels follow the axis top. */
function Grid(top: Process<number>, width: number): VNode {
  return h('g', { class: 'grid' },
    ticks(1).map((f, i) =>
      h('g', { transform: `translate(0,${PLOT_H - f * PLOT_H})` },
        h('line', { x1: 0, x2: width, y1: 0, y2: 0 }),
        h('text', { x: -6, y: 4 }, () => label(ticks(top())[i] ?? 0)))))
}

/** One bar: its column is placed by position, and only its height reads the value. */
function Bar(s: Chart, top: Process<number>, id: number, i: number, name: string): VNode {
  return h('g', { key: id, class: 'bar', transform: `translate(${barX(i)},0)`, onclick: () => s.cast({ type: 'remove', id }) },
    // flipped about the baseline, so the bar grows up from a fixed y: a value is one attribute
    h('rect', { width: BAR_W, y: -PLOT_H, transform: 'scale(1,-1)', height: () => scale(s().values[id] ?? 0, top(), PLOT_H) }),
    h('text', { x: BAR_W / 2, y: PLOT_H + 16 }, name))
}

export function BarChart(s: Chart): VNode {
  const top = derive(() => niceMax(valuesOf(s())))
  const width = BAR_CAP * BAR_STEP
  return h('svg', { class: 'chart', viewBox: `${-GUTTER} -10 ${width + GUTTER} ${PLOT_H + 32}` },
    Grid(top, width),
    h('g', {}, () => s().ids.map((id, i) => Bar(s, top, id, i, s().labels[id] ?? ''))))
}

/** The stretch of line from point `a` to point `b`, keyed by `b`: each end reads only its own point. */
function Segment(s: Chart, top: Process<number>, a: number, b: number): VNode {
  return h('line', {
    key: b,
    x1: lineX(a),
    x2: lineX(b),
    y1: () => yOf(s().values[a] ?? 0, top()),
    y2: () => yOf(s().values[b] ?? 0, top()),
  })
}

export function LineChart(s: Chart): VNode {
  const top = derive(() => niceMax(valuesOf(s())))
  const width = (LINE_WINDOW - 1) * LINE_STEP
  return h('svg', { class: 'chart', viewBox: `${-GUTTER} -10 ${width + GUTTER} ${PLOT_H + 20}` },
    Grid(top, width),
    // x is fixed per id; the window scrolls by moving the group, one attribute per scroll
    h('g', { class: 'line', transform: () => `translate(${-lineX(s().ids[0] ?? 0)},0)` },
      () => {
        const ids = s().ids
        return ids.slice(1).map((b, i) => Segment(s, top, ids[i] as number, b))
      }))
}

function Meter(w: Process<Writes>): VNode {
  return div({ class: 'meter' }, () => {
    const c = w()
    if (c === null) return 'DOM writes in the last update: none yet'
    return `DOM writes in the last update: ${c.attrs} attribute · ${c.texts} text · ${c.added} added · ${c.removed} removed`
  })
}

function BarPanel(s: Chart, w: Process<Writes>): VNode {
  const pick = (): number | undefined => {
    const ids = s().ids
    return ids[Math.floor(Math.random() * ids.length)]
  }
  const change = (): void => {
    const id = pick()
    if (id !== undefined) s.cast({ type: 'set', id, value: walk(s().values[id] ?? 50, Math.random(), 40) })
  }
  const spike = (): void => {
    const id = pick()
    if (id !== undefined) s.cast({ type: 'set', id, value: niceMax(valuesOf(s())) * 2 })
  }
  return div({ class: 'panel' },
    h2({}, 'Load by region ', span({ class: 'muted' }, '— click a bar to remove it')),
    BarChart(s),
    div({ class: 'row' },
      button({ onclick: change }, 'change one value'),
      button({ onclick: () => s.cast({ type: 'push', label: regionFor(s().next), value: walk(50, Math.random(), 40) }) }, 'add a bar'),
      button({ onclick: spike }, 'spike one (rescales)')),
    Meter(w))
}

function LinePanel(s: Chart, playing: Process<boolean, boolean>, w: Process<Writes>): VNode {
  const nudge = (): void => {
    const id = s().ids.at(-1)
    if (id !== undefined) s.cast({ type: 'set', id, value: walk(s().values[id] ?? 50, Math.random(), 30) })
  }
  return div({ class: 'panel' },
    h2({}, 'Latency, last 24 ticks'),
    LineChart(s),
    div({ class: 'row' },
      button({ onclick: () => playing.cast(!playing()) }, () => (playing() ? 'pause' : 'resume')),
      button({ onclick: nudge }, 'nudge the newest point')),
    Meter(w))
}

// ---------- the app ----------

export type Dashboard = {
  bars: Chart
  line: Chart
  playing: Process<boolean, boolean>
  writes: { bars: Process<Writes>; line: Process<Writes> }
}

export function App(d: Dashboard): VNode {
  return div({ class: 'charts' },
    BarPanel(d.bars, d.writes.bars),
    LinePanel(d.line, d.playing, d.writes.line))
}
