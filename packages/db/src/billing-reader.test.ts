import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  DrizzleBillingReader,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let reader: DrizzleBillingReader

const workspaceId = 'ws_billing_reader'
const periodEnd = '2026-11-01T00:00:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  reader = new DrizzleBillingReader(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Billing Reader Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterEach(async () => close())

describe('DrizzleBillingReader', () => {
  it('returns undefined when the workspace has no subscription row', async () => {
    await expect(reader.getSubscriptionAccess(workspaceId)).resolves.toBeUndefined()
  })

  it('returns only the minimal access projection and omits provider/payment authority', async () => {
    await db.insert(subscriptions).values({
      id: 'sub_reader',
      workspaceId,
      planId: 'plan_start',
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: periodEnd,
      trialStart: '2026-09-01T00:00:00.000Z',
      trialEnd: '2026-09-08T00:00:00.000Z',
      cancelAtPeriodEnd: true,
      provider: 'YOOKASSA',
      providerCustomerId: 'provider_customer_private',
      providerSubscriptionId: 'provider_subscription_private',
      providerStateUpdatedAt: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })

    const result = await reader.getSubscriptionAccess(workspaceId)
    expect(result).toEqual({
      workspaceId,
      status: 'ACTIVE',
      currentPeriodEnd: periodEnd,
    })
    expect(Object.keys(result ?? {}).sort()).toEqual([
      'currentPeriodEnd',
      'status',
      'workspaceId',
    ])
    expect(JSON.stringify(result)).not.toContain('provider_customer_private')
    expect(JSON.stringify(result)).not.toContain('provider_subscription_private')
  })

  it('preserves terminal status and nullable period boundary without synthesizing authority', async () => {
    await db.insert(subscriptions).values({
      id: 'sub_reader_terminal',
      workspaceId,
      planId: null,
      status: 'EXPIRED',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-12T00:00:00.000Z',
    })

    await expect(reader.getSubscriptionAccess(workspaceId)).resolves.toEqual({
      workspaceId,
      status: 'EXPIRED',
      currentPeriodEnd: null,
    })
  })
})
