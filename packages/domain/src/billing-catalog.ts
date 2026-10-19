import type { BillingPeriod, PlanCode } from './billing'

export const BILLING_CURRENCIES = ['RUB', 'USD'] as const
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number]

export function isBillingCurrency(value: unknown): value is BillingCurrency {
  return BILLING_CURRENCIES.includes(value as BillingCurrency)
}

/**
 * Revenue Control sells fixed local prices. There is deliberately no runtime FX conversion.
 * Amounts are integer minor units: kopecks for RUB, cents for USD.
 */
export const CANONICAL_MONTHLY_PLAN_PRICES = {
  RUB: {
    START: 299_000,
    BUSINESS: 699_000,
    PRO: 1_499_000,
  },
  USD: {
    START: 4_900,
    BUSINESS: 11_900,
    PRO: 24_900,
  },
} as const satisfies Record<BillingCurrency, Record<PlanCode, number>>

export const ANNUAL_DISCOUNT_BPS = 1_000

/** 12 monthly prices minus 10%, kept in integer minor units. */
export function annualPriceMinor(monthlyMinor: number): number {
  if (!Number.isInteger(monthlyMinor) || monthlyMinor <= 0)
    throw new Error('Monthly price must be a positive integer minor-unit amount')
  return Math.round((monthlyMinor * 12 * (10_000 - ANNUAL_DISCOUNT_BPS)) / 10_000)
}

export function canonicalPlanPriceMinor(
  currency: BillingCurrency,
  plan: PlanCode,
  period: BillingPeriod,
): number {
  const monthly = CANONICAL_MONTHLY_PLAN_PRICES[currency][plan]
  return period === 'MONTH' ? monthly : annualPriceMinor(monthly)
}

/**
 * Commercial proposal only. It is intentionally not part of any sellable checkout/catalog row.
 * Historical +500 / 349 RUB packs remain readable for existing subscriptions.
 */
export const PROPOSED_AI_ADDON = {
  status: 'PROPOSED',
  sellable: false,
  unitRequests: 1_000,
  currency: 'RUB',
  monthlyAmountMinor: 99_000,
} as const
