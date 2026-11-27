import { describe, expect, it } from 'vitest'

import {
  AI_CREDIT_RULES,
  aiCreditRules,
  aiRequestLimit,
  callCredits,
  defaultAiPackUnit,
  addonsWithinPlan,
  planAddonCaps,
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

  it('limits 2026-12 plans only by CRMs and credits: no seats', () => {
    expect(REPRICED_PLAN_TERMS).toEqual({
      START: { crm: 2, aiRequests: 500 },
      BUSINESS: { crm: 5, aiRequests: 2_000 },
      PRO: { crm: 15, aiRequests: 6_000 },
    })
    expect(planAiAllowance('2026-12', 'PRO')).toBe(6_000)
    expect(planConnectionLimit('START', 1, '2026-12')).toBe(3)
    expect(planSeatAllowance('2026-12', 'BUSINESS')).toBeNull()
    expect(planSeatAllowance('2026-10', 'BUSINESS')).toBeNull()
    expect(planConnectionLimit('BUSINESS', 0)).toBe(PLAN_TERMS.BUSINESS.crm)
    expect(
      aiRequestLimit({
        planCode: 'BUSINESS',
        aiRequestPacks: 2,
        requestsPerPack: 500,
        operatorUnlimited: false,
        catalog: '2026-12',
      }),
    ).toBe(3_000)
  })

  it('plans never overlap: a plan with its most add-ons stays below the next base', () => {
    const packs = [500, 2_000, 5_000]
    for (const [index, code] of PLAN_CODES.slice(0, -1).entries()) {
      const own = REPRICED_PLAN_TERMS[code]
      const next = REPRICED_PLAN_TERMS[PLAN_CODES[index + 1]!]
      const crm = planAddonCaps('2026-12', code).crm
      expect(own.crm + crm).toBeLessThan(next.crm)
      expect(own.crm + crm + 1).toBeGreaterThanOrEqual(next.crm)
      for (const unit of packs) {
        const cap = planAddonCaps('2026-12', code, unit).aiRequestPacks
        expect(own.aiRequests + cap * unit).toBeLessThan(next.aiRequests)
        expect(own.aiRequests + (cap + 1) * unit).toBeGreaterThanOrEqual(next.aiRequests)
        expect(
          addonsWithinPlan(
            code,
            { crm, aiRequestPacks: cap },
            { catalog: '2026-12', packUnit: unit },
          ),
        ).toBe(true)
        expect(
          addonsWithinPlan(
            code,
            { crm: 0, aiRequestPacks: cap + 1 },
            { catalog: '2026-12', packUnit: unit },
          ),
        ).toBe(false)
      }
      expect(
        addonsWithinPlan(code, { crm: crm + 1, aiRequestPacks: 0 }, { catalog: '2026-12' }),
      ).toBe(false)
    }
    // The options this gives each plan.
    expect(packs.map((unit) => planAddonCaps('2026-12', 'START', unit).aiRequestPacks)).toEqual([
      2, 0, 0,
    ])
    expect(packs.map((unit) => planAddonCaps('2026-12', 'BUSINESS', unit).aiRequestPacks)).toEqual([
      7, 1, 0,
    ])
    expect(planAddonCaps('2026-12', 'START').crm).toBe(2)
    expect(planAddonCaps('2026-12', 'BUSINESS').crm).toBe(9)
    expect(planAddonCaps('2026-12', 'PRO', 5_000)).toEqual({ crm: 999, aiRequestPacks: 999 })
  })
})
