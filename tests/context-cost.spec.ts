/** Arithmetic benchmark only: no provider calls, credentials, or claimed production savings.
 * Rates are the two anonymized CNY price bands observed in the 2026-11-09..15 usage export.
 * See docs/017-context-cost.md for scope, break-even conditions, and rollout measurements.
 */
import { describe, expect, it } from 'vitest'

type Rates = { hit: number; miss: number; output: number }
type Usage = { hit: number; miss: number; output?: number; tools?: number }
const bands: Rates[] = [{ hit: 0.02, miss: 1, output: 4 }, { hit: 0.04, miss: 2, output: 8 }]
const bill = (rates: Rates, usage: Usage) =>
  (rates.hit * usage.hit + rates.miss * usage.miss + rates.output * (usage.output ?? 0)) / 1_000_000 + (usage.tools ?? 0)

function compare(rates: Rates, requests: number, options: {
  long?: number; short?: number; warmHitFraction?: number; coldRequests?: number; extra?: Usage;
  shared?: Usage
} = {}) {
  const { long = 500_000, short = 20_000, warmHitFraction = 1, coldRequests = 1, extra, shared } = options
  const cold = Math.min(requests, coldRequests), warm = requests - cold
  const common = shared ? requests * bill(rates, shared) : 0
  return {
    keep: requests * bill(rates, { hit: long, miss: 0 }) + common,
    reset: cold * bill(rates, { hit: 0, miss: short })
      + warm * bill(rates, { hit: short * warmHitFraction, miss: short * (1 - warmHitFraction) })
      + (extra ? bill(rates, extra) : 0) + common,
  }
}

describe.each(bands)('cache-aware context cost at CNY $hit/$miss/$output per million', rates => {
  it('does not equate a 96% input reduction with immediate money saved', () => {
    const first = compare(rates, 1)
    expect(first.reset).toBeCloseTo(first.keep * 2, 12)
    const second = compare(rates, 2)
    expect(second.reset).toBeGreaterThan(second.keep)
    const third = compare(rates, 3)
    expect(third.reset).toBeLessThan(third.keep)
  })

  it('charges a second cold request when the common prefix has not been persisted yet', () => {
    const fourth = compare(rates, 4, { coldRequests: 2 })
    expect(fourth.reset).toBeGreaterThan(fourth.keep)
    const fifth = compare(rates, 5, { coldRequests: 2 })
    expect(fifth.reset).toBeLessThan(fifth.keep)
  })

  it('finds no savings from resetting every request or from only 50% warm cache hits', () => {
    for (const count of [1, 2, 8, 32, 1_000]) {
      const repeatedCold = compare(rates, count, { warmHitFraction: 0 })
      expect(repeatedCold.reset).toBeCloseTo(repeatedCold.keep * 2, 10)
      const halfHit = compare(rates, count, { warmHitFraction: 0.5 })
      expect(halfHit.reset).toBeGreaterThan(halfHit.keep)
    }
  })

  it('has a 51.02% minimum warm hit fraction before any long-run advantage in this example', () => {
    const minimum = (20_000 * rates.miss - 500_000 * rates.hit) / (20_000 * (rates.miss - rates.hit))
    expect(minimum).toBeCloseTo(25 / 49, 12)
    const below = compare(rates, 1_000, { warmHitFraction: minimum - 0.01 })
    const above = compare(rates, 1_000, { warmHitFraction: minimum + 0.01 })
    expect(below.reset).toBeGreaterThan(below.keep)
    expect(above.reset).toBeLessThan(above.keep)
  })

  it('charges extra summary input and output rather than treating a paid summary as free', () => {
    // Summarizing the old prefix while it is cached adds one warm read and 2k generated tokens.
    const extra = { hit: 500_000, miss: 0, output: 2_000 }
    const third = compare(rates, 3, { extra })
    const fourth = compare(rates, 4, { extra })
    expect(third.reset).toBeGreaterThan(third.keep)
    expect(fourth.reset).toBeLessThan(fourth.keep)
    // If the summarizer cannot reuse that prefix, recovery of its cost takes 55 requests.
    const coldSummary = { hit: 0, miss: 500_000, output: 2_000 }
    expect(compare(rates, 54, { extra: coldSummary }).reset).toBeGreaterThan(compare(rates, 54).keep)
    expect(compare(rates, 55, { extra: coldSummary }).reset).toBeLessThan(compare(rates, 55).keep)
  })

  it('charges historical lookups, extra outputs, and external tools to the optimized path', () => {
    const extra = { hit: 0, miss: 20_000, output: 1_000, tools: 0.005 }
    expect(compare(rates, 3, { extra }).reset).toBeCloseTo(compare(rates, 3).reset + bill(rates, extra), 12)
    expect(compare(rates, 3, { extra }).reset).toBeGreaterThan(compare(rates, 3).keep)
  })

  it('keeps shared system/tool prefix, new input and normal output in both totals', () => {
    const base = compare(rates, 8)
    const shared = { hit: 10_000, miss: 1_000, output: 500 }
    const all = compare(rates, 8, { shared })
    expect(all.keep).toBeCloseTo(base.keep + 8 * bill(rates, shared), 12)
    expect(all.reset).toBeCloseTo(base.reset + 8 * bill(rates, shared), 12)
    expect(all.keep - all.reset).toBeCloseTo(base.keep - base.reset, 12)
    // Equal costs cancel in the absolute delta, but must not inflate the claimed percentage saving.
    expect((all.keep - all.reset) / all.keep).toBeLessThan((base.keep - base.reset) / base.keep)
  })
})

it('reproduces the published CNY example without assuming real traffic or a provider cache guarantee', () => {
  const rates = bands[1]!
  const totals = [1, 2, 3, 8, 32].map(requests => compare(rates, requests))
  expect(totals.map(row => row.keep)).toEqual([0.02, 0.04, 0.06, 0.16, 0.64])
  expect(totals.map(row => Number(row.reset.toFixed(6)))).toEqual([0.04, 0.0408, 0.0416, 0.0456, 0.0648])
  expect(compare(rates, 8, { warmHitFraction: 0.9 }).reset).toBeCloseTo(0.07304, 12)
})
