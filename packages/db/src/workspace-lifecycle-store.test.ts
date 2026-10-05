import { BillingFoundationService, PaymentConflictError } from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleBillingRepository } from './billing-store'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzlePaymentRepository } from './payment-store'
import { DrizzleTenantStore } from './store'
import { DrizzleWorkspaceLifecycleStore } from './workspace-lifecycle-store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let tenants: DrizzleTenantStore
let lifecycle: DrizzleWorkspaceLifecycleStore
let billingRepo: DrizzleBillingRepository
let payments: DrizzlePaymentRepository
let subscriptionSeq = 0
let slotSeq = 0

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

const service = () =>
  new BillingFoundationService(billingRepo, {
    subscription: () => `lifecycle_sub_${++subscriptionSeq}`,
    slot: () => `lifecycle_slot_${++slotSeq}`,
  })

async function seedTrial(workspaceId: string) {
  const billing = service()
  await billing.syncTrialSubscription({
    workspaceId,
    trialStart: '2026-10-01T10:00:00.000Z',
    trialEnd: '2026-10-08T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-10-01T10:00:01.000Z'),
  })
  return billing
}

async function seedPaid(workspaceId: string, cancelAtPeriodEnd = false) {
  const billing = await seedTrial(workspaceId)
  const activated = await billing.activatePaidSubscription({
    workspaceId,
    planId: 'plan_start',
    planPriceId: 'price_start_rub_month_20260929',
    crmAddonPriceId: null,
    extraCrmSlots: 0,
    providerCustomerId: `customer_${workspaceId}`,
    providerSubscriptionId: `provider_sub_${workspaceId}`,
    providerStateUpdatedAt: '2026-10-01T11:00:00.000Z',
    currentPeriodStart: '2026-10-01T11:00:00.000Z',
    currentPeriodEnd: '2026-11-01T11:00:00.000Z',
    at: new Date('2026-10-01T11:00:00.000Z'),
  })
  if (cancelAtPeriodEnd) {
    await billing.updateSubscriptionLifecycle({
      workspaceId,
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
      at: new Date('2026-10-01T11:05:00.000Z'),
    })
  }
  return { billing, subscription: activated.subscription }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  tenants = new DrizzleTenantStore(pg.db)
  lifecycle = new DrizzleWorkspaceLifecycleStore(pg.db)
  billingRepo = new DrizzleBillingRepository(pg.db)
  payments = new DrizzlePaymentRepository(pg.db)

  for (const id of [
    'lifecycle_active',
    'lifecycle_checkout',
    'lifecycle_change',
    'lifecycle_deleted',
  ]) {
    await tenants.createWorkspace(workspace(id))
  }
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL workspace deletion billing fence', () => {
  it('requires recurring paid billing to be scheduled for cancellation before delete', async () => {
    const { billing } = await seedPaid('lifecycle_active')

    expect(await lifecycle.deleteIfBillingSafe('lifecycle_active')).toBe('BILLING_ACTIVE')
    expect((await tenants.forWorkspace('lifecycle_active')).getWorkspace()).resolves.toMatchObject({
      status: 'active',
    })

    await billing.updateSubscriptionLifecycle({
      workspaceId: 'lifecycle_active',
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
      at: new Date('2026-10-01T11:10:00.000Z'),
    })
    expect(await lifecycle.deleteIfBillingSafe('lifecycle_active')).toBe('DELETED')
  })

  it('blocks deletion while a checkout is still commercially pending', async () => {
    await seedTrial('lifecycle_checkout')
    const subscription = (await service().workspaceState('lifecycle_checkout')).subscription!
    const claimed = await payments.claimCheckoutAttempt({
      id: 'lifecycle_checkout_attempt',
      workspaceId: 'lifecycle_checkout',
      subscriptionId: subscription.id,
      idempotencyKey: 'lifecycle-checkout-key',
      requestFingerprint: 'lifecycle-checkout-fingerprint',
      planId: 'plan_start',
      planPriceId: 'price_start_rub_month_20260929',
      crmAddonPriceId: null,
      extraCrmSlots: 0,
      billingPeriod: 'MONTH',
      amountMinor: 299_000,
      currency: 'RUB',
      provider: 'test',
      status: 'CREATED',
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: '2026-10-01T12:00:00.000Z',
      updatedAt: '2026-10-01T12:00:00.000Z',
    })
    expect(claimed.outcome).toBe('CREATED')
    expect(await lifecycle.deleteIfBillingSafe('lifecycle_checkout')).toBe('BILLING_PENDING')
  })

  it('blocks deletion while a subscription change is pending', async () => {
    const { billing, subscription } = await seedPaid('lifecycle_change')
    const config = await billing.paidConfiguration('lifecycle_change')
    expect(config).not.toBeNull()

    const claim = await payments.claimSubscriptionChange({
      id: 'lifecycle_change_request',
      workspaceId: 'lifecycle_change',
      subscriptionId: subscription.id,
      idempotencyKey: 'lifecycle-change-key',
      requestFingerprint: 'lifecycle-change-fingerprint',
      mode: 'IMMEDIATE',
      status: 'REQUESTED',
      fromPlanPriceId: config!.planPrice.id,
      fromAddonPriceId: config!.addonPrice?.id ?? null,
      fromTotalCrmSlots: config!.crmItem.quantity,
      targetPlanId: 'plan_business',
      targetPlanPriceId: 'price_business_rub_month_20260929',
      targetAddonPriceId: null,
      targetExtraCrmSlots: 0,
      targetTotalCrmSlots: 1,
      keepIntegrationIds: [],
      provider: 'test',
      providerChangeId: null,
      effectiveAt: null,
      createdAt: '2026-10-01T12:10:00.000Z',
      updatedAt: '2026-10-01T12:10:00.000Z',
      appliedAt: null,
    })
    expect(claim.outcome).toBe('CREATED')
    expect(await lifecycle.deleteIfBillingSafe('lifecycle_change')).toBe('BILLING_PENDING')
  })

  it('prevents recurring billing from being re-enabled after deletion commits', async () => {
    const { billing, subscription } = await seedPaid('lifecycle_deleted', true)
    expect(await lifecycle.deleteIfBillingSafe('lifecycle_deleted')).toBe('DELETED')

    expect(
      await lifecycle.commitSubscriptionResumeIfActive({
        workspaceId: 'lifecycle_deleted',
        subscriptionId: subscription.id,
        at: '2026-10-01T12:20:00.000Z',
      }),
    ).toBeNull()

    await expect(
      billing.updateSubscriptionLifecycle({
        workspaceId: 'lifecycle_deleted',
        status: 'ACTIVE',
        cancelAtPeriodEnd: false,
        at: new Date('2026-10-01T12:21:00.000Z'),
      }),
    ).rejects.toMatchObject<Partial<PaymentConflictError>>({ code: 'WORKSPACE_INACTIVE' })
  })
})
