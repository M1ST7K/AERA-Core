import { describe, expect, it } from 'vitest'
import {
  freeAiAllowance,
  normalizeRevenueTruth,
  revenueControlCheckoutAuthority,
} from './revenue-control'

describe('Revenue Control authority invariants', () => {
  it('hides a Revenue Truth score when factors are absent', () => {
    expect(normalizeRevenueTruth({ score: 82, factors: [] })).toEqual({ score: null, factors: [] })
  })

  it('clamps Revenue Truth scores while preserving factors', () => {
    const result = normalizeRevenueTruth({
      score: 104.4,
      factors: [{ key: 'freshness', status: 'OK', label: 'CRM актуальна' }],
    })
    expect(result.score).toBe(100)
    expect(result.factors).toHaveLength(1)
  })

  it('computes free AI allowance from one authoritative limit and usage pair', () => {
    expect(freeAiAllowance(15, 4)).toEqual({ limit: 15, used: 4, remaining: 11 })
    expect(freeAiAllowance(15, 99).remaining).toBe(0)
  })

  it.each([
    [null, false, false, false],
    ['provider-a', false, false, false],
    ['provider-a', true, false, false],
    ['provider-a', false, true, false],
    ['provider-a', true, true, true],
  ] as const)(
    'fails checkout closed for providerCode=%s supported=%s ready=%s',
    (providerCode, providerSupported, providerReady, ready) => {
      expect(
        revenueControlCheckoutAuthority({ providerCode, providerSupported, providerReady }),
      ).toEqual({ providerCode, ready })
    },
  )
})
