import { EntitlementService, MemoryEntitlementRepository } from '@aera/entitlements'
import { describe, expect, it } from 'vitest'
import {
  BillingFoundationService,
  PaymentConflictError,
  PaymentService,
  TestPaymentProvider,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
} from './index'

function setup(
  options: {
    applyCrmSelection?: (
      workspaceId: string,
      keepIntegrationIds: readonly string[],
    ) => Promise<void>
    currentCrmUsage?: (workspaceId: string) => Promise<number>
    failAcceptedChangeSaveOnce?: boolean
  } = {},
) {
  const billingRepo = canonicalMemoryBillingRepository()
  let slotSeq = 0
  const billing = new BillingFoundationService(billingRepo, {
    subscription: () => 'sub_1',
    slot: () => `slot_${++slotSeq}`,
  })
  const entitlementRepo = new MemoryEntitlementRepository()
  const entitlements = new EntitlementService(entitlementRepo)
  const provider = new TestPaymentProvider('test-secret')
  let checkoutSeq = 0
  let paymentSeq = 0
  let paymentAttemptSeq = 0
  let webhookSeq = 0
  const basePaymentRepo = memoryPaymentRepository()
  let failAcceptedChangeSave = options.failAcceptedChangeSaveOnce ?? false
  const paymentRepo = {
    ...basePaymentRepo,
    async saveSubscriptionChange(
      request: Parameters<typeof basePaymentRepo.saveSubscriptionChange>[0],
    ) {
      if (failAcceptedChangeSave && request.status === 'PROVIDER_ACCEPTED') {
        failAcceptedChangeSave = false
        throw new Error('simulated subscription-change persistence failure')
      }
      await basePaymentRepo.saveSubscriptionChange(request)
    },
  }
  const payments = new PaymentService(
    billing,
    paymentRepo,
    entitlementRepo,
    provider,
    {
      checkout: () => `checkout_${++checkoutSeq}`,
      payment: () => `payment_${++paymentSeq}`,
      paymentAttempt: () => `attempt_${++paymentAttemptSeq}`,
      subscriptionChange: () => 'change_1',
      webhook: () => `webhook_${++webhookSeq}`,
    },
    {
      ...(options.applyCrmSelection ? { applyCrmSelection: options.applyCrmSelection } : {}),
      ...(options.currentCrmUsage ? { currentCrmUsage: options.currentCrmUsage } : {}),
    },
  )
  return { billing, entitlementRepo, entitlements, provider, paymentRepo, payments }
}

async function startTrial(billing: BillingFoundationService) {
  await billing.syncTrialSubscription({
    workspaceId: 'ws_1',
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:01.000Z'),
  })
}

async function activateStartPlan(fixture: ReturnType<typeof setup>, extraCrmSlots: 0 | 1 = 0) {
  await startTrial(fixture.billing)
  const amountMinor = extraCrmSlots === 1 ? 448_000 : 299_000
  const checkout = await fixture.payments.createCheckout({
    workspaceId: 'ws_1',
    selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots },
    idempotencyKey: `activate-start-${extraCrmSlots}`,
    successUrl: 'https://app.aera.test/billing/result',
    cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
    at: new Date('2026-09-29T12:00:00.000Z'),
  })
  await fixture.payments.handleWebhook(
    fixture.provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: `evt_activate_start_${extraCrmSlots}`,
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: `pay_activate_start_${extraCrmSlots}`,
      providerAttemptId: `attempt_activate_start_${extraCrmSlots}`,
      providerInvoiceId: `invoice_activate_start_${extraCrmSlots}`,
      documentUrl: null,
      amountMinor,
      currency: 'RUB',
      providerCustomerId: 'customer_start',
      providerSubscriptionId: 'provider_sub_start',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    }),
    new Date('2026-09-29T12:05:01.000Z'),
  )
  return checkout
}

