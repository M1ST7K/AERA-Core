import { describe, expect, it } from 'vitest'

import {
  AI_CREDIT_RULES,
  aiCreditRules,
  aiRequestLimit,
  callCredits,
  defaultAiPackUnit,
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
  it('sells the approved prices with −20% for a prepaid year', () => {
    const rows = repricedCatalogPriceRows('2026-12-01T00:00:00.000Z')
    const month = Object.fromEntries(
      rows.planPrices
        .filter((row) => row.billingPeriod === 'MONTH')
        .map((row) => [row.planCode, row.amountMinor]),
    )
    expect(month).toEqual({ START: 149_000, BUSINESS: 499_000, PRO: 1_199_000 })
    expect(REPRICED_YEARLY_PLAN_PRICES_RUB).toEqual({
      START: 1_430_400,
      BUSINESS: 4_790_400,
      PRO: 11_510_400,
    })
    expect(rows.planPrices.every((row) => row.catalogVersion === '2026-12')).toBe(true)
  })

  it('sells the three credit packs; a yearly plan pays them for twelve months', () => {
    const rows = repricedCatalogPriceRows('2026-12-01T00:00:00.000Z')
    expect(
      rows.aiPackPrices.map((row) => [row.unitRequests, row.billingPeriod, row.amountMinor]),
    ).toEqual([
      [500, 'MONTH', 99_000],
      [500, 'YEAR', 1_188_000],
      [2_000, 'MONTH', 299_000],
      [2_000, 'YEAR', 3_588_000],
      [5_000, 'MONTH', 699_000],
      [5_000, 'YEAR', 8_388_000],
    ])
    expect(defaultAiPackUnit('2026-12')).toBe(500)
    expect(defaultAiPackUnit('2026-10')).toBe(1_000)
  })

  it('charges calls by audio length under versioned rules; a paid 2026-10 period keeps its rules', () => {
    const hour = 3_600_000
    expect(aiCreditRules('2026-10')).toBe(AI_CREDIT_RULES['2026-10'])
    expect(aiCreditRules('2026-12')).toBe(AI_CREDIT_RULES['2026-12'])
    // 2026-10: one credit per started minute, exactly as before.
    expect(callCredits(hour)).toBe(60)
    expect(callCredits(61_000)).toBe(2)
    expect(callCredits(null)).toBe(1)
    // 2026-12: 44 credits per audio hour plus 2 for the text analysis.
    const rules = AI_CREDIT_RULES['2026-12']
    expect(callCredits(hour, rules)).toBe(46)
    expect(callCredits(60_000, rules)).toBe(1 + 2)
    expect(callCredits(null, rules)).toBe(3)
    expect(rules.askAnswer).toBe(1)
    expect(rules.crmOperation).toBe(0)
    expect(callCredits(hour, rules)).toBeGreaterThan(rules.askAnswer)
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

  it('a plan with all its extra CRMs and smallest packs stays below the next plan', () => {
    for (const [index, code] of PLAN_CODES.slice(0, -1).entries()) {
      const next = REPRICED_PLAN_TERMS[PLAN_CODES[index + 1]!]
      const own = REPRICED_PLAN_TERMS[code]
      expect(own.crm + PLAN_ADDON_LIMITS[code].crm).toBeLessThan(next.crm)
      // The smallest credit pack keeps a plan with all its packs below the next plan.
      expect(own.aiRequests + PLAN_ADDON_LIMITS[code].aiRequestPacks * 500).toBeLessThan(
        next.aiRequests,
      )
    }
  })
})
