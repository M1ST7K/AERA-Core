import { describe, expect, it } from 'vitest'
import {
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  activeIntegrationSlotPrice,
  activePriceForPlan,
  assertCheckoutSlotSelection,
  assertRefundBounds,
  assertSubscriptionItemPricing,
  assertSubscriptionTransition,
  subscriptionTransitionAllowed,
  type IntegrationSlotPrice,
  type PlanPrice,
} from './billing'

const now = new Date('2026-10-11T00:00:00.000Z')

const planPrice = (overrides: Partial<PlanPrice> = {}): PlanPrice => ({
  id: 'price_start_2026_10',
  planId: 'plan_start',
  currency: 'RUB',
  amountMinor: 299_000,
  billingPeriod: 'MONTH',
  activeFrom: '2026-10-01T00:00:00.000Z',
  activeUntil: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  ...overrides,
})

const slotPrice = (overrides: Partial<IntegrationSlotPrice> = {}): IntegrationSlotPrice => ({
  id: 'price_slot_1_2026_10',
  currency: 'RUB',
  amountMinor: 1,
  billingPeriod: 'MONTH',
  unitSlots: 1,
  activeFrom: '2026-10-01T00:00:00.000Z',
  activeUntil: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  ...overrides,
})

describe('billing domain', () => {
  it('keeps the approved monthly RUB base prices canonical', () => {
    expect(CANONICAL_MONTHLY_PLAN_PRICES_RUB).toEqual({
      START: 299_000,
      BUSINESS: 699_000,
      PRO: 1_499_000,
    })
  })

  it('resolves one active versioned base-plan price', () => {
    const selected = activePriceForPlan(
      [planPrice({ activeUntil: '2026-10-01T00:00:00.000Z' }), planPrice({ id: 'price_current' })],
      'plan_start',
      'MONTH',
      now,
    )
    expect(selected?.id).toBe('price_current')
  })

  it('rejects overlapping active base-plan price versions', () => {
    expect(() =>
      activePriceForPlan(
        [planPrice({ id: 'price_a' }), planPrice({ id: 'price_b' })],
        'plan_start',
        'MONTH',
        now,
      ),
    ).toThrow(/Multiple active prices/)
  })

  it('models one paid integration unit without inventing a canonical amount', () => {
    expect(activeIntegrationSlotPrice([slotPrice()], 'MONTH', now)?.id).toBe(
      'price_slot_1_2026_10',
    )
  })

  it('enforces BASE_PLAN and CRM_SLOT price-reference shape', () => {
    expect(() =>
      assertSubscriptionItemPricing({
        type: 'BASE_PLAN',
        planPriceId: 'price_start',
        integrationSlotPriceId: null,
        quantity: 1,
      }),
    ).not.toThrow()

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price',
        quantity: 10,
      }),
    ).not.toThrow()

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price',
        quantity: 11,
      }),
    ).toThrow(/cannot exceed 10/)
  })

  it('allows base-only checkout and requires price authority when paid slots are selected', () => {
    expect(() =>
      assertCheckoutSlotSelection({
        integrationSlotPriceId: null,
        integrationSlotQuantity: 0,
      }),
    ).not.toThrow()

    expect(() =>
      assertCheckoutSlotSelection({
        integrationSlotPriceId: 'slot_price',
        integrationSlotQuantity: 3,
      }),
    ).not.toThrow()

    expect(() =>
      assertCheckoutSlotSelection({
        integrationSlotPriceId: null,
        integrationSlotQuantity: 1,
      }),
    ).toThrow(/requires an integration-slot price/)
  })

  it('allows lifecycle recovery but rejects backwards trial transitions', () => {
    expect(subscriptionTransitionAllowed('NONE', 'TRIALING')).toBe(true)
    expect(subscriptionTransitionAllowed('TRIALING', 'ACTIVE')).toBe(true)
    expect(subscriptionTransitionAllowed('PAST_DUE', 'ACTIVE')).toBe(true)
    expect(subscriptionTransitionAllowed('EXPIRED', 'ACTIVE')).toBe(true)
    expect(subscriptionTransitionAllowed('ACTIVE', 'TRIALING')).toBe(false)
    expect(() => assertSubscriptionTransition('ACTIVE', 'TRIALING')).toThrow(
      /Invalid subscription transition/,
    )
  })

  it('enforces monotonic refund bounds', () => {
    expect(() => assertRefundBounds(10_000, 0)).not.toThrow()
    expect(() => assertRefundBounds(10_000, 10_000)).not.toThrow()
    expect(() => assertRefundBounds(10_000, 10_001)).toThrow(/Refunded amount/)
  })
})
