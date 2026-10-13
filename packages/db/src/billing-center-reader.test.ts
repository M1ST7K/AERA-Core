import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BillingCenterReaderError,
  checkoutAttempts,
  createPgliteDb,
  DrizzleBillingCenterReader,
  payments,
  planPrices,
  subscriptionItems,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let reader: DrizzleBillingCenterReader

const NOW = new Date('2026-10-13T08:00:00.000Z')
const workspaceId = 'ws_billing_center'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  reader = new DrizzleBillingCenterReader(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Billing Center Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterEach(async () => close())

describe('DrizzleBillingCenterReader', () => {
  it('projects only the approved active catalog when the workspace has no billing history', async () => {
    const result = await reader.getWorkspaceBillingCenter(workspaceId, NOW)

    expect(Object.fromEntries(result.catalog.plans.map((plan) => [plan.code, plan.price.amountMinor])))
      .toEqual({
        BUSINESS: 699_000,
        PRO: 1_499_000,
        START: 299_000,
      })
    expect(result.catalog.integrationSlotUnitPrice).toBeNull()
    expect(result.subscription).toBeNull()
    expect(result.openCheckout).toBeNull()
    expect(result.latestPayment).toBeNull()
  })

  it('keeps the purchased historical plan price separate from the current checkout catalog', async () => {
    await db.insert(planPrices).values({
      id: 'price_start_legacy',
      planId: 'plan_start',
      currency: 'RUB',
      amountMinor: 250_000,
      billingPeriod: 'MONTH',
      activeFrom: '2025-01-01T00:00:00.000Z',
      activeUntil: '2025-12-31T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
    })
    await db.insert(subscriptions).values({
      id: 'sub_billing_center_historical',
      workspaceId,
      planId: 'plan_start',
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      provider: 'YOOKASSA',
      providerCustomerId: 'private_customer_id',
      providerSubscriptionId: 'private_subscription_id',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })
    await db.insert(subscriptionItems).values({
      id: 'item_billing_center_historical',
      workspaceId,
      subscriptionId: 'sub_billing_center_historical',
      type: 'BASE_PLAN',
      planPriceId: 'price_start_legacy',
      quantity: 1,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })

    const result = await reader.getWorkspaceBillingCenter(workspaceId, NOW)
    const currentStart = result.catalog.plans.find((plan) => plan.code === 'START')

    expect(result.subscription).toMatchObject({
      status: 'ACTIVE',
      plan: { code: 'START' },
      basePlanPrice: { amountMinor: 250_000, currency: 'RUB', billingPeriod: 'MONTH' },
    })
    expect(currentStart?.price.amountMinor).toBe(299_000)
    expect(JSON.stringify(result)).not.toContain('private_customer_id')
    expect(JSON.stringify(result)).not.toContain('private_subscription_id')
  })

  it('recovers an open checkout and latest payment without exposing provider identifiers', async () => {
    const [businessPrice] = await db
      .select()
      .from(planPrices)
      .where(eq(planPrices.planId, 'plan_business'))
    expect(businessPrice).toBeDefined()

    await db.insert(subscriptions).values({
      id: 'sub_billing_center_recovery',
      workspaceId,
      planId: 'plan_business',
      status: 'EXPIRED',
      cancelAtPeriodEnd: false,
      provider: 'YOOKASSA',
      providerCustomerId: 'private_customer_recovery',
      providerSubscriptionId: 'private_subscription_recovery',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })
    await db.insert(subscriptionItems).values({
      id: 'item_billing_center_recovery',
      workspaceId,
      subscriptionId: 'sub_billing_center_recovery',
      type: 'BASE_PLAN',
      planPriceId: businessPrice!.id,
      quantity: 1,
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })
    await db.insert(checkoutAttempts).values({
      id: 'checkout_billing_center_open',
      workspaceId,
      subscriptionId: 'sub_billing_center_recovery',
      provider: 'YOOKASSA',
      idempotencyKey: 'billing-center-recovery',
      requestFingerprint: 'fingerprint-billing-center-recovery',
      status: 'PROVIDER_PENDING',
      planPriceId: businessPrice!.id,
      integrationSlotQuantity: 0,
      amountMinor: businessPrice!.amountMinor,
      currency: 'RUB',
      providerCheckoutId: 'private_provider_checkout',
      providerConfirmationUrl: 'https://yookassa.example/confirm/recovery',
      createdAt: '2026-10-12T08:00:00.000Z',
      updatedAt: '2026-10-12T08:01:00.000Z',
    })
    await db.insert(payments).values({
      id: 'payment_billing_center_latest',
      workspaceId,
      subscriptionId: 'sub_billing_center_recovery',
      checkoutAttemptId: 'checkout_billing_center_open',
      provider: 'YOOKASSA',
      providerPaymentId: 'private_provider_payment',
      status: 'PENDING',
      amountMinor: businessPrice!.amountMinor,
      currency: 'RUB',
      refundedAmountMinor: 0,
      createdAt: '2026-10-12T08:01:00.000Z',
      updatedAt: '2026-10-12T08:01:00.000Z',
    })

    const result = await reader.getWorkspaceBillingCenter(workspaceId, NOW)

    expect(result.openCheckout).toEqual({
      checkoutId: 'checkout_billing_center_open',
      status: 'PROVIDER_PENDING',
      planCode: 'BUSINESS',
      integrationSlotQuantity: 0,
      amountMinor: 699_000,
      currency: 'RUB',
      confirmationUrl: 'https://yookassa.example/confirm/recovery',
      createdAt: '2026-10-12T08:00:00.000Z',
      updatedAt: '2026-10-12T08:01:00.000Z',
    })
    expect(result.latestPayment).toEqual({
      status: 'PENDING',
      amountMinor: 699_000,
      currency: 'RUB',
      refundedAmountMinor: 0,
      paidAt: null,
      createdAt: '2026-10-12T08:01:00.000Z',
      updatedAt: '2026-10-12T08:01:00.000Z',
    })
    const json = JSON.stringify(result)
    expect(json).not.toContain('private_provider_checkout')
    expect(json).not.toContain('private_provider_payment')
    expect(json).not.toContain('private_customer_recovery')
    expect(json).not.toContain('private_subscription_recovery')
  })

  it('fails closed when the purchased base-plan price belongs to a different plan', async () => {
    const [businessPrice] = await db
      .select()
      .from(planPrices)
      .where(eq(planPrices.planId, 'plan_business'))
    expect(businessPrice).toBeDefined()

    await db.insert(subscriptions).values({
      id: 'sub_billing_center_mismatch',
      workspaceId,
      planId: 'plan_start',
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })
    await db.insert(subscriptionItems).values({
      id: 'item_billing_center_mismatch',
      workspaceId,
      subscriptionId: 'sub_billing_center_mismatch',
      type: 'BASE_PLAN',
      planPriceId: businessPrice!.id,
      quantity: 1,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })

    await expect(reader.getWorkspaceBillingCenter(workspaceId, NOW)).rejects.toBeInstanceOf(
      BillingCenterReaderError,
    )
  })

  it('fails closed when more than one plan price is active for the same plan', async () => {
    await db.insert(planPrices).values({
      id: 'price_start_overlapping',
      planId: 'plan_start',
      currency: 'RUB',
      amountMinor: 309_000,
      billingPeriod: 'MONTH',
      activeFrom: '2026-10-01T00:00:00.000Z',
      activeUntil: null,
      createdAt: '2026-10-01T00:00:00.000Z',
    })

    await expect(reader.getWorkspaceBillingCenter(workspaceId, NOW)).rejects.toBeInstanceOf(
      BillingCenterReaderError,
    )
  })
})
