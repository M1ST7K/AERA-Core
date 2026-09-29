import { EntitlementService, MemoryEntitlementRepository } from '@aera/entitlements'
import { describe, expect, it } from 'vitest'
import {
  BillingFoundationService,
  PaymentConflictError,
  PaymentService,
  PaymentValidationError,
  TestPaymentProvider,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
} from './index'

function setup() {
  const billingRepo = canonicalMemoryBillingRepository()
  let slotSeq = 0
  const billing = new BillingFoundationService(billingRepo, {
    subscription: () => 'sub_1',
    slot: () => `slot_${++slotSeq}`,
  })
  const entitlementRepo = new MemoryEntitlementRepository()
  const entitlements = new EntitlementService(entitlementRepo)
  const provider = new TestPaymentProvider('test-secret')
  let paymentSeq = 0
  let webhookSeq = 0
  const payments = new PaymentService(
    billing,
    memoryPaymentRepository(),
    entitlementRepo,
    provider,
    {
      checkout: () => 'checkout_1',
      payment: () => `payment_${++paymentSeq}`,
      paymentAttempt: () => `attempt_${paymentSeq}`,
      webhook: () => `webhook_${++webhookSeq}`,
    },
  )
  return { billing, entitlementRepo, entitlements, provider, payments }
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

describe('payment lifecycle', () => {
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

  it('does not invent annual CRM add-on pricing', async () => {
    const { billing, payments } = setup()
    await startTrial(billing)

    await expect(
      payments.createCheckout({
        workspaceId: 'ws_1',
        selection: { planCode: 'BUSINESS', billingPeriod: 'YEAR', extraCrmSlots: 1 },
        idempotencyKey: 'annual-addon',
        successUrl: 'https://app.aera.test/billing/result',
        cancelUrl: 'https://app.aera.test/billing/result?canceled=1',
        at: new Date('2026-09-29T12:00:00.000Z'),
      }),
    ).rejects.toMatchObject<Partial<PaymentValidationError>>({
      code: 'CRM_ADDON_PERIOD_UNAVAILABLE',
    })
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
      'analytics.advanced': true,
      'crm.integrations.max': 4,
      'exports.enabled': true,
      'team.maxMembers': 15,
      'history.days': 180,
      'api.enabled': true,
      'ai.enabled': true,
    })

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
})