describe('payment lifecycle', () => {
  it('rejects a signed provider event with an invalid timestamp', async () => {
    const fixture = setup()
    const request = fixture.provider.signedWebhook({
      type: 'payment.failed',
      providerEventId: 'evt_invalid_timestamp',
      workspaceId: 'ws_1',
      checkoutAttemptId: null,
      providerPaymentId: 'pay_invalid_timestamp',
      providerAttemptId: 'attempt_invalid_timestamp',
      amountMinor: 299_000,
      currency: 'RUB',
      failureCode: 'invalid',
      occurredAt: 'not-a-date',
    })

    await expect(fixture.provider.parseWebhook(request)).rejects.toMatchObject({
      code: 'PAYMENT_WEBHOOK_INVALID',
    })
  })

  it('rejects checkout capacity below current active CRM usage', async () => {
    const fixture = setup({ currentCrmUsage: async () => 2 })

    await expect(
      fixture.payments.createCheckout({
        workspaceId: 'ws_1',
        selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
        idempotencyKey: 'insufficient-reactivation-capacity',
        successUrl: 'https://app.aera.test/billing/result',
        cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
        at: new Date('2026-09-29T09:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_CAPACITY_BELOW_USAGE' })

    expect(
      await fixture.paymentRepo.getCheckoutAttemptByIdempotencyKey(
        'ws_1',
        'insufficient-reactivation-capacity',
      ),
    ).toBeNull()
  })

  it('creates checkout before trial by materializing subscription NONE', async () => {
    const { billing, payments } = setup()

    const checkout = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'pre-trial-checkout',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T09:00:00.000Z'),
    })

    expect(checkout).toMatchObject({
      status: 'PROVIDER_PENDING',
      amountMinor: 299_000,
    })
    expect((await billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'NONE',
      trialStart: null,
      trialEnd: null,
    })
  })

  it('rejects a second open checkout with a different idempotency key', async () => {
    const fixture = setup()
    await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'first-open',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T09:00:00.000Z'),
    })

    await expect(
      fixture.payments.createCheckout({
        workspaceId: 'ws_1',
        selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 1 },
        idempotencyKey: 'second-open',
        successUrl: 'https://app.aera.test/billing/result',
        cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
        at: new Date('2026-09-29T09:00:01.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'CHECKOUT_IN_PROGRESS' })
  })

  it('calculates checkout entirely from backend versioned prices and is idempotent', async () => {
    const { billing, payments } = setup()
    await startTrial(billing)

    const first = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 3 },
      idempotencyKey: 'checkout-key-1',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    expect(first).toMatchObject({
      id: 'checkout_1',
      status: 'PROVIDER_PENDING',
      amountMinor: 1_048_000,
      currency: 'RUB',
    })
    expect(first.redirectUrl).toContain('checkout_1')

    const repeated = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 3 },
      idempotencyKey: 'checkout-key-1',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:01.000Z'),
    })
    expect(repeated).toEqual(first)

    await expect(
      payments.createCheckout({
        workspaceId: 'ws_1',
        selection: { planCode: 'PRO', billingPeriod: 'MONTH', extraCrmSlots: 3 },
        idempotencyKey: 'checkout-key-1',
        successUrl: 'https://app.aera.test/billing/result',
        cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
        at: new Date('2026-09-29T12:00:02.000Z'),
      }),
    ).rejects.toBeInstanceOf(PaymentConflictError)

    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('TRIALING')
  })

  it('returns the completed checkout on an idempotent retry after activation', async () => {
    const fixture = setup()
    const checkout = await activateStartPlan(fixture)

    const repeated = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'activate-start-0',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:06:00.000Z'),
    })

    expect(repeated).toMatchObject({
      id: checkout.id,
      status: 'SUCCEEDED',
      amountMinor: 299_000,
    })
    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')
  })

  it('resumes a CREATED checkout after a crash between DB claim and provider session', async () => {
    const fixture = setup()
    const at = new Date('2026-09-29T09:00:00.000Z')
    const subscription = await fixture.billing.ensureSubscription('ws_1', at)
    const quote = await fixture.billing.quoteCheckout(
      { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 1 },
      at,
    )

    await fixture.paymentRepo.claimCheckoutAttempt({
      id: 'checkout_crash_recovery',
      workspaceId: 'ws_1',
      subscriptionId: subscription.id,
      idempotencyKey: 'crash-recovery',
      requestFingerprint: '3da55c9019cf24a06201fa43d7fa5953ca420fc01b0ffb709aa781f527323773',
      planId: quote.plan.id,
      planPriceId: quote.planPrice.id,
      crmAddonPriceId: quote.crmAddonPrice?.id ?? null,
      extraCrmSlots: 1,
      billingPeriod: 'MONTH',
      amountMinor: quote.amountMinor,
      currency: 'RUB',
      provider: 'test',
      status: 'CREATED',
      providerSessionId: null,
      redirectUrl: null,
      expiresAt: null,
      completedAt: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    })

    const recovered = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 1 },
      idempotencyKey: 'crash-recovery',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T09:00:01.000Z'),
    })

    expect(recovered).toMatchObject({
      id: 'checkout_crash_recovery',
      status: 'PROVIDER_PENDING',
      amountMinor: 448_000,
    })
    expect(recovered.redirectUrl).toContain('checkout_crash_recovery')
  })

  it('activates only from a verified success webhook and writes commercial entitlements', async () => {
    const { billing, entitlements, provider, payments } = setup()
    await startTrial(billing)

    const checkout = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 3 },
      idempotencyKey: 'paid-checkout',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })

    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('TRIALING')

    const webhook = provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'evt_paid_1',
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pay_1',
      providerAttemptId: 'pay_attempt_1',
      providerInvoiceId: 'invoice_1',
      documentUrl: 'https://payments.aera.invalid/invoice/1',
      amountMinor: 1_048_000,
      currency: 'RUB',
      providerCustomerId: 'customer_1',
      providerSubscriptionId: 'provider_sub_1',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })

    expect(await payments.handleWebhook(webhook, new Date('2026-09-29T12:05:01.000Z'))).toEqual({
      duplicate: false,
      processed: true,
    })

    const state = await billing.workspaceState('ws_1')
    expect(state.subscription).toMatchObject({
      status: 'ACTIVE',
      planId: 'plan_business',
      providerSubscriptionId: 'provider_sub_1',
    })
    expect(state.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'BASE_PLAN',
          planPriceId: 'price_business_rub_month_20260929',
          addonPriceId: null,
          quantity: 1,
        }),
        expect.objectContaining({
          type: 'CRM_SLOT',
          planPriceId: null,
          addonPriceId: 'crm_addon_plus_3_rub_month_20260929',
          quantity: 4,
        }),
      ]),
    )
    expect(state.slots.filter((slot) => slot.status === 'AVAILABLE')).toHaveLength(4)

    const effective = await entitlements.resolve({
      workspace: {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      trialStatus: 'EXPIRED',
      subscriptionStatus: 'ACTIVE',
      at: new Date('2026-09-30T12:00:00.000Z'),
    })
    expect(effective.accessMode).toBe('FULL')
    expect(effective.values).toMatchObject({
      'analytics.dashboard': true,
      'analytics.advanced': false,
      'crm.integrations.max': 4,
      'exports.enabled': false,
      'team.maxMembers': 5,
      'history.days': 90,
      'api.enabled': false,
      'ai.enabled': false,
    })

    const duringPastDue = await entitlements.resolve({
      workspace: {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      trialStatus: 'EXPIRED',
      subscriptionStatus: 'PAST_DUE',
      at: new Date('2026-10-30T12:00:00.000Z'),
    })
    expect(duringPastDue.accessMode).toBe('FULL')
    expect(duringPastDue.values['crm.integrations.max']).toBe(4)

    expect(await payments.checkoutStatus('ws_1', checkout.id)).toMatchObject({
      status: 'SUCCEEDED',
    })
    expect(await payments.paymentHistory('ws_1')).toHaveLength(1)

    expect(await payments.handleWebhook(webhook, new Date('2026-09-29T12:05:02.000Z'))).toEqual({
      duplicate: true,
      processed: true,
    })
    expect(await payments.paymentHistory('ws_1')).toHaveLength(1)
  })

  it('serializes concurrent delivery of the same provider webhook', async () => {
    const fixture = setup()
    await startTrial(fixture.billing)
    const checkout = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'concurrent-webhook',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    const webhook = fixture.provider.signedWebhook({
      type: 'payment.failed',
      providerEventId: 'evt_concurrent_delivery',
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pay_concurrent_delivery',
      providerAttemptId: 'attempt_concurrent_delivery',
      amountMinor: 299_000,
      currency: 'RUB',
      failureCode: 'declined',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })

    const results = await Promise.all([
      fixture.payments.handleWebhook(webhook, new Date('2026-09-29T12:05:01.000Z')),
      fixture.payments.handleWebhook(webhook, new Date('2026-09-29T12:05:01.000Z')),
    ])
    expect(results.filter((result) => result.duplicate === false)).toEqual([
      { duplicate: false, processed: true },
    ])
    expect(results.filter((result) => result.duplicate === true)).toHaveLength(1)
    expect(await fixture.payments.paymentHistory('ws_1')).toHaveLength(1)
    expect(await fixture.paymentRepo.getWebhookEventById('webhook_1')).toMatchObject({
      status: 'PROCESSED',
      attempts: 1,
    })
  })

  it('accepts an idempotent webhook replay with different JSON key order', async () => {
    const fixture = setup()
    await startTrial(fixture.billing)
    const checkout = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'canonical-replay',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })

    const first = fixture.provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'evt_canonical_replay',
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pay_canonical_replay',
      providerAttemptId: 'attempt_canonical_replay',
      providerInvoiceId: null,
      documentUrl: null,
      amountMinor: 299_000,
      currency: 'RUB',
      providerCustomerId: 'customer_1',
      providerSubscriptionId: 'provider_sub_canonical',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })
    const reordered = fixture.provider.signedWebhook({
      workspaceId: 'ws_1',
      providerEventId: 'evt_canonical_replay',
      type: 'payment.succeeded',
      occurredAt: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      periodStart: '2026-09-29T12:05:00.000Z',
      providerSubscriptionId: 'provider_sub_canonical',
      providerCustomerId: 'customer_1',
      currency: 'RUB',
      amountMinor: 299_000,
      documentUrl: null,
      providerInvoiceId: null,
      providerAttemptId: 'attempt_canonical_replay',
      providerPaymentId: 'pay_canonical_replay',
      checkoutAttemptId: checkout.id,
    })

    expect(reordered.rawBody).not.toBe(first.rawBody)
    expect(
      await fixture.payments.handleWebhook(first, new Date('2026-09-29T12:05:01.000Z')),
    ).toEqual({
      duplicate: false,
      processed: true,
    })
    expect(
      await fixture.payments.handleWebhook(reordered, new Date('2026-09-29T12:05:02.000Z')),
    ).toEqual({
      duplicate: true,
      processed: true,
    })
    expect(await fixture.payments.paymentHistory('ws_1')).toHaveLength(1)
  })

  it('rejects a signed success event when provider amount differs from the checkout snapshot', async () => {
    const { billing, provider, payments } = setup()
    await startTrial(billing)
    const checkout = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'amount-check',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })

    const webhook = provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'evt_bad_amount',
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pay_bad',
      providerAttemptId: 'attempt_bad',
      providerInvoiceId: null,
      documentUrl: null,
      amountMinor: 1,
      currency: 'RUB',
      providerCustomerId: 'customer_1',
      providerSubscriptionId: 'provider_sub_1',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })

    await expect(
      payments.handleWebhook(webhook, new Date('2026-09-29T12:05:01.000Z')),
    ).rejects.toMatchObject({ code: 'CHECKOUT_AMOUNT_MISMATCH' })
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('TRIALING')
  })

  it('never lets a late failed attempt downgrade an already successful payment', async () => {
    const { billing, provider, payments } = setup()
    await startTrial(billing)
    const checkout = await payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'late-failure',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    await payments.handleWebhook(
      provider.signedWebhook({
        type: 'payment.succeeded',
        providerEventId: 'evt_success_first',
        workspaceId: 'ws_1',
        checkoutAttemptId: checkout.id,
        providerPaymentId: 'pay_late',
        providerAttemptId: 'attempt_success',
        providerInvoiceId: null,
        documentUrl: null,
        amountMinor: 299_000,
        currency: 'RUB',
        providerCustomerId: 'customer_1',
        providerSubscriptionId: 'provider_sub_1',
        periodStart: '2026-09-29T12:05:00.000Z',
        periodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-09-29T12:05:00.000Z',
      }),
      new Date('2026-09-29T12:05:01.000Z'),
    )

    await payments.handleWebhook(
      provider.signedWebhook({
        type: 'payment.failed',
        providerEventId: 'evt_late_failure',
        workspaceId: 'ws_1',
        checkoutAttemptId: checkout.id,
        providerPaymentId: 'pay_late',
        providerAttemptId: 'attempt_failed_late',
        amountMinor: 299_000,
        currency: 'RUB',
        failureCode: 'late',
        occurredAt: '2026-09-29T12:06:00.000Z',
      }),
      new Date('2026-09-29T12:06:01.000Z'),
    )

    expect((await payments.paymentHistory('ws_1'))[0]?.status).toBe('SUCCEEDED')
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')
  })
  it('schedules cancellation without ending access immediately and can resume it', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    const canceling = await fixture.payments.scheduleCancellation(
      'ws_1',
      new Date('2026-09-30T12:00:00.000Z'),
    )
    expect(canceling).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: true,
    })
    expect(
      await fixture.payments.scheduleCancellation('ws_1', new Date('2026-09-30T12:00:30.000Z')),
    ).toEqual(canceling)

    const resumed = await fixture.payments.resumeSubscription(
      'ws_1',
      new Date('2026-09-30T12:01:00.000Z'),
    )
    expect(resumed).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
    })
    expect(
      await fixture.payments.resumeSubscription('ws_1', new Date('2026-09-30T12:01:30.000Z')),
    ).toEqual(resumed)
  })

  it('rejects a renewal failure whose amount does not match the paid configuration', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await expect(
      fixture.payments.handleWebhook(
        fixture.provider.signedWebhook({
          type: 'payment.failed',
          providerEventId: 'evt_wrong_renewal_amount',
          workspaceId: 'ws_1',
          checkoutAttemptId: null,
          providerPaymentId: 'pay_wrong_renewal_amount',
          providerAttemptId: 'attempt_wrong_renewal_amount',
          amountMinor: 1,
          currency: 'RUB',
          failureCode: 'wrong_amount',
          occurredAt: '2026-10-29T12:05:00.000Z',
        }),
        new Date('2026-10-29T12:05:01.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'CHECKOUT_AMOUNT_MISMATCH' })

    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')
  })

  it('moves active subscription through past-due, grace and expired from provider events', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.failed',
        providerEventId: 'evt_renewal_failed',
        workspaceId: 'ws_1',
        checkoutAttemptId: null,
        providerPaymentId: 'pay_failed_renewal',
        providerAttemptId: 'attempt_failed_renewal',
        amountMinor: 299_000,
        currency: 'RUB',
        failureCode: 'card_declined',
        occurredAt: '2026-10-29T12:05:00.000Z',
      }),
      new Date('2026-10-29T12:05:01.000Z'),
    )
    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('PAST_DUE')

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_grace',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'GRACE_PERIOD',
        currentPeriodStart: null,
        currentPeriodEnd: null,
        occurredAt: '2026-10-30T12:00:00.000Z',
      }),
      new Date('2026-10-30T12:00:01.000Z'),
    )
    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('GRACE_PERIOD')

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_expired',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'EXPIRED',
        currentPeriodStart: null,
        currentPeriodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-11-05T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:01.000Z'),
    )
    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('EXPIRED')

    const effective = await fixture.entitlements.resolve({
      workspace: {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      trialStatus: 'EXPIRED',
      subscriptionStatus: 'EXPIRED',
      at: new Date('2026-11-05T12:00:01.000Z'),
    })
    expect(effective.accessMode).toBe('READ_ONLY')
  })

  it('renews from provider success without a new checkout and refreshes the paid period', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.succeeded',
        providerEventId: 'evt_renewed',
        workspaceId: 'ws_1',
        checkoutAttemptId: null,
        providerPaymentId: 'pay_renewal',
        providerAttemptId: 'attempt_renewal',
        providerInvoiceId: 'invoice_renewal',
        documentUrl: null,
        amountMinor: 299_000,
        currency: 'RUB',
        providerCustomerId: 'customer_start',
        providerSubscriptionId: 'provider_sub_start',
        periodStart: '2026-10-29T12:05:00.000Z',
        periodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-10-29T12:05:00.000Z',
      }),
      new Date('2026-10-29T12:05:01.000Z'),
    )

    expect((await fixture.billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-29T12:05:00.000Z',
      currentPeriodEnd: '2026-11-29T12:05:00.000Z',
    })
    expect(await fixture.payments.paymentHistory('ws_1')).toHaveLength(2)
  })

  it('expires the old CRM add-on grant when reactivating without an add-on', async () => {
    const fixture = setup()
    await activateStartPlan(fixture, 1)

    const before = await fixture.entitlements.resolve({
      workspace: {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      trialStatus: 'EXPIRED',
      subscriptionStatus: 'ACTIVE',
      at: new Date('2026-09-30T12:00:00.000Z'),
    })
    expect(before.values['crm.integrations.max']).toBe(2)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_expired_before_reactivation',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'EXPIRED',
        currentPeriodStart: null,
        currentPeriodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-11-05T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:01.000Z'),
    )

    const checkout = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'reactivate-base-only',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-11-05T12:01:00.000Z'),
    })

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.succeeded',
        providerEventId: 'evt_reactivate_base_only',
        workspaceId: 'ws_1',
        checkoutAttemptId: checkout.id,
        providerPaymentId: 'pay_reactivate_base_only',
        providerAttemptId: 'attempt_reactivate_base_only',
        providerInvoiceId: 'invoice_reactivate_base_only',
        documentUrl: null,
        amountMinor: 299_000,
        currency: 'RUB',
        providerCustomerId: 'customer_start',
        providerSubscriptionId: 'provider_sub_reactivated',
        periodStart: '2026-11-05T12:01:00.000Z',
        periodEnd: '2026-12-05T12:01:00.000Z',
        occurredAt: '2026-11-05T12:01:01.000Z',
      }),
      new Date('2026-11-05T12:01:02.000Z'),
    )

    const after = await fixture.entitlements.resolve({
      workspace: {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      trialStatus: 'EXPIRED',
      subscriptionStatus: 'ACTIVE',
      at: new Date('2026-11-05T12:02:00.000Z'),
    })
    expect(after.values['crm.integrations.max']).toBe(1)
  })

  it('records partial and full refund state without deleting or expiring the subscription', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_partial_refund',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 100_000,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: 'https://payments.aera.invalid/refund/1',
        occurredAt: '2026-09-30T12:00:00.000Z',
      }),
      new Date('2026-09-30T12:00:01.000Z'),
    )
    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      refundedAmountMinor: 100_000,
    })
    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_full_refund',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 299_000,
        status: 'REFUNDED',
        documentUrl: 'https://payments.aera.invalid/refund/2',
        occurredAt: '2026-10-01T12:00:00.000Z',
      }),
      new Date('2026-10-01T12:00:01.000Z'),
    )
    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      status: 'REFUNDED',
      refundedAmountMinor: 299_000,
    })
    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_stale_partial_after_full',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 100_000,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: 'https://payments.aera.invalid/refund/stale',
        occurredAt: '2026-09-30T13:00:00.000Z',
      }),
      new Date('2026-10-01T12:00:02.000Z'),
    )
    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      status: 'REFUNDED',
      refundedAmountMinor: 299_000,
    })

    expect((await fixture.billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')
  })

  it('ignores out-of-order provider lifecycle events while still recording the financial fact', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_expired_newer',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'EXPIRED',
        currentPeriodStart: null,
        currentPeriodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-11-05T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:01.000Z'),
    )

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_active_older',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'ACTIVE',
        currentPeriodStart: '2026-10-29T12:05:00.000Z',
        currentPeriodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-10-30T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:01:00.000Z'),
    )

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.succeeded',
        providerEventId: 'evt_payment_older_than_expiry',
        workspaceId: 'ws_1',
        checkoutAttemptId: null,
        providerPaymentId: 'pay_older_renewal',
        providerAttemptId: 'attempt_older_renewal',
        providerInvoiceId: 'invoice_older_renewal',
        documentUrl: null,
        amountMinor: 299_000,
        currency: 'RUB',
        providerCustomerId: 'customer_start',
        providerSubscriptionId: 'provider_sub_start',
        periodStart: '2026-10-29T12:05:00.000Z',
        periodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-10-29T12:05:00.000Z',
      }),
      new Date('2026-11-05T12:02:00.000Z'),
    )

    expect((await fixture.billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'EXPIRED',
      providerStateUpdatedAt: '2026-11-05T12:00:00.000Z',
      currentPeriodEnd: '2026-10-29T12:05:00.000Z',
    })
    expect(await fixture.payments.paymentHistory('ws_1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerPaymentId: 'pay_older_renewal',
          status: 'SUCCEEDED',
        }),
      ]),
    )
  })

  it('ignores stale provider lifecycle events after a newer terminal state', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_newer_expired',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'EXPIRED',
        currentPeriodStart: null,
        currentPeriodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-11-05T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:01.000Z'),
    )
    expect((await fixture.billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'EXPIRED',
      providerStateUpdatedAt: '2026-11-05T12:00:00.000Z',
    })

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.status_changed',
        providerEventId: 'evt_stale_active',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_start',
        status: 'ACTIVE',
        currentPeriodStart: '2026-10-29T12:05:00.000Z',
        currentPeriodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-11-01T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:02.000Z'),
    )
    expect((await fixture.billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'EXPIRED',
      providerStateUpdatedAt: '2026-11-05T12:00:00.000Z',
    })

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.succeeded',
        providerEventId: 'evt_stale_renewal_success',
        workspaceId: 'ws_1',
        checkoutAttemptId: null,
        providerPaymentId: 'pay_stale_renewal',
        providerAttemptId: 'attempt_stale_renewal',
        providerInvoiceId: 'invoice_stale_renewal',
        documentUrl: null,
        amountMinor: 299_000,
        currency: 'RUB',
        providerCustomerId: 'customer_start',
        providerSubscriptionId: 'provider_sub_start',
        periodStart: '2026-10-29T12:05:00.000Z',
        periodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-11-02T12:00:00.000Z',
      }),
      new Date('2026-11-05T12:00:03.000Z'),
    )

    expect((await fixture.billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'EXPIRED',
      providerStateUpdatedAt: '2026-11-05T12:00:00.000Z',
    })
    expect(
      (await fixture.payments.paymentHistory('ws_1')).map((payment) => payment.providerPaymentId),
    ).toContain('pay_stale_renewal')
  })

  it('keeps refund state monotonic under out-of-order refund events', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_refund_partial_200',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 200_000,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: null,
        occurredAt: '2026-10-01T12:00:00.000Z',
      }),
      new Date('2026-10-01T12:00:01.000Z'),
    )

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_refund_stale_100',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 100_000,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: null,
        occurredAt: '2026-10-01T12:01:00.000Z',
      }),
      new Date('2026-10-01T12:01:01.000Z'),
    )
    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      refundedAmountMinor: 200_000,
    })

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_refund_full_299',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 299_000,
        status: 'REFUNDED',
        documentUrl: null,
        occurredAt: '2026-10-01T12:02:00.000Z',
      }),
      new Date('2026-10-01T12:02:01.000Z'),
    )
    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'payment.refunded',
        providerEventId: 'evt_refund_after_full',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_activate_start_0',
        refundedAmountMinor: 250_000,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: null,
        occurredAt: '2026-10-01T12:03:00.000Z',
      }),
      new Date('2026-10-01T12:03:01.000Z'),
    )

    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      status: 'REFUNDED',
      refundedAmountMinor: 299_000,
    })
  })

  it('applies an immediate plan upgrade only after the provider configuration webhook', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    const change = await fixture.payments.requestSubscriptionChange({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 1 },
      idempotencyKey: 'upgrade-business',
      activeBusinessIntegrationIds: ['crm_1'],
      keepIntegrationIds: [],
      at: new Date('2026-09-30T12:00:00.000Z'),
    })

    expect(change).toMatchObject({
      id: 'change_1',
      mode: 'IMMEDIATE',
      status: 'PROVIDER_ACCEPTED',
      targetTotalCrmSlots: 2,
      effectiveAt: '2026-09-30T12:00:00.000Z',
    })
    expect((await fixture.billing.paidConfiguration('ws_1'))?.plan.code).toBe('START')

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.configuration_changed',
        providerEventId: 'evt_upgrade_business',
        workspaceId: 'ws_1',
        changeRequestId: change.id,
        providerSubscriptionId: 'provider_sub_start',
        planId: 'plan_business',
        planPriceId: 'price_business_rub_month_20260929',
        crmAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
        extraCrmSlots: 1,
        currentPeriodStart: '2026-09-29T12:05:00.000Z',
        currentPeriodEnd: '2026-10-29T12:05:00.000Z',
        occurredAt: '2026-09-30T12:01:00.000Z',
      }),
      new Date('2026-09-30T12:01:01.000Z'),
    )

    const applied = await fixture.billing.paidConfiguration('ws_1')
    expect(applied).toMatchObject({
      plan: { code: 'BUSINESS' },
      crmItem: { quantity: 2 },
    })
    expect(await fixture.payments.pendingSubscriptionChange('ws_1')).toBeNull()

    const effective = await fixture.entitlements.resolveValues(
      {
        id: 'ws_1',
        name: 'WS',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: {
          maxBusinessConnections: 3,
          maxUsers: 5,
          maxLocations: 3,
          historyDays: 90,
          aiEnabled: false,
          advancedInsights: false,
          exportEnabled: false,
        },
      },
      new Date('2026-09-30T12:02:00.000Z'),
    )
    expect(effective['crm.integrations.max']).toBe(2)
  })

  it('schedules CRM downgrade for next period and applies keep-selection after commercial state', async () => {
    let fixture!: ReturnType<typeof setup>
    let observedCapacity: number | null = null
    let observedKeep: readonly string[] = []
    fixture = setup({
      applyCrmSelection: async (_workspaceId, keepIntegrationIds) => {
        observedCapacity =
          (await fixture.billing.paidConfiguration('ws_1'))?.crmItem.quantity ?? null
        observedKeep = [...keepIntegrationIds]
      },
    })
    await activateStartPlan(fixture, 1)

    await expect(
      fixture.payments.requestSubscriptionChange({
        workspaceId: 'ws_1',
        selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
        idempotencyKey: 'downgrade-missing-keep',
        activeBusinessIntegrationIds: ['crm_1', 'crm_2'],
        keepIntegrationIds: [],
        at: new Date('2026-09-30T12:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'DOWNGRADE_KEEP_SELECTION_REQUIRED' })

    const change = await fixture.payments.requestSubscriptionChange({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'downgrade-base',
      activeBusinessIntegrationIds: ['crm_1', 'crm_2'],
      keepIntegrationIds: ['crm_1'],
      at: new Date('2026-09-30T12:01:00.000Z'),
    })
    expect(change).toMatchObject({
      mode: 'NEXT_PERIOD',
      status: 'PROVIDER_ACCEPTED',
      targetTotalCrmSlots: 1,
      effectiveAt: '2026-10-29T12:05:00.000Z',
    })
    expect((await fixture.billing.paidConfiguration('ws_1'))?.crmItem.quantity).toBe(2)

    await expect(
      fixture.payments.handleWebhook(
        fixture.provider.signedWebhook({
          type: 'subscription.configuration_changed',
          providerEventId: 'evt_downgrade_too_early',
          workspaceId: 'ws_1',
          changeRequestId: change.id,
          providerSubscriptionId: 'provider_sub_start',
          planId: 'plan_start',
          planPriceId: 'price_start_rub_month_20260929',
          crmAddonPriceId: null,
          extraCrmSlots: 0,
          currentPeriodStart: '2026-09-29T12:05:00.000Z',
          currentPeriodEnd: '2026-10-29T12:05:00.000Z',
          occurredAt: '2026-09-30T12:02:00.000Z',
        }),
        new Date('2026-09-30T12:02:01.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGE_NOT_ALLOWED' })
    expect((await fixture.billing.paidConfiguration('ws_1'))?.crmItem.quantity).toBe(2)

    await fixture.payments.handleWebhook(
      fixture.provider.signedWebhook({
        type: 'subscription.configuration_changed',
        providerEventId: 'evt_downgrade_base',
        workspaceId: 'ws_1',
        changeRequestId: change.id,
        providerSubscriptionId: 'provider_sub_start',
        planId: 'plan_start',
        planPriceId: 'price_start_rub_month_20260929',
        crmAddonPriceId: null,
        extraCrmSlots: 0,
        currentPeriodStart: '2026-10-29T12:05:00.000Z',
        currentPeriodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-10-29T12:05:00.000Z',
      }),
      new Date('2026-10-29T12:05:01.000Z'),
    )

    expect(observedCapacity).toBe(1)
    expect(observedKeep).toEqual(['crm_1'])
    expect((await fixture.billing.paidConfiguration('ws_1'))?.crmItem.quantity).toBe(1)
    expect(await fixture.payments.pendingSubscriptionChange('ws_1')).toBeNull()
  })

  it('rejects a second pending subscription change with a different idempotency key', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.requestSubscriptionChange({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'first-change',
      activeBusinessIntegrationIds: ['crm_1'],
      keepIntegrationIds: [],
      at: new Date('2026-09-30T12:00:00.000Z'),
    })

    await expect(
      fixture.payments.requestSubscriptionChange({
        workspaceId: 'ws_1',
        selection: { planCode: 'PRO', billingPeriod: 'MONTH', extraCrmSlots: 0 },
        idempotencyKey: 'second-change',
        activeBusinessIntegrationIds: ['crm_1'],
        keepIntegrationIds: [],
        at: new Date('2026-09-30T12:00:01.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGE_NOT_ALLOWED' })
  })

  it('blocks cancellation while a subscription change is pending', async () => {
    const fixture = setup()
    await activateStartPlan(fixture)

    await fixture.payments.requestSubscriptionChange({
      workspaceId: 'ws_1',
      selection: { planCode: 'BUSINESS', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'pending-before-cancel',
      activeBusinessIntegrationIds: ['crm_1'],
      keepIntegrationIds: [],
      at: new Date('2026-09-30T12:00:00.000Z'),
    })

    await expect(
      fixture.payments.scheduleCancellation('ws_1', new Date('2026-09-30T12:00:01.000Z')),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGE_NOT_ALLOWED' })
  })

  it('recovers a REQUESTED plan change after provider success persistence failure', async () => {
    const fixture = setup({ failAcceptedChangeSaveOnce: true })
    await activateStartPlan(fixture)

    const input = {
      workspaceId: 'ws_1',
      selection: {
        planCode: 'BUSINESS' as const,
        billingPeriod: 'MONTH' as const,
        extraCrmSlots: 0 as const,
      },
      idempotencyKey: 'recover-change',
      activeBusinessIntegrationIds: ['crm_1'],
      keepIntegrationIds: [] as string[],
      at: new Date('2026-09-30T12:00:00.000Z'),
    }

    await expect(fixture.payments.requestSubscriptionChange(input)).rejects.toThrow(
      /simulated subscription-change persistence failure/,
    )
    expect(await fixture.payments.pendingSubscriptionChange('ws_1')).toMatchObject({
      id: 'change_1',
      status: 'REQUESTED',
    })

    const recovered = await fixture.payments.requestSubscriptionChange({
      ...input,
      at: new Date('2026-09-30T12:00:01.000Z'),
    })
    expect(recovered).toMatchObject({
      id: 'change_1',
      mode: 'IMMEDIATE',
      status: 'PROVIDER_ACCEPTED',
    })
  })

  it('replays only a durable FAILED webhook and enforces workspace ownership', async () => {
    const fixture = setup()
    await startTrial(fixture.billing)
    const checkout = await fixture.payments.createCheckout({
      workspaceId: 'ws_1',
      selection: { planCode: 'START', billingPeriod: 'MONTH', extraCrmSlots: 0 },
      idempotencyKey: 'admin-webhook-retry',
      successUrl: 'https://app.aera.test/billing/result',
      cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    const payload = {
      type: 'payment.failed' as const,
      providerEventId: 'evt_admin_retry',
      workspaceId: 'ws_1',
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pay_admin_retry',
      providerAttemptId: 'attempt_admin_retry',
      amountMinor: 299_000,
      currency: 'RUB' as const,
      failureCode: 'temporary_provider_error',
      occurredAt: '2026-09-29T12:01:00.000Z',
    }
    await fixture.paymentRepo.claimWebhookEvent({
      id: 'webhook_admin_retry',
      provider: 'test',
      providerEventId: payload.providerEventId,
      type: payload.type,
      payload,
      receivedAt: '2026-09-29T12:01:01.000Z',
      processedAt: '2026-09-29T12:01:02.000Z',
      status: 'FAILED',
      error: 'simulated previous processing failure',
      attempts: 1,
    })

    await expect(
      fixture.payments.retryWebhook(
        'ws_other',
        'webhook_admin_retry',
        new Date('2026-09-29T12:02:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'WEBHOOK_WORKSPACE_MISMATCH' })

    const concurrentRetries = await Promise.allSettled([
      fixture.payments.retryWebhook(
        'ws_1',
        'webhook_admin_retry',
        new Date('2026-09-29T12:02:01.000Z'),
      ),
      fixture.payments.retryWebhook(
        'ws_1',
        'webhook_admin_retry',
        new Date('2026-09-29T12:02:01.000Z'),
      ),
    ])
    const retryWinners = concurrentRetries.filter(
      (
        result,
      ): result is PromiseFulfilledResult<
        Awaited<ReturnType<typeof fixture.payments.retryWebhook>>
      > => result.status === 'fulfilled',
    )
    const retryLosers = concurrentRetries.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(retryWinners).toHaveLength(1)
    expect(retryWinners[0]!.value).toEqual({
      eventId: 'webhook_admin_retry',
      processed: true,
      attempts: 2,
    })
    expect(retryLosers).toHaveLength(1)
    expect(retryLosers[0]!.reason).toBeInstanceOf(PaymentConflictError)
    expect((retryLosers[0]!.reason as PaymentConflictError).code).toBe('WEBHOOK_RETRY_NOT_ALLOWED')
    expect(await fixture.paymentRepo.getWebhookEventById('webhook_admin_retry')).toMatchObject({
      status: 'PROCESSED',
      attempts: 2,
      error: null,
    })
    expect((await fixture.payments.paymentHistory('ws_1'))[0]).toMatchObject({
      providerPaymentId: 'pay_admin_retry',
      status: 'FAILED',
    })

    await expect(
      fixture.payments.retryWebhook(
        'ws_1',
        'webhook_admin_retry',
        new Date('2026-09-29T12:03:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'WEBHOOK_RETRY_NOT_ALLOWED' })
  })
})
