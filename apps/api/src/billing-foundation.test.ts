import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('billing foundation HTTP', () => {
  it('serves the canonical versioned pricing catalog without authentication', async () => {
    const boot = await bootstrapDemoApi({
      now: () => new Date('2026-09-29T12:00:00.000Z'),
      corsOrigins: [],
    })

    const response = await boot.app.request('/v1/pricing')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      plans: [
        {
          id: 'plan_start',
          code: 'START',
          name: 'Start',
          prices: [
            {
              id: 'price_start_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 299_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
            {
              id: 'price_start_rub_year_20260929',
              currency: 'RUB',
              amountMinor: 2_990_000,
              billingPeriod: 'YEAR',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'plan_business',
          code: 'BUSINESS',
          name: 'Business',
          prices: [
            {
              id: 'price_business_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 699_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
            {
              id: 'price_business_rub_year_20260929',
              currency: 'RUB',
              amountMinor: 6_990_000,
              billingPeriod: 'YEAR',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'plan_pro',
          code: 'PRO',
          name: 'Pro',
          prices: [
            {
              id: 'price_pro_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 1_499_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
            {
              id: 'price_pro_rub_year_20260929',
              currency: 'RUB',
              amountMinor: 14_990_000,
              billingPeriod: 'YEAR',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
      ],
      crmAddons: [
        {
          id: 'PLUS_1',
          code: 'PLUS_1',
          extraSlots: 1,
          prices: [
            {
              id: 'crm_addon_plus_1_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 149_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'PLUS_3',
          code: 'PLUS_3',
          extraSlots: 3,
          prices: [
            {
              id: 'crm_addon_plus_3_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 349_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'PLUS_5',
          code: 'PLUS_5',
          extraSlots: 5,
          prices: [
            {
              id: 'crm_addon_plus_5_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 499_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
        {
          id: 'UP_TO_10',
          code: 'UP_TO_10',
          extraSlots: 9,
          prices: [
            {
              id: 'crm_addon_up_to_10_rub_month_20260929',
              currency: 'RUB',
              amountMinor: 799_000,
              billingPeriod: 'MONTH',
              activeFrom: '2026-09-29T00:00:00.000Z',
            },
          ],
        },
      ],
    })
  })
})
