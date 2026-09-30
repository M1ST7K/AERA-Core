import { BillingFoundationService } from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleBillingRepository } from './billing-store'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzlePaymentRepository } from './payment-store'
import { users } from './schema'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let billing: BillingFoundationService
let payments: DrizzlePaymentRepository

beforeAll(async () => {
  pg = await createPgliteDb()
  let slotSeq = 0
  billing = new BillingFoundationService(new DrizzleBillingRepository(pg.db), {
    subscription: () => 'payment_db_sub',
    slot: () => `payment_db_slot_${++slotSeq}`,
  })
  payments = new DrizzlePaymentRepository(pg.db)

  await pg.db.insert(users).values([
    {
      id: 'payment_db_user',
      email: 'payment-db@example.com',
      displayName: 'Payment DB',
      firstName: 'Payment',
      lastName: 'DB',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
    {
      id: 'payment_db_user_2',
      email: 'payment-db-2@example.com',
      displayName: 'Payment DB Two',
      firstName: 'Payment',
      lastName: 'Two',
      emailVerifiedAt: '2026-09-29T09:00:00.000Z',
      status: 'ACTIVE',
    },
  ])
  const tenants = new DrizzleTenantStore(pg.db)
  await tenants.createOwnedWorkspace(
    {
      id: 'payment_db_ws',
      name: 'Payment DB',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    },
    'payment_db_user',
  )
  await tenants.createOwnedWorkspace(
    {
      id: 'payment_db_ws_2',
      name: 'Payment DB Two',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    },
    'payment_db_user_2',
  )
  await billing.syncTrialSubscription({
    workspaceId: 'payment_db_ws',
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:01.000Z'),
  })
  const billingTwo = new BillingFoundationService(new DrizzleBillingRepository(pg.db), {
    subscription: () => 'payment_db_sub_2',
    slot: () => 'payment_db_slot_2',
  })
  await billingTwo.syncTrialSubscription({
    workspaceId: 'payment_db_ws_2',
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:01.000Z'),
  })
  await billingTwo.activatePaidSubscription({
    workspaceId: 'payment_db_ws_2',
    planId: 'plan_start',
    planPriceId: 'price_start_rub_month_20260929',
    crmAddonPriceId: null,
    extraCrmSlots: 0,
    providerCustomerId: 'payment_db_customer_2',
    providerSubscriptionId: 'payment_db_provider_sub_2',
    providerStateUpdatedAt: '2026-09-29T11:00:00.000Z',
    currentPeriodStart: '2026-09-29T11:00:00.000Z',
    currentPeriodEnd: '2026-10-29T11:00:00.000Z',
    at: new Date('2026-09-29T11:00:00.000Z'),
  })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL payment persistence', () => {
  it('loads approved monthly plan and paid CRM package prices from migration 0016', async () => {
    const plans = await billing.catalog(new Date('2026-09-29T12:00:00.000Z'))
    expect(plans.map(({ plan, price }) => [plan.code, price.amountMinor])).toEqual([
      ['START', 299_000],
      ['BUSINESS', 699_000],
      ['PRO', 1_499_000],
    ])

    const addons = await billing.crmAddonCatalog(new Date('2026-09-29T12:00:00.000Z'))
    expect(addons.map((price) => [price.extraSlots, price.amountMinor])).toEqual([
      [1, 149_000],
      [3, 349_000],
      [5, 499_000],
      [9, 799_000],
    ])
  })

  it('accepts a base-only checkout without a CRM add-on price', async () => {
    const claimed = await payments.claimCheckoutAttempt({
      id: 'db_checkout_base_only',
      workspaceId: 'payment_db_ws',
      subscriptionId: 'payment_db_sub',
      idempotencyKey: 'db-base-only',
      requestFingerprint: 'base-only',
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
      createdAt: '2026-09-29T11:30:00.000Z',
      updatedAt: '2026-09-29T11:30:00.000Z',
    })
    expect(claimed.outcome).toBe('CREATED')
    await payments.saveCheckoutAttempt({
      ...claimed.attempt,
      status: 'FAILED',
      updatedAt: '2026-09-29T11:30:01.000Z',
    })
  })

  it('claims checkout idempotently on workspace plus idempotency key', async () => {
    const base = {
      id: 'db_checkout_1',
      workspaceId: 'payment_db_ws',
      subscriptionId: 'payment_db_sub',
      idempotencyKey: 'db-idempotency',
      requestFingerprint: 'fingerprint',
      planId: 'plan_business',
      planPriceId: 'price_business_rub_month_20260929',
      crmAddonPriceId: 'crm_addon_plus_3_rub_month_20260929',
      extraCrmSlots: 3 as const,
      billingPeriod: 'MONTH' as const,
      amountMinor: 1_048_000,
      currency: 'RUB' as const,
      provider: 'test',
      status: 'CREATED' as const,
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: '2026-09-29T12:00:00.000Z',
      updatedAt: '2026-09-29T12:00:00.000Z',
    }
    expect((await payments.claimCheckoutAttempt(base)).outcome).toBe('CREATED')
    const replay = await payments.claimCheckoutAttempt({
      ...base,
      id: 'db_checkout_duplicate',
    })
    expect(replay.outcome).toBe('EXISTING')
    expect(replay.attempt.id).toBe('db_checkout_1')
  })

  it('returns OPEN_CONFLICT for a second simultaneous checkout intent', async () => {
    const first = {
      id: 'db_open_checkout_1',
      workspaceId: 'payment_db_ws_2',
      subscriptionId: 'payment_db_sub_2',
      idempotencyKey: 'db-open-one',
      requestFingerprint: 'open-one',
      planId: 'plan_start',
      planPriceId: 'price_start_rub_month_20260929',
      crmAddonPriceId: null,
      extraCrmSlots: 0 as const,
      billingPeriod: 'MONTH' as const,
      amountMinor: 299_000,
      currency: 'RUB' as const,
      provider: 'test',
      status: 'CREATED' as const,
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: '2026-09-29T11:40:00.000Z',
      updatedAt: '2026-09-29T11:40:00.000Z',
    }
    expect((await payments.claimCheckoutAttempt(first)).outcome).toBe('CREATED')

    const conflict = await payments.claimCheckoutAttempt({
      ...first,
      id: 'db_open_checkout_2',
      idempotencyKey: 'db-open-two',
      requestFingerprint: 'open-two',
      createdAt: '2026-09-29T11:40:01.000Z',
      updatedAt: '2026-09-29T11:40:01.000Z',
    })
    expect(conflict.outcome).toBe('OPEN_CONFLICT')
    expect(conflict.attempt.id).toBe('db_open_checkout_1')

    await payments.saveCheckoutAttempt({
      ...first,
      status: 'FAILED',
      updatedAt: '2026-09-29T11:40:02.000Z',
    })
    const afterFailure = await payments.claimCheckoutAttempt({
      ...first,
      id: 'db_open_checkout_3',
      idempotencyKey: 'db-open-three',
      requestFingerprint: 'open-three',
      createdAt: '2026-09-29T11:40:03.000Z',
      updatedAt: '2026-09-29T11:40:03.000Z',
    })
    expect(afterFailure.outcome).toBe('CREATED')
  })

  it('claims provider webhook events exactly once and preserves the original payload', async () => {
    const event = {
      id: 'db_webhook_1',
      provider: 'test',
      providerEventId: 'provider_event_1',
      type: 'payment.succeeded',
      payload: { amountMinor: 299_000 },
      receivedAt: '2026-09-29T12:05:00.000Z',
      processedAt: null,
      status: 'RECEIVED' as const,
      error: null,
      attempts: 0,
    }
    expect((await payments.claimWebhookEvent(event)).outcome).toBe('CREATED')
    const replay = await payments.claimWebhookEvent({
      ...event,
      id: 'db_webhook_duplicate',
      payload: { amountMinor: 999_999 },
    })
    expect(replay.outcome).toBe('EXISTING')
    expect(replay.event.id).toBe('db_webhook_1')
    expect(replay.event.payload).toEqual({ amountMinor: 299_000 })
  })

  it('claims a FAILED webhook retry exactly once', async () => {
    await payments.claimWebhookEvent({
      id: 'db_webhook_retry_cas',
      provider: 'test',
      providerEventId: 'provider_event_retry_cas',
      type: 'payment.failed',
      payload: { workspaceId: 'payment_db_ws' },
      receivedAt: '2026-09-29T12:07:00.000Z',
      processedAt: '2026-09-29T12:07:01.000Z',
      status: 'FAILED',
      error: 'temporary failure',
      attempts: 1,
    })

    const claims = await Promise.all([
      payments.claimFailedWebhookForRetry('db_webhook_retry_cas', 'test'),
      payments.claimFailedWebhookForRetry('db_webhook_retry_cas', 'test'),
    ])
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1)
    expect(claims.filter((claim) => claim === null)).toHaveLength(1)
    expect(await payments.getWebhookEventById('db_webhook_retry_cas')).toMatchObject({
      status: 'RECEIVED',
      attempts: 2,
      processedAt: null,
      error: null,
    })
  })

  it('keeps payment and attempt rows tenant-bound and idempotent by provider ids', async () => {
    await payments.savePayment({
      id: 'db_payment_1',
      workspaceId: 'payment_db_ws',
      subscriptionId: 'payment_db_sub',
      checkoutAttemptId: 'db_checkout_1',
      provider: 'test',
      providerPaymentId: 'provider_payment_1',
      providerInvoiceId: null,
      amountMinor: 1_048_000,
      currency: 'RUB',
      status: 'PROCESSING',
      refundedAmountMinor: 0,
      documentUrl: null,
      createdAt: '2026-09-29T12:05:00.000Z',
      paidAt: null,
      failedAt: null,
      updatedAt: '2026-09-29T12:05:00.000Z',
    })
    await payments.savePayment({
      id: 'ignored_second_id',
      workspaceId: 'payment_db_ws',
      subscriptionId: 'payment_db_sub',
      checkoutAttemptId: 'db_checkout_1',
      provider: 'test',
      providerPaymentId: 'provider_payment_1',
      providerInvoiceId: 'invoice_1',
      amountMinor: 1_048_000,
      currency: 'RUB',
      status: 'SUCCEEDED',
      refundedAmountMinor: 0,
      documentUrl: null,
      createdAt: '2026-09-29T12:05:00.000Z',
      paidAt: '2026-09-29T12:06:00.000Z',
      failedAt: null,
      updatedAt: '2026-09-29T12:06:00.000Z',
    })
    const history = await payments.listPayments('payment_db_ws')
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      id: 'db_payment_1',
      status: 'SUCCEEDED',
      providerInvoiceId: 'invoice_1',
    })

    await payments.savePaymentAttempt({
      id: 'db_attempt_1',
      workspaceId: 'payment_db_ws',
      paymentId: 'db_payment_1',
      provider: 'test',
      providerAttemptId: 'provider_attempt_1',
      status: 'FAILED',
      failureCode: 'declined',
      startedAt: '2026-09-29T12:05:00.000Z',
      finishedAt: '2026-09-29T12:05:01.000Z',
      createdAt: '2026-09-29T12:05:00.000Z',
    })
    await payments.savePaymentAttempt({
      id: 'db_attempt_duplicate',
      workspaceId: 'payment_db_ws',
      paymentId: 'db_payment_1',
      provider: 'test',
      providerAttemptId: 'provider_attempt_1',
      status: 'SUCCEEDED',
      failureCode: null,
      startedAt: '2026-09-29T12:05:00.000Z',
      finishedAt: '2026-09-29T12:06:00.000Z',
      createdAt: '2026-09-29T12:05:00.000Z',
    })
  })
  it('rejects cross-workspace checkout and payment references', async () => {
    const crossCheckout = {
      id: 'db_cross_checkout',
      workspaceId: 'payment_db_ws',
      subscriptionId: 'payment_db_sub_2',
      idempotencyKey: 'cross-workspace',
      requestFingerprint: 'cross',
      planId: 'plan_start',
      planPriceId: 'price_start_rub_month_20260929',
      crmAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
      extraCrmSlots: 1 as const,
      billingPeriod: 'MONTH' as const,
      amountMinor: 448_000,
      currency: 'RUB' as const,
      provider: 'test',
      status: 'CREATED' as const,
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: '2026-09-29T12:00:00.000Z',
      updatedAt: '2026-09-29T12:00:00.000Z',
    }
    await expect(payments.claimCheckoutAttempt(crossCheckout)).rejects.toThrow(
      /outside workspace/,
    )

    await expect(
      payments.savePayment({
        id: 'db_cross_payment',
        workspaceId: 'payment_db_ws',
        subscriptionId: 'payment_db_sub_2',
        checkoutAttemptId: null,
        provider: 'test',
        providerPaymentId: 'provider_cross_payment',
        providerInvoiceId: null,
        amountMinor: 448_000,
        currency: 'RUB',
        status: 'PROCESSING',
        refundedAmountMinor: 0,
        documentUrl: null,
        createdAt: '2026-09-29T12:00:00.000Z',
        paidAt: null,
        failedAt: null,
        updatedAt: '2026-09-29T12:00:00.000Z',
      }),
    ).rejects.toThrow(/outside workspace/)
  })

  it('claims subscription changes idempotently and blocks a second pending change', async () => {
    const first = {
      id: 'db_change_1',
      workspaceId: 'payment_db_ws_2',
      subscriptionId: 'payment_db_sub_2',
      idempotencyKey: 'db-change-one',
      requestFingerprint: 'change-one',
      mode: 'IMMEDIATE' as const,
      status: 'REQUESTED' as const,
      fromPlanPriceId: 'price_start_rub_month_20260929',
      fromAddonPriceId: null,
      fromTotalCrmSlots: 1,
      targetPlanId: 'plan_business',
      targetPlanPriceId: 'price_business_rub_month_20260929',
      targetAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
      targetExtraCrmSlots: 1 as const,
      targetTotalCrmSlots: 2,
      keepIntegrationIds: [] as string[],
      provider: 'test',
      providerChangeId: null,
      effectiveAt: null,
      createdAt: '2026-09-30T10:00:00.000Z',
      updatedAt: '2026-09-30T10:00:00.000Z',
      appliedAt: null,
    }

    expect((await payments.claimSubscriptionChange(first)).outcome).toBe('CREATED')
    const replay = await payments.claimSubscriptionChange({
      ...first,
      id: 'db_change_replay',
    })
    expect(replay.outcome).toBe('EXISTING')
    expect(replay.request.id).toBe('db_change_1')

    const conflict = await payments.claimSubscriptionChange({
      ...first,
      id: 'db_change_2',
      idempotencyKey: 'db-change-two',
      requestFingerprint: 'change-two',
    })
    expect(conflict.outcome).toBe('OPEN_CONFLICT')
    expect(conflict.request.id).toBe('db_change_1')

    await payments.saveSubscriptionChange({
      ...first,
      status: 'FAILED',
      updatedAt: '2026-09-30T10:00:01.000Z',
    })
    const afterFailure = await payments.claimSubscriptionChange({
      ...first,
      id: 'db_change_3',
      idempotencyKey: 'db-change-three',
      requestFingerprint: 'change-three',
      createdAt: '2026-09-30T10:00:02.000Z',
      updatedAt: '2026-09-30T10:00:02.000Z',
    })
    expect(afterFailure.outcome).toBe('CREATED')
    await payments.saveSubscriptionChange({
      ...afterFailure.request,
      status: 'CANCELED',
      updatedAt: '2026-09-30T10:00:03.000Z',
    })
  })

  it('rejects subscription change price references that do not match the selected plan or CRM package', async () => {
    const base = {
      id: 'db_change_bad',
      workspaceId: 'payment_db_ws_2',
      subscriptionId: 'payment_db_sub_2',
      idempotencyKey: 'db-change-bad',
      requestFingerprint: 'change-bad',
      mode: 'IMMEDIATE' as const,
      status: 'REQUESTED' as const,
      fromPlanPriceId: 'price_start_rub_month_20260929',
      fromAddonPriceId: null,
      fromTotalCrmSlots: 1,
      targetPlanId: 'plan_business',
      targetPlanPriceId: 'price_business_rub_month_20260929',
      targetAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
      targetExtraCrmSlots: 1 as const,
      targetTotalCrmSlots: 2,
      keepIntegrationIds: [] as string[],
      provider: 'test',
      providerChangeId: null,
      effectiveAt: null,
      createdAt: '2026-09-30T10:10:00.000Z',
      updatedAt: '2026-09-30T10:10:00.000Z',
      appliedAt: null,
    }

    await expect(
      payments.claimSubscriptionChange({
        ...base,
        targetPlanPriceId: 'price_start_rub_month_20260929',
      }),
    ).rejects.toThrow(/Target plan price does not match target plan/)

    await expect(
      payments.claimSubscriptionChange({
        ...base,
        id: 'db_change_bad_addon',
        idempotencyKey: 'db-change-bad-addon',
        targetExtraCrmSlots: 3,
        targetTotalCrmSlots: 4,
      }),
    ).rejects.toThrow(/Target CRM add-on price does not match selected capacity/)
  })

  it('rejects a plan-change source snapshot that does not match current subscription items', async () => {
    await expect(
      payments.claimSubscriptionChange({
        id: 'db_change_bad_source',
        workspaceId: 'payment_db_ws_2',
        subscriptionId: 'payment_db_sub_2',
        idempotencyKey: 'db-change-bad-source',
        requestFingerprint: 'bad-source',
        mode: 'IMMEDIATE',
        status: 'REQUESTED',
        fromPlanPriceId: 'price_start_rub_month_20260929',
        fromAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
        fromTotalCrmSlots: 2,
        targetPlanId: 'plan_business',
        targetPlanPriceId: 'price_business_rub_month_20260929',
        targetAddonPriceId: null,
        targetExtraCrmSlots: 0,
        targetTotalCrmSlots: 1,
        keepIntegrationIds: [],
        provider: 'test',
        providerChangeId: null,
        effectiveAt: null,
        createdAt: '2026-09-30T10:20:00.000Z',
        updatedAt: '2026-09-30T10:20:00.000Z',
        appliedAt: null,
      }),
    ).rejects.toThrow(/source snapshot does not match current items/)
  })

})
