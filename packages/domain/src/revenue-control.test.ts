import { describe, expect, it } from 'vitest'
import {
  freeAiAllowance,
  normalizeRevenueTruth,
  revenueControlCheckout,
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
    ['TBANK', false, false],
    ['CLOUDPAYMENTS', false, false],
    ['TBANK', true, true],
    ['CLOUDPAYMENTS', true, true],
    ['YOOKASSA', true, false],
    ['NONE', true, false],
  ] as const)('fails checkout closed for provider=%s providerReady=%s', (provider, providerReady, ready) => {
    expect(revenueControlCheckout({ provider, providerReady })).toEqual({ provider, ready })
  })
})
