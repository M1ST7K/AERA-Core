import { emptyBillingAccount } from '@aera/domain'
import { BillingService, unconfiguredBillingProvider } from '@aera/billing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleBillingRepository, DrizzleTenantStore } from './index'

const T0 = new Date('2026-09-01T00:00:00.000Z')

describe('DrizzleBillingRepository', () => {
  let close: () => Promise<void>
  let service: BillingService

  beforeAll(async () => {
    const pg = await createPgliteDb()
    close = pg.close
    const tenants = new DrizzleTenantStore(pg.db)
    await tenants.createWorkspace({
      id: 'ws_bill',
      name: 'Bill',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 1,
        maxUsers: 2,
        maxLocations: 3,
        historyDays: 180,
        aiEnabled: true,
        advancedInsights: true,
        exportEnabled: true,
      },
    })
    service = new BillingService(new DrizzleBillingRepository(pg.db), unconfiguredBillingProvider, {
      event: () => `evt_${crypto.randomUUID()}`,
      invoice: () => `inv_${crypto.randomUUID()}`,
    })
  })

  afterAll(async () => {
    await close()
  })

  it('persists a trial and does not invent invoices', async () => {
    const started = await service.startTrial('ws_bill', 'owner', T0)
    expect(started.status).toBe('trialing')
    expect(started.trialEndsAt).toBe(emptyBillingAccount('x', T0).trialEndsAt)
    const overview = await service.overview('ws_bill', T0, {
      users: 1,
      crmUsed: 0,
      activeAutomations: 0,
    })
    expect(overview?.invoices).toEqual([])
    expect(overview?.entitlements.maxAiActions).toBe(500)
  })
})
