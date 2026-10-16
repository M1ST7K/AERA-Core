import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  DrizzleBillingReader,
  integrationSlotPrices,
  planPrices,
  plans,
  subscriptionItems,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let reader: DrizzleBillingReader

const workspaceId = 'ws_subscription_overview'
const createdAt = '2026-10-01T00:00:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  reader = new DrizzleBillingReader(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Subscription Overview Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
  await db.insert(plans).values({
    id: 'plan_business_overview',
    code: 'BUSINESS',
    name: 'Business',
    active: true,
    createdAt,
    updatedAt: createdAt,
  })
  await db.insert(planPrices).values({
    id: 'price_business_overview',
    planId: 'plan_business_overview',
    currency: 'RUB',
    amountMinor: 699_000,
    billingPeriod: 'MONTH',
    activeFrom: createdAt,
    activeUntil: null,
    createdAt,
  })
  await db.insert(integrationSlotPrices).values({
    id: 'slot_price_overview',
    unitSlots: 1,
    currency: 'RUB',
    amountMinor: 100_000,
    billingPeriod: 'MONTH',
    activeFrom: createdAt,
    activeUntil: null,
    createdAt,
  })
})

afterEach(async () => close())

describe('DrizzleBillingReader subscription overview', () => {
  it('returns null when the workspace has no durable subscription', async () => {
    await expect(reader.getSubscriptionOverview(workspaceId)).resolves.toBeNull()
  })

  it('returns plan, purchased price, slots and lifecycle without provider identifiers', async () => {
    await db.insert(subscriptions).values({
      id: 'sub_overview',
      workspaceId,
      planId: 'plan_business_overview',
      status: 'ACTIVE',
      currentPeriodStart: createdAt,
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      trialStart: null,
      trialEnd: null,
      cancelAtPeriodEnd: true,
      canceledAt: null,
      provider: 'YOOKASSA',
      providerCustomerId: 'provider_customer_private',
      providerSubscriptionId: 'provider_subscription_private',
      providerStateUpdatedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    })
    await db.insert(subscriptionItems).values([
      {
        id: 'item_base_overview',
        workspaceId,
        subscriptionId: 'sub_overview',
        type: 'BASE_PLAN',
        planPriceId: 'price_business_overview',
        integrationSlotPriceId: null,
        quantity: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: 'item_slots_overview',
        workspaceId,
        subscriptionId: 'sub_overview',
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price_overview',
        quantity: 2,
        createdAt,
        updatedAt: createdAt,
      },
    ])

    const result = await reader.getSubscriptionOverview(workspaceId)
    expect(result).toEqual({
      plan: { code: 'BUSINESS', name: 'Business' },
      status: 'ACTIVE',
      currentPeriodStart: createdAt,
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      trialStart: null,
      trialEnd: null,
      cancelAtPeriodEnd: true,
      canceledAt: null,
      basePrice: { amountMinor: 699_000, currency: 'RUB', billingPeriod: 'MONTH' },
      integrationSlotQuantity: 2,
    })
    expect(JSON.stringify(result)).not.toContain('provider_customer_private')
    expect(JSON.stringify(result)).not.toContain('provider_subscription_private')
  })

  it('ignores subscription items whose workspace does not match the subscription workspace', async () => {
    const otherWorkspaceId = 'ws_subscription_overview_other'
    await db.insert(workspaces).values({
      id: otherWorkspaceId,
      name: 'Other Workspace',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
    await db.insert(subscriptions).values({
      id: 'sub_overview_scope',
      workspaceId,
      planId: 'plan_business_overview',
      status: 'ACTIVE',
      currentPeriodStart: createdAt,
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      createdAt,
      updatedAt: createdAt,
    })
    await db.insert(subscriptionItems).values([
      {
        id: 'item_base_wrong_workspace',
        workspaceId: otherWorkspaceId,
        subscriptionId: 'sub_overview_scope',
        type: 'BASE_PLAN',
        planPriceId: 'price_business_overview',
        integrationSlotPriceId: null,
        quantity: 1,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: 'item_slots_wrong_workspace',
        workspaceId: otherWorkspaceId,
        subscriptionId: 'sub_overview_scope',
        type: 'CRM_SLOT',
        planPriceId: null,
        integrationSlotPriceId: 'slot_price_overview',
        quantity: 3,
        createdAt,
        updatedAt: createdAt,
      },
    ])

    const result = await reader.getSubscriptionOverview(workspaceId)
    expect(result?.basePrice).toBeNull()
    expect(result?.integrationSlotQuantity).toBe(0)
  })
})
