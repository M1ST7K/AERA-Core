import { describe, expect, it } from 'vitest'

import {
  AERA2_PLAN_TERMS,
  AERA2_YEARLY_PLAN_PRICES_RUB,
  aera2CatalogPriceRows,
  aiRequestLimit,
  planAiAllowance,
  planConnectionLimit,
  PLAN_TERMS,
} from './billing'

describe('AERA 2.0 price list', () => {
  it('yearly is 20% off twelve months', () => {
    expect(AERA2_YEARLY_PLAN_PRICES_RUB).toEqual({
      START: 1_430_400,
      BUSINESS: 4_790_400,
      PRO: 11_510_400,
    })
  })

  it('a subscription keeps the terms of the list it was bought from', () => {
    expect(planAiAllowance('2026-10', 'BUSINESS')).toBe(PLAN_TERMS.BUSINESS.aiRequests)
    expect(planAiAllowance('2026-11', 'BUSINESS')).toBe(2_000)
    expect(planConnectionLimit('START', 0)).toBe(PLAN_TERMS.START.crm)
    expect(planConnectionLimit('START', 1, '2026-11')).toBe(3)
    expect(
      aiRequestLimit({
        planCode: 'PRO',
        aiRequestPacks: 1,
        requestsPerPack: 2_000,
        operatorUnlimited: false,
      }),
    ).toBe(PLAN_TERMS.PRO.aiRequests + 2_000)
    expect(
      aiRequestLimit({
        planCode: 'PRO',
        aiRequestPacks: 0,
        operatorUnlimited: false,
        catalog: '2026-11',
      }),
    ).toBe(6_000)
  })

  it('Free never pays and gets its credits once', () => {
    expect(AERA2_PLAN_TERMS.FREE).toMatchObject({ seats: 2, aiCredits: 15, aiCreditsOnce: true })
  })

  it('operator rows carry the new list, every plan and period, and the three credit packs', () => {
    const rows = aera2CatalogPriceRows('2026-12-01T00:00:00.000Z')
    expect(rows.planPrices).toHaveLength(6)
    expect(rows.planPrices.every((row) => row.catalogVersion === '2026-11')).toBe(true)
    expect(
      rows.planPrices.find((row) => row.planCode === 'START' && row.billingPeriod === 'MONTH'),
    ).toMatchObject({ amountMinor: 149_000, id: 'price_start_month_rub_2026_12_01' })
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
  })
})
