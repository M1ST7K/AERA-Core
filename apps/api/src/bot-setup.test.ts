import type { Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { businessProfile, isSetupRequest, planCompanySetup, setupPlanText } from './bot-setup'

const caps = {
  leads: false,
  opportunities: false,
  bookings: false,
  orders: false,
  payments: false,
  verifiedRevenue: false,
  expectedValue: false,
  webSessions: false,
}
const conn = (name: string, c: Partial<typeof caps>): Connection =>
  ({
    id: name,
    displayName: name,
    health: { status: 'healthy' },
    capabilities: { ...caps, ...c },
  }) as unknown as Connection
const available = { availability: 'available', value: 1 }
const missing = {
  availability: 'unavailable',
  value: null,
  unavailableReason: 'SOURCE_NOT_CONNECTED',
}

describe('bot setup', () => {
  it('recognises the request', () => {
    expect(isSetupRequest('Настрой под мою компанию')).toBe(true)
    expect(isSetupRequest('настройте AERA под наш бизнес')).toBe(true)
    expect(isSetupRequest('/setup')).toBe(true)
    expect(isSetupRequest('какая выручка за неделю?')).toBe(false)
  })

  it('reads the business type from the sources', () => {
    expect(businessProfile([conn('МойСклад', { orders: true, payments: true })])).toBe('commerce')
    expect(businessProfile([conn('amoCRM', { opportunities: true })])).toBe('sales')
    expect(businessProfile([])).toBe('general')
  })

  it('picks only numbers the sources can produce, at most four', () => {
    const plan = planCompanySetup({
      workspace: { timezone: 'Europe/Moscow' },
      connections: [conn('amoCRM', { opportunities: true, leads: true, expectedValue: true })],
      current: {
        metrics: {
          verified_paid_revenue: missing,
          expected_revenue: available,
          new_intents: available,
          lead_to_completed_rate: available,
          completed_outcomes: available,
          cancellation_rate: available,
        },
      },
    } as never)
    expect(plan.profile).toBe('sales')
    expect(plan.kpis).toEqual([
      'expected_revenue',
      'new_intents',
      'lead_to_completed_rate',
      'completed_outcomes',
    ])
    const text = setupPlanText(plan, 'ru')
    expect(text).toContain('продажи через CRM')
    expect(text).toContain('Сводка каждый день в 9:00')
    expect(text).not.toMatch(/expected_revenue|new_intents/)
  })

  it('asks to connect a source first when nothing is connected', () => {
    const plan = planCompanySetup({
      workspace: { timezone: 'Europe/Moscow' },
      connections: [],
      current: { metrics: {} },
    } as never)
    expect(setupPlanText(plan, 'ru')).toContain('сначала подключите')
  })
})
