import { describe, expect, it } from 'vitest'
import {
  BillingFoundationService,
  canonicalMemoryBillingRepository,
} from './index'
import {
  MemoryPaymentRepository,
  PaymentConflictError,
  PaymentService,
  PaymentWebhookInvalidError,
  SignedTestPaymentProvider,
} from './payment'

function fixture() {
  let seq = 0
  const billing = new BillingFoundationService(canonicalMemoryBillingRepository(), {
    subscription: () => `sub_${++seq}`,
    item: () => `item_${++seq}`,
    slot: () => `slot_${++seq}`,
  })
  const repo = new MemoryPaymentRepository()
  const provider = new SignedTestPaymentProvider('test-secret')
  const payments = new PaymentService(repo, billing, provider, {
    checkout: () => `checkout_${++seq}`,
    webhook: () => `webhook_${++seq}`,
    payment: () => `payment_${++seq}`,
    invoice: () => `invoice_${++seq}`,
    paymentAttempt: () => `attempt_${++seq}`,
  })
  return { billing, repo, provider, payments }
}

async function checkoutFixture() {
  const fx = fixture()
  await fx.billing.syncTrialSubscription({
    workspaceId: 'ws_1',
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:00.000Z'),
  })
  const checkout = await fx.payments.createCheckout({
    workspaceId: 'ws_1',
    actorUserId: 'user_1',
    planCode: 'BUSINESS',
    returnUrl: 'https://aera.example/billing/result',
    at: new Date('2026-09-29T12:00:00.000Z'),
  })
  return { ...fx, checkout }
}

const successEvent = (checkoutId: string) =>
  ({
    id: 'event_checkout_success_1',
    type: 'checkout.succeeded',
    workspaceId: 'ws_1',
    checkoutAttemptId: checkoutId,
    providerPaymentId: 'pay_1',
    providerInvoiceId: 'inv_1',
    providerAttemptId: 'attempt_provider_1',
    providerCustomerId: 'customer_1',
    providerSubscriptionId: 'provider_sub_1',
    amountMinor: 699_000,
    currency: 'RUB',
    currentPeriodStart: '2026-09-29T12:05:00.000Z',
    currentPeriodEnd: '2026-10-29T12:05:00.000Z',
    occurredAt: '2026-09-29T12:05:00.000Z',
  }) as const

