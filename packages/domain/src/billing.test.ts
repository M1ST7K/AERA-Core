import { describe, expect, it } from 'vitest'
import {
  CANONICAL_MONTHLY_PLAN_PRICES_RUB,
  activePriceForPlan,
  assertIntegrationSlotState,
  assertSubscriptionItemQuantity,
  priceIsActive,
  type IntegrationSlot,
  type PlanPrice,
} from './billing'

const price = (patch: Partial<PlanPrice> = {}): PlanPrice => ({
  id: 'price_start_v1',
  planId: 'plan_start',
  currency: 'RUB',
  amountMinor: CANONICAL_MONTHLY_PLAN_PRICES_RUB.START,
  billingPeriod: 'MONTH',
  activeFrom: '2026-09-01T00:00:00.000Z',
  activeUntil: null,
  createdAt: '2026-09-01T00:00:00.000Z',
  ...patch,
})

describe('billing foundation domain', () => {
  it('keeps the approved monthly prices in minor RUB units', () => {
    expect(CANONICAL_MONTHLY_PLAN_PRICES_RUB).toEqual({
      START: 299_000,
      BUSINESS: 699_000,
      PRO: 1_499_000,
    })
  })

  it('treats price versions as half-open effective intervals', () => {
    const old = price({ activeUntil: '2026-10-01T00:00:00.000Z' })
    expect(priceIsActive(old, new Date('2026-09-30T23:59:59.999Z'))).toBe(true)
    expect(priceIsActive(old, new Date('2026-10-01T00:00:00.000Z'))).toBe(false)
  })

  it('resolves exactly one active price and rejects overlapping active prices', () => {
    const at = new Date('2026-09-29T12:00:00.000Z')
    expect(activePriceForPlan([price()], 'plan_start', 'MONTH', at)?.id).toBe('price_start_v1')
    expect(() =>
      activePriceForPlan([price(), price({ id: 'price_start_overlap' })], 'plan_start', 'MONTH', at),
    ).toThrow(/Multiple active prices/)
  })

  it('validates base-plan and CRM-slot quantities independently', () => {
    expect(() => assertSubscriptionItemQuantity('BASE_PLAN', 1)).not.toThrow()
    expect(() => assertSubscriptionItemQuantity('BASE_PLAN', 2)).toThrow()
    expect(() => assertSubscriptionItemQuantity('CRM_SLOT', 10)).not.toThrow()
    expect(() => assertSubscriptionItemQuantity('CRM_SLOT', 11)).toThrow()
  })

  it('keeps Integration separate from paid slot state', () => {
    const base: IntegrationSlot = {
      id: 'slot_1',
      workspaceId: 'ws_1',
      subscriptionItemId: 'item_1',
      status: 'AVAILABLE',
      assignedIntegrationId: null,
      createdAt: '2026-09-29T12:00:00.000Z',
      updatedAt: '2026-09-29T12:00:00.000Z',
    }
    expect(() => assertIntegrationSlotState(base)).not.toThrow()
    expect(() =>
      assertIntegrationSlotState({
        ...base,
        status: 'OCCUPIED',
        assignedIntegrationId: null,
      }),
    ).toThrow()
    expect(() =>
      assertIntegrationSlotState({
        ...base,
        status: 'AVAILABLE',
        assignedIntegrationId: 'connection_1',
      }),
    ).toThrow()
  })
})
