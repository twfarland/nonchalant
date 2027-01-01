// Readers of a derive that throws, followers of an effect with no deps of its
// own, and readers that dispose themselves mid-run.

import { describe, it, expect } from 'vitest'
import { source, effect, flush, untracked, binding, rebind } from '../src/graph.ts'
import { derive } from '../src/index.ts'

describe('an effect reading a derive that throws', () => {
  it('sees the error in its own body and recovers when the derive does', () => {
    const src = source({ n: 1 })
    const d = derive(() => {
      if (src().n < 0) throw new Error('neg')
      return src().n
    })
    const seen: (number | string)[] = []
    effect(() => {
      try {
        seen.push(d())
      } catch (e) {
        seen.push((e as Error).message)
      }
    })
    src.publish({ n: -1 })
    expect(() => flush()).not.toThrow()
    src.publish({ n: 5 })
    flush()
    expect(seen).toEqual([1, 'neg', 5])
  })

  it('subscribes even when the first read throws', () => {
    const src = source({ n: -1 })
    const d = derive(() => {
      if (src().n < 0) throw new Error('neg')
      return src().n
    })
    const seen: (number | string)[] = []
    effect(() => {
      try {
        seen.push(d())
      } catch (e) {
        seen.push((e as Error).message)
      }
    })
    src.publish({ n: 3 })
    flush()
    expect(seen).toEqual(['neg', 3])
  })

  it('propagates through a derive of the failing derive, and keeps throwing on every read until it recovers', () => {
    const src = source({ n: 1 })
    const d = derive(() => {
      if (src().n < 0) throw new Error('neg')
      return src().n
    })
    const d2 = derive(() => d() * 10)
    const seen: (number | string)[] = []
    effect(() => {
      try {
        seen.push(d2())
      } catch (e) {
        seen.push((e as Error).message)
      }
    })
    src.publish({ n: -1 })
    flush()
    expect(() => d2()).toThrow('neg')
    expect(() => d2()).toThrow('neg')
    src.publish({ n: 2 })
    flush()
    expect(seen).toEqual([10, 'neg', 20])
    expect(d2()).toBe(20)
  })

  it('wakes once per change, not once per read, while the derive keeps failing', () => {
    const src = source({ n: 1, other: 0 })
    const d = derive(() => {
      if (src().n < 0) throw new Error('neg')
      return src().n
    })
    let runs = 0
    effect(() => {
      runs++
      try {
        d()
      } catch {
        // the body sees it
      }
    })
    src.publish({ n: -1, other: 0 })
    flush()
    src.publish({ n: -2, other: 0 })
    flush()
    expect(runs).toBe(3)
  })
})

describe('a binding followed by an untracked binding', () => {
  it('stays live after the follower wakes, though it reads nothing itself', () => {
    const s = source({ n: 1 })
    const a = binding(() =>
      untracked(() => {
        binding(() => void s().n)
      }),
    )
    s.publish({ n: 2 })
    flush()
    let rebound = 0
    rebind(a, () => {
      rebound++
    })
    expect(rebound).toBe(1)
  })
})

describe('a reader that disposes itself mid-run', () => {
  it('opens no new subscriptions with the reads after its disposal', () => {
    const a = source({ n: 1 })
    const b = source({ n: 1 })
    let runs = 0
    let stop: (() => void) | undefined
    stop = effect(() => {
      runs++
      void a().n
      if (runs === 2) {
        stop?.()
        void b().n
      }
    })
    a.publish({ n: 2 })
    flush()
    b.publish({ n: 2 })
    a.publish({ n: 3 })
    flush()
    expect(runs).toBe(2)
  })
})
