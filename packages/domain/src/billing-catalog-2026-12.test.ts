import { describe, expect, it } from 'vitest'

import {
  aiRequestLimit,
  PLAN_ADDON_LIMITS,
  PLAN_CODES,
  planAiAllowance,
  planConnectionLimit,
  planSeatAllowance,
  PLAN_TERMS,
  REPRICED_PLAN_TERMS,
  REPRICED_YEARLY_PLAN_PRICES_RUB,
  repricedCatalogPriceRows,
} from './billing'

describe('2026-12 price list', () => {
  it('sells the approved prices with the same 10% yearly discount', () => {
    const rows = repricedCatalogPriceRows('2026-12-01T00:00:00.000Z')
    const month = Object.fromEntries(
      rows.planPrices
        .filter((row) => row.billingPeriod === 'MONTH')
        .map((row) => [row.planCode, row.amountMinor]),
    )
    expect(month).toEqual({ START: 149_000, BUSINESS: 499_000, PRO: 1_199_000 })
    expect(REPRICED_YEARLY_PLAN_PRICES_RUB).toEqual({
      START: 1_609_200,
      BUSINESS: 5_389_200,
      PRO: 12_949_200,
    })
    expect(rows.planPrices.every((row) => row.catalogVersion === '2026-12')).toBe(true)
  })

  it('keeps the 1 000-request pack at its 2026-10 price and adds no new packs', () => {
    const rows = repricedCatalogPriceRows('2026-12-01T00:00:00.000Z')
    expect(
      rows.aiPackPrices.map((row) => [row.unitRequests, row.billingPeriod, row.amountMinor]),
    ).toEqual([
      [1_000, 'MONTH', 99_000],
      [1_000, 'YEAR', 1_069_200],
    ])
  })

  it('gives 2026-12 plans their seats, sources and AI requests; 2026-10 keeps its own', () => {
    expect(REPRICED_PLAN_TERMS).toEqual({
      START: { seats: 5, crm: 2, aiRequests: 500 },
      BUSINESS: { seats: 50, crm: 5, aiRequests: 2_000 },
      PRO: { seats: 100, crm: 15, aiRequests: 6_000 },
    })
    expect(planAiAllowance('2026-12', 'PRO')).toBe(6_000)
    expect(planConnectionLimit('START', 1, '2026-12')).toBe(3)
    expect(planSeatAllowance('2026-12', 'BUSINESS')).toBe(50)
    expect(planSeatAllowance('2026-10', 'BUSINESS')).toBeNull()
    expect(planConnectionLimit('BUSINESS', 0)).toBe(PLAN_TERMS.BUSINESS.crm)
    expect(
      aiRequestLimit({
        planCode: 'BUSINESS',
        aiRequestPacks: 2,
        operatorUnlimited: false,
        catalog: '2026-12',
      }),
    ).toBe(4_000)
  })

  it('a plan with all its add-ons still stays below the next plan', () => {
    for (const [index, code] of PLAN_CODES.slice(0, -1).entries()) {
      const next = REPRICED_PLAN_TERMS[PLAN_CODES[index + 1]!]
      const own = REPRICED_PLAN_TERMS[code]
      expect(own.crm + PLAN_ADDON_LIMITS[code].crm).toBeLessThan(next.crm)
      expect(own.aiRequests + PLAN_ADDON_LIMITS[code].aiRequestPacks * 1_000).toBeLessThan(
        next.aiRequests,
      )
    }
  })
})
