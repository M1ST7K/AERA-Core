import { BillingFoundationService } from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleBillingRepository } from './billing-store'
import { createPgliteDb, type PgliteDb } from './index'
import { users } from './schema'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let repo: DrizzleBillingRepository
let service: BillingFoundationService

const workspace = (id: string) => ({
  id,
  name: id,
  status: 'active' as const,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
})

beforeAll(async () => {
  pg = await createPgliteDb()
  repo = new DrizzleBillingRepository(pg.db)
  let seq = 0
  service = new BillingFoundationService(repo, {
    subscription: () => `billing_sub_${++seq}`,
  })

  await pg.db.insert(users).values([
    {
      id: 'billing_user_1',
      email: 'billing-1@example.com',
      displayName: 'Billing One',
      firstName: 'Billing',
      lastName: 'One',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
    {
      id: 'billing_user_2',
      email: 'billing-2@example.com',
      displayName: 'Billing Two',
      firstName: 'Billing',
      lastName: 'Two',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
  ])

  const tenants = new DrizzleTenantStore(pg.db)
  await tenants.createOwnedWorkspace(workspace('billing_ws_1'), 'billing_user_1')
  await tenants.createOwnedWorkspace(workspace('billing_ws_2'), 'billing_user_2')

  await service.syncTrialSubscription({
    workspaceId: 'billing_ws_1',
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:01.000Z'),
  })
  await service.syncTrialSubscription({
    workspaceId: 'billing_ws_2',
    trialStart: '2026-09-29T11:00:00.000Z',
    trialEnd: '2026-10-06T11:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T11:00:01.000Z'),
  })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL billing foundation', () => {
  it('loads canonical versioned prices seeded by migration 0014', async () => {
    const catalog = await service.catalog(new Date('2026-09-29T12:00:00.000Z'))
    expect(catalog.map(({ plan, price }) => [plan.code, price.amountMinor])).toEqual([
      ['START', 299_000],
      ['BUSINESS', 699_000],
      ['PRO', 1_499_000],
    ])
    expect(catalog.every(({ price }) => price.activeUntil === null)).toBe(true)
  })

  it('persists the trial mirror without becoming the trial authority', async () => {
    const state = await service.workspaceState('billing_ws_1')
    expect(state.subscription).toMatchObject({
      workspaceId: 'billing_ws_1',
      status: 'TRIALING',
      planId: null,
      trialStart: '2026-09-29T10:00:00.000Z',
      trialEnd: '2026-10-06T10:00:00.000Z',
    })
  })

  it('rejects a subscription item whose parent belongs to another workspace', async () => {
    const ws1 = (await service.workspaceState('billing_ws_1')).subscription!
    await expect(
      service.saveItem({
        id: 'cross_item',
        workspaceId: 'billing_ws_2',
        subscriptionId: ws1.id,
        type: 'CRM_SLOT',
        planPriceId: null,
        addonPriceId: 'crm_addon_plus_1_rub_month_20260929',
        quantity: 1,
        createdAt: '2026-09-29T12:00:00.000Z',
        updatedAt: '2026-09-29T12:00:00.000Z',
      }),
    ).rejects.toThrow(/outside workspace/)
  })

  it('rejects an integration slot backed by another workspace subscription item', async () => {
    const ws1 = (await service.workspaceState('billing_ws_1')).subscription!
    await service.saveItem({
      id: 'crm_slots_ws1',
      workspaceId: 'billing_ws_1',
      subscriptionId: ws1.id,
      type: 'CRM_SLOT',
      planPriceId: null,
      addonPriceId: 'crm_addon_plus_3_rub_month_20260929',
      quantity: 3,
      createdAt: '2026-09-29T12:00:00.000Z',
      updatedAt: '2026-09-29T12:00:00.000Z',
    })

    await expect(
      service.saveSlot({
        id: 'cross_slot',
        workspaceId: 'billing_ws_2',
        subscriptionItemId: 'crm_slots_ws1',
        status: 'AVAILABLE',
        assignedIntegrationId: null,
        createdAt: '2026-09-29T12:00:00.000Z',
        updatedAt: '2026-09-29T12:00:00.000Z',
      }),
    ).rejects.toThrow(/outside workspace/)
  })
  it('rejects subscription item price references that do not match commercial shape', async () => {
    const ws2 = (await service.workspaceState('billing_ws_2')).subscription!
    await repo.saveSubscription({
      ...ws2,
      planId: 'plan_business',
      updatedAt: '2026-09-29T12:00:00.000Z',
    })

    await expect(
      service.saveItem({
        id: 'wrong_base_price',
        workspaceId: 'billing_ws_2',
        subscriptionId: ws2.id,
        type: 'BASE_PLAN',
        planPriceId: 'price_start_rub_month_20260929',
        addonPriceId: null,
        quantity: 1,
        createdAt: '2026-09-29T12:00:00.000Z',
        updatedAt: '2026-09-29T12:00:00.000Z',
      }),
    ).rejects.toThrow(/does not match subscription plan/)

    const ws1 = (await service.workspaceState('billing_ws_1')).subscription!
    await expect(
      service.saveItem({
        id: 'wrong_addon_capacity',
        workspaceId: 'billing_ws_1',
        subscriptionId: ws1.id,
        type: 'CRM_SLOT',
        planPriceId: null,
        addonPriceId: 'crm_addon_plus_1_rub_month_20260929',
        quantity: 3,
        createdAt: '2026-09-29T12:00:00.000Z',
        updatedAt: '2026-09-29T12:00:00.000Z',
      }),
    ).rejects.toThrow(/does not match slot quantity/)
  })

})
