import { describe, expect, it } from 'vitest'
import {
  ANNUAL_DISCOUNT_BPS,
  BILLING_CURRENCIES,
  CANONICAL_MONTHLY_PLAN_PRICES,
  PROPOSED_AI_ADDON,
  annualPriceMinor,
  canonicalPlanPriceMinor,
  isBillingCurrency,
} from './billing-catalog'

describe('Revenue Control billing catalog', () => {
  it('keeps only RUB and USD live', () => {
    expect(BILLING_CURRENCIES).toEqual(['RUB', 'USD'])
    expect(isBillingCurrency('RUB')).toBe(true)
    expect(isBillingCurrency('USD')).toBe(true)
    expect(isBillingCurrency('EUR')).toBe(false)
    expect(isBillingCurrency('GBP')).toBe(false)
    expect(isBillingCurrency('AED')).toBe(false)
  })

  it('locks the approved monthly prices without FX conversion', () => {
    expect(CANONICAL_MONTHLY_PLAN_PRICES).toEqual({
      RUB: { START: 299_000, BUSINESS: 699_000, PRO: 1_499_000 },
      USD: { START: 4_900, BUSINESS: 11_900, PRO: 24_900 },
    })
  })

  it('applies exactly the approved 10 percent annual discount', () => {
    expect(ANNUAL_DISCOUNT_BPS).toBe(1_000)
    expect(canonicalPlanPriceMinor('RUB', 'START', 'YEAR')).toBe(3_229_200)
    expect(canonicalPlanPriceMinor('RUB', 'BUSINESS', 'YEAR')).toBe(7_549_200)
    expect(canonicalPlanPriceMinor('RUB', 'PRO', 'YEAR')).toBe(16_189_200)
    expect(canonicalPlanPriceMinor('USD', 'START', 'YEAR')).toBe(52_920)
    expect(canonicalPlanPriceMinor('USD', 'BUSINESS', 'YEAR')).toBe(128_520)
    expect(canonicalPlanPriceMinor('USD', 'PRO', 'YEAR')).toBe(268_920)
    expect(() => annualPriceMinor(0)).toThrow(/positive integer/)
  })

  it('keeps the +1000 / 990 RUB AI add-on proposed and unsellable', () => {
    expect(PROPOSED_AI_ADDON).toEqual({
      status: 'PROPOSED',
      sellable: false,
      unitRequests: 1_000,
      currency: 'RUB',
      monthlyAmountMinor: 99_000,
    })
  })
})
