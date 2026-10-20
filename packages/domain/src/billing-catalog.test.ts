import { describe, expect, it } from 'vitest'
import {
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  CANONICAL_MONTHLY_PLAN_PRICES_USD,
  CANONICAL_YEARLY_PLAN_PRICES_RUB,
  CANONICAL_YEARLY_PLAN_PRICES_USD,
  CATALOG_CURRENCY_STATUS,
  INACTIVE_CATALOG_CURRENCIES,
  AI_REQUEST_PACK_SIZE,
  CANONICAL_MONTHLY_ADDON_PRICES_RUB,
  activePriceForPlan,
  canonicalPlanPriceMinor,
  type PlanPrice,
} from './billing'

const at = new Date('2026-10-19T00:00:00.000Z')

function price(id: string, currency: 'RUB' | 'USD', amountMinor: number): PlanPrice {
  return {
    id,
    planId: 'plan_start',
    currency,
    amountMinor,
    billingPeriod: 'MONTH',
    activeFrom: '2026-10-01T00:00:00.000Z',
    activeUntil: null,
    createdAt: '2026-10-01T00:00:00.000Z',
  }
}

describe('Revenue Control billing catalog', () => {
  it('locks approved RUB and USD monthly prices', () => {
    expect(CANONICAL_MONTHLY_PLAN_PRICES_RUB).toEqual({
      START: 299_000,
      BUSINESS: 699_000,
      PRO: 1_499_000,
    })
    expect(CANONICAL_MONTHLY_PLAN_PRICES_USD).toEqual({
      START: 4_900,
      BUSINESS: 11_900,
      PRO: 24_900,
    })
  })

  it('applies exactly ten percent annual discount without FX', () => {
    expect(CANONICAL_YEARLY_PLAN_PRICES_RUB).toEqual({
      START: 3_229_200,
      BUSINESS: 7_549_200,
      PRO: 16_189_200,
    })
    expect(CANONICAL_YEARLY_PLAN_PRICES_USD).toEqual({
      START: 52_920,
      BUSINESS: 128_520,
      PRO: 268_920,
    })
    expect(canonicalPlanPriceMinor('BUSINESS', 'USD', 'YEAR')).toBe(128_520)
    expect(canonicalPlanPriceMinor('BUSINESS', 'RUB', 'YEAR')).toBe(7_549_200)
  })

  it('selects active plan prices by currency instead of mixing catalogs', () => {
    const prices = [price('rub', 'RUB', 299_000), price('usd', 'USD', 4_900)]
    expect(activePriceForPlan(prices, 'plan_start', 'MONTH', at, 'RUB')?.id).toBe('rub')
    expect(activePriceForPlan(prices, 'plan_start', 'MONTH', at, 'USD')?.id).toBe('usd')
  })

  it('names GBP/EUR/AED as inactive catalog currencies without live checkout', () => {
    expect(INACTIVE_CATALOG_CURRENCIES).toEqual(['GBP', 'EUR', 'AED'])
    expect(CATALOG_CURRENCY_STATUS).toEqual({
      RUB: 'live',
      USD: 'live',
      GBP: 'inactive',
      EUR: 'inactive',
      AED: 'inactive',
    })
  })

  it('sells the AI pack as 1000 requests a month for 990 RUB', () => {
    expect(AI_REQUEST_PACK_SIZE).toBe(1_000)
    expect(CANONICAL_MONTHLY_ADDON_PRICES_RUB.AI_REQUEST_PACK).toBe(99_000)
  })
})
