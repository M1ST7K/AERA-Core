import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  DrizzleBillingStore,
  payments,
  subscriptions,
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: DrizzleBillingStore
const now = new Date('2026-10-20T12:00:00.000Z')

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: 'ws_global_billing',
    name: 'Global Billing',
    baseCurrency: 'USD',
    timezone: 'UTC',
    locale: 'en-US',
  })
  await db.insert(workspaceMemberships).values({
    id: 'mem_global_billing',
    workspaceId: 'ws_global_billing',
    userId: 'user_owner',
    role: 'owner',
    status: 'active',
    joinedAt: now.toISOString(),
    createdAt: now.toISOString(),
  })
})

afterEach(async () => close())

describe('provider-aware billing store', () => {
  it('keeps CloudPayments USD checkout and payment isolated from historical YooKassa identity', async () => {
    const context = await store.createOrReuseCheckout({
      workspaceId: 'ws_global_billing',
      planCode: 'START',
      integrationSlotQuantity: 0,
      provider: 'CLOUDPAYMENTS',
      currency: 'USD',
      idempotencyKey: 'global-start-usd',
      at: now,
    })

    expect(context.checkout).toMatchObject({
      provider: 'CLOUDPAYMENTS',
      currency: 'USD',
      planPriceId: 'price_start_month_usd_2026_10_19',
      amountMinor: 4_900,
      aiRequestPackQuantity: 0,
      aiRequestPackPriceId: null,
    })

    await store.attachProviderPayment({
      checkoutId: context.checkout.id,
      providerPaymentId: 'shared-provider-id',
      confirmationUrl: 'https://payments.example/confirm',
      at: now,
    })

    expect(
      await store.findPaymentByProviderId('YOOKASSA', 'shared-provider-id'),
    ).toBeUndefined()
    expect(
      await store.findPaymentByProviderId('CLOUDPAYMENTS', 'shared-provider-id'),
    ).toMatchObject({ provider: 'CLOUDPAYMENTS', currency: 'USD', amountMinor: 4_900 })

    await store.applyVerifiedProviderPayment(
      {
        provider: 'CLOUDPAYMENTS',
        providerPaymentId: 'shared-provider-id',
        providerState: 'succeeded',
        amountMinor: 4_900,
        currency: 'USD',
        paid: true,
        paidAt: '2026-10-20T12:01:00.000Z',
        metadata: {
          checkout_attempt_id: context.checkout.id,
          workspace_id: 'ws_global_billing',
        },
      },
      new Date('2026-10-20T12:01:05.000Z'),
    )

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.providerPaymentId, 'shared-provider-id'))
    const [subscription] = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, 'ws_global_billing'))

    expect(payment).toMatchObject({
      provider: 'CLOUDPAYMENTS',
      currency: 'USD',
      amountMinor: 4_900,
      status: 'SUCCEEDED',
    })
    expect(subscription).toMatchObject({
      provider: 'CLOUDPAYMENTS',
      status: 'ACTIVE',
      planId: 'plan_start',
    })
  })

  it('keeps the historical store defaults strictly YooKassa/RUB', async () => {
    const context = await store.createOrReuseCheckout({
      workspaceId: 'ws_global_billing',
      planCode: 'START',
      integrationSlotQuantity: 0,
      idempotencyKey: 'historical-default',
      at: now,
    })

    expect(context.checkout).toMatchObject({
      provider: 'YOOKASSA',
      currency: 'RUB',
      amountMinor: 299_000,
    })
  })
})
