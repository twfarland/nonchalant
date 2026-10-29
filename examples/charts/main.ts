// The page: two series, a ticker that feeds the line, and a MutationObserver
// per chart that reports the DOM writes its last update made. charts.test.ts
// asserts the same counts in CI.

import { cell, spawn } from '@nonchalant/core'
import { mount } from '@nonchalant/dom'
import { seeded, series, walk, type SeriesArgs } from './charts.ts'
import { App, BAR_CAP, LINE_WINDOW, regionFor, type Writes } from './view.ts'

const TICK_MS = 700

const barArgs: SeriesArgs = {
  window: BAR_CAP,
  seed: [42, 67, 31, 88, 54, 23].map((value, id) => ({ label: regionFor(id), value })),
}
const lineArgs: SeriesArgs = {
  window: LINE_WINDOW,
  seed: [40, 46, 43, 51, 58, 55, 62, 60, 49, 44, 47, 53].map((value) => ({ label: '', value })),
}

const bars = spawn(series, barArgs, { initial: seeded(barArgs) })
const line = spawn(series, lineArgs, { initial: seeded(lineArgs) })

const playing = cell(true)
const writes = { bars: cell<Writes>(null), line: cell<Writes>(null) }

mount(document.getElementById('app')!, App({ bars, line, playing, writes }))

// one callback per batch of mutations, which is one update
function observe(svg: Element, sink: (w: Writes) => void): void {
  new MutationObserver((records) => {
    const w = { attrs: 0, texts: 0, added: 0, removed: 0 }
    for (const r of records) {
      switch (r.type) {
        case 'attributes':
          w.attrs++
          break
        case 'characterData':
          w.texts++
          break
        case 'childList':
          w.added += r.addedNodes.length
          w.removed += r.removedNodes.length
          break
      }
    }
    sink(w)
  }).observe(svg, { subtree: true, attributes: true, characterData: true, childList: true })
}

const [barSvg, lineSvg] = document.querySelectorAll('svg.chart')
if (barSvg !== undefined) observe(barSvg, (w) => writes.bars.cast(w))
if (lineSvg !== undefined) observe(lineSvg, (w) => writes.line.cast(w))

setInterval(() => {
  if (!playing()) return
  const s = line()
  const last = s.values[s.ids.at(-1) ?? -1] ?? 50
  line.cast({ type: 'push', label: '', value: walk(last, Math.random()) })
}, TICK_MS)