describe('payment lifecycle', () => {
  it('creates checkout from backend price and never accepts a client amount', async () => {
    const { checkout } = await checkoutFixture()
    expect(checkout.status).toBe('REDIRECTED')
    expect(checkout.planCode).toBe('BUSINESS')
    expect(checkout.amountMinor).toBe(699_000)
    expect(checkout.currency).toBe('RUB')
  })

  it('prevents a second open checkout for another plan in the same workspace', async () => {
    const { payments } = await checkoutFixture()
    await expect(
      payments.createCheckout({
        workspaceId: 'ws_1',
        actorUserId: 'user_1',
        planCode: 'PRO',
        returnUrl: 'https://aera.example/billing/result',
        at: new Date('2026-09-29T12:00:01.000Z'),
      }),
    ).rejects.toThrow(/Another checkout is already open/)
  })

  it('activates subscription only after a verified webhook and is replay-idempotent', async () => {
    const { payments, provider, billing, checkout, repo } = await checkoutFixture()
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('TRIALING')

    const request = provider.sign(successEvent(checkout.id))
    const first = await payments.handleWebhook(request, new Date('2026-09-29T12:05:01.000Z'))
    const second = await payments.handleWebhook(request, new Date('2026-09-29T12:05:02.000Z'))

    expect(first.processed).toBe(true)
    expect(second.duplicate).toBe(true)
    expect((await billing.workspaceState('ws_1')).subscription).toMatchObject({
      status: 'ACTIVE',
      planId: 'plan_business',
      providerSubscriptionId: 'provider_sub_1',
    })
    expect((await payments.checkoutStatus('ws_1', checkout.id)).status).toBe('SUCCEEDED')
    expect((await repo.getPaymentByProviderId('pay_1'))?.status).toBe('SUCCEEDED')
  })

  it('rejects amount mismatch before paid activation', async () => {
    const { payments, provider, billing, checkout } = await checkoutFixture()
    const event = { ...successEvent(checkout.id), id: 'event_bad_amount', amountMinor: 1 }
    await expect(
      payments.handleWebhook(provider.sign(event), new Date('2026-09-29T12:05:01.000Z')),
    ).rejects.toBeInstanceOf(PaymentConflictError)
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('TRIALING')
  })

  it('rejects an invalid webhook signature', async () => {
    const { payments } = await checkoutFixture()
    await expect(
      payments.handleWebhook(
        {
          rawBody: JSON.stringify(successEvent('checkout_unknown')),
          headers: { 'x-aera-test-signature': 'invalid' },
        },
        new Date('2026-09-29T12:05:01.000Z'),
      ),
    ).rejects.toBeInstanceOf(PaymentWebhookInvalidError)
  })

  it('moves renewal failure to PAST_DUE and recovery to ACTIVE', async () => {
    const { payments, provider, billing, checkout } = await checkoutFixture()
    await payments.handleWebhook(
      provider.sign(successEvent(checkout.id)),
      new Date('2026-09-29T12:05:01.000Z'),
    )

    await payments.handleWebhook(
      provider.sign({
        id: 'event_fail_1',
        type: 'invoice.payment_failed',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_1',
        providerPaymentId: 'pay_fail_1',
        providerInvoiceId: 'inv_2',
        providerAttemptId: 'attempt_fail_1',
        amountMinor: 699_000,
        currency: 'RUB',
        failureCode: 'DECLINED',
        occurredAt: '2026-10-29T12:05:00.000Z',
      }),
      new Date('2026-10-29T12:05:01.000Z'),
    )
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('PAST_DUE')

    await payments.handleWebhook(
      provider.sign({
        id: 'event_paid_2',
        type: 'invoice.paid',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'provider_sub_1',
        providerPaymentId: 'pay_2',
        providerInvoiceId: 'inv_2',
        providerAttemptId: 'attempt_paid_2',
        amountMinor: 699_000,
        currency: 'RUB',
        currentPeriodStart: '2026-10-29T12:05:00.000Z',
        currentPeriodEnd: '2026-11-29T12:05:00.000Z',
        occurredAt: '2026-10-29T12:15:00.000Z',
      }),
      new Date('2026-10-29T12:15:01.000Z'),
    )
    expect((await billing.workspaceState('ws_1')).subscription?.status).toBe('ACTIVE')
  })

  it('records partial and full refunds without treating redirect state as authority', async () => {
    const { payments, provider, repo, checkout } = await checkoutFixture()
    await payments.handleWebhook(
      provider.sign(successEvent(checkout.id)),
      new Date('2026-09-29T12:05:01.000Z'),
    )
    await payments.handleWebhook(
      provider.sign({
        id: 'event_refund_partial',
        type: 'refund.succeeded',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_1',
        refundAmountMinor: 100_000,
        occurredAt: '2026-09-30T10:00:00.000Z',
      }),
      new Date('2026-09-30T10:00:01.000Z'),
    )
    expect((await repo.getPaymentByProviderId('pay_1'))?.status).toBe('PARTIALLY_REFUNDED')

    await payments.handleWebhook(
      provider.sign({
        id: 'event_refund_rest',
        type: 'refund.succeeded',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_1',
        refundAmountMinor: 599_000,
        occurredAt: '2026-09-30T11:00:00.000Z',
      }),
      new Date('2026-09-30T11:00:01.000Z'),
    )
    expect((await repo.getPaymentByProviderId('pay_1'))?.status).toBe('REFUNDED')
  })

  it('schedules cancellation and can resume before period end', async () => {
    const { payments, provider, billing, checkout } = await checkoutFixture()
    await payments.handleWebhook(
      provider.sign(successEvent(checkout.id)),
      new Date('2026-09-29T12:05:01.000Z'),
    )

    await payments.requestCancellation('ws_1', new Date('2026-09-30T00:00:00.000Z'))
    expect((await billing.workspaceState('ws_1')).subscription?.cancelAtPeriodEnd).toBe(true)

    await payments.requestResume('ws_1', new Date('2026-10-01T00:00:00.000Z'))
    expect((await billing.workspaceState('ws_1')).subscription?.cancelAtPeriodEnd).toBe(false)
  })
})
