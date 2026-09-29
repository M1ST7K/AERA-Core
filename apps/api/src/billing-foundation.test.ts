import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('billing foundation HTTP', () => {
  it('serves the canonical pricing catalog without authentication', async () => {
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
          price: {
            id: 'price_start_rub_month_20260929',
            currency: 'RUB',
            amountMinor: 299_000,
            billingPeriod: 'MONTH',
            activeFrom: '2026-09-29T00:00:00.000Z',
          },
        },
        {
          id: 'plan_business',
          code: 'BUSINESS',
          name: 'Business',
          price: {
            id: 'price_business_rub_month_20260929',
            currency: 'RUB',
            amountMinor: 699_000,
            billingPeriod: 'MONTH',
            activeFrom: '2026-09-29T00:00:00.000Z',
          },
        },
        {
          id: 'plan_pro',
          code: 'PRO',
          name: 'Pro',
          price: {
            id: 'price_pro_rub_month_20260929',
            currency: 'RUB',
            amountMinor: 1_499_000,
            billingPeriod: 'MONTH',
            activeFrom: '2026-09-29T00:00:00.000Z',
          },
        },
      ],
    })
  })
})
