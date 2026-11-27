import { describe, expect, it } from 'vitest'
import {
  AI_REQUEST_PACK_SIZE,
  CANONICAL_MONTHLY_ADDON_PRICES_RUB,
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  OPERATOR_UNLIMITED,
  PLAN_TERMS,
  aiRequestLimit,
  proratedAddonMinor,
  addonsWithinPlan,
  PLAN_ADDON_LIMITS,
  aiUsagePeriod,
  assertCheckoutAiPackSelection,
  planConnectionLimit,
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
    expect(activeIntegrationSlotPrice([slotPrice()], 'MONTH', now)?.id).toBe('price_slot_1_2026_10')
  })

  it('enforces BASE_PLAN and CRM_SLOT price-reference shape', () => {
    expect(() =>
      assertSubscriptionItemPricing({
        type: 'BASE_PLAN',
        planPriceId: 'price_start',
        integrationSlotPriceId: null,
        aiRequestPackPriceId: null,
        quantity: 1,
      }),
    ).not.toThrow()

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price',
        aiRequestPackPriceId: null,
        quantity: 25,
      }),
    ).not.toThrow()

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price',
        aiRequestPackPriceId: null,
        quantity: 1_000,
      }),
    ).toThrow(/cannot exceed 999/)

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'AI_REQUEST_PACK',
        planPriceId: null,
        integrationSlotPriceId: null,
        aiRequestPackPriceId: 'ai_pack_price',
        quantity: 4,
      }),
    ).not.toThrow()

    expect(() =>
      assertSubscriptionItemPricing({
        type: 'AI_REQUEST_PACK',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price',
        aiRequestPackPriceId: null,
        quantity: 1,
      }),
    ).toThrow(/requires AI request pack price/)
  })

  it('keeps the approved plan terms and add-on prices canonical', () => {
    expect(PLAN_TERMS).toEqual({
      START: { crm: 1, aiRequests: 500 },
      BUSINESS: { crm: 3, aiRequests: 1_500 },
      PRO: { crm: 10, aiRequests: 5_000 },
    })
    expect(CANONICAL_MONTHLY_ADDON_PRICES_RUB).toEqual({
      CRM_SLOT: 34_900,
      AI_REQUEST_PACK: 99_000,
    })
    expect(AI_REQUEST_PACK_SIZE).toBe(1_000)
  })

  it('lets a plan grow with add-ons only up to the next plan allowance', () => {
    const order = ['START', 'BUSINESS', 'PRO'] as const
    for (const [index, code] of order.slice(0, -1).entries()) {
      const next = PLAN_TERMS[order[index + 1]!]
      const own = PLAN_TERMS[code]
      const limit = PLAN_ADDON_LIMITS[code]
      expect(own.crm + limit.crm).toBeLessThan(next.crm)
      expect(own.crm + limit.crm + 1).toBe(next.crm)
      expect(own.aiRequests + limit.aiRequestPacks * AI_REQUEST_PACK_SIZE).toBeLessThanOrEqual(
        next.aiRequests,
      )
    }
    expect(addonsWithinPlan('START', { crm: 1, aiRequestPacks: 1 })).toBe(true)
    expect(addonsWithinPlan('START', { crm: 2, aiRequestPacks: 0 }, { catalog: '2026-10' })).toBe(
      false,
    )
    // Without a list, the loosest cap of any list (2026-12 allows 2 extra CRMs on Start).
    expect(addonsWithinPlan('START', { crm: 3, aiRequestPacks: 0 })).toBe(false)
    expect(
      addonsWithinPlan('BUSINESS', { crm: 6, aiRequestPacks: 4 }, { catalog: '2026-10' }),
    ).toBe(false)
    expect(addonsWithinPlan('PRO', { crm: 120, aiRequestPacks: 40 })).toBe(true)
  })

  it('derives connection and AI request limits from plan and add-ons', () => {
    expect(planConnectionLimit('START', 0)).toBe(1)
    expect(planConnectionLimit('BUSINESS', 12)).toBe(15)
    expect(aiRequestLimit({ planCode: 'PRO', aiRequestPacks: 2, operatorUnlimited: false })).toBe(
      7_000,
    )
    expect(
      aiRequestLimit({
        planCode: 'PRO',
        aiRequestPacks: 2,
        requestsPerPack: 500,
        operatorUnlimited: false,
      }),
    ).toBe(6_000)
    expect(aiRequestLimit({ planCode: null, aiRequestPacks: 0, operatorUnlimited: false })).toBe(
      500,
    )
    expect(aiRequestLimit({ planCode: 'START', aiRequestPacks: 0, operatorUnlimited: true })).toBe(
      OPERATOR_UNLIMITED,
    )
  })

  it('meters AI requests per paid period, falling back to the UTC calendar month', () => {
    const paid = {
      currentPeriodStart: '2026-10-05T10:00:00.000Z',
      currentPeriodEnd: '2026-11-05T10:00:00.000Z',
    }
    expect(aiUsagePeriod(paid, new Date('2026-10-20T00:00:00.000Z'))).toEqual({
      start: '2026-10-05T10:00:00.000Z',
      end: '2026-11-05T10:00:00.000Z',
    })
    expect(aiUsagePeriod(paid, new Date('2026-11-06T00:00:00.000Z'))).toEqual({
      start: '2026-11-01T00:00:00.000Z',
      end: '2026-12-01T00:00:00.000Z',
    })
    expect(aiUsagePeriod(undefined, new Date('2026-12-31T23:59:59.000Z'))).toEqual({
      start: '2026-12-01T00:00:00.000Z',
      end: '2027-01-01T00:00:00.000Z',
    })
  })

  it('meters AI requests monthly inside a yearly period', () => {
    const yearly = {
      currentPeriodStart: '2026-01-31T10:00:00.000Z',
      currentPeriodEnd: '2027-01-31T10:00:00.000Z',
    }
    expect(aiUsagePeriod(yearly, new Date('2026-02-10T00:00:00.000Z'))).toEqual({
      start: '2026-01-31T10:00:00.000Z',
      end: '2026-02-28T10:00:00.000Z',
    })
    expect(aiUsagePeriod(yearly, new Date('2026-03-01T00:00:00.000Z'))).toEqual({
      start: '2026-02-28T10:00:00.000Z',
      end: '2026-03-31T10:00:00.000Z',
    })
    expect(aiUsagePeriod(yearly, new Date('2027-01-30T00:00:00.000Z'))).toEqual({
      start: '2026-12-31T10:00:00.000Z',
      end: '2027-01-31T10:00:00.000Z',
    })
  })

  it('requires price authority for AI request packs in checkout', () => {
    expect(() =>
      assertCheckoutAiPackSelection({ aiRequestPackPriceId: null, aiRequestPackQuantity: 0 }),
    ).not.toThrow()
    expect(() =>
      assertCheckoutAiPackSelection({ aiRequestPackPriceId: 'ai_pack', aiRequestPackQuantity: 3 }),
    ).not.toThrow()
    expect(() =>
      assertCheckoutAiPackSelection({ aiRequestPackPriceId: null, aiRequestPackQuantity: 1 }),
    ).toThrow(/requires an AI request pack price/)
    expect(() =>
      assertCheckoutAiPackSelection({
        aiRequestPackPriceId: 'ai_pack',
        aiRequestPackQuantity: 1_000,
      }),
    ).toThrow(/between 0 and 999/)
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
        integrationSlotQuantity: 30,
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

describe('proratedAddonMinor', () => {
  const periodStart = new Date('2026-10-20T09:00:00.000Z')
  const periodEnd = new Date('2026-11-20T09:00:00.000Z')

  it('charges the share of the period that is left, rounded up to a whole rouble', () => {
    const at = new Date('2026-11-04T21:00:00.000Z')
    expect(proratedAddonMinor({ fullPeriodMinor: 99_000, periodStart, periodEnd, at })).toBe(49_500)
    expect(proratedAddonMinor({ fullPeriodMinor: 34_900, periodStart, periodEnd, at })).toBe(17_500)
  })

  it('charges the full price at the start and nothing once the period is over', () => {
    expect(
      proratedAddonMinor({ fullPeriodMinor: 99_000, periodStart, periodEnd, at: periodStart }),
    ).toBe(99_000)
    expect(
      proratedAddonMinor({ fullPeriodMinor: 99_000, periodStart, periodEnd, at: periodEnd }),
    ).toBe(0)
  })
})
