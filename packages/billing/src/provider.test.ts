import { describe, expect, it } from 'vitest'
import { PaymentWebhookInvalidError, TestPaymentProvider } from './provider'

describe('payment provider webhook validation', () => {
  const provider = () => new TestPaymentProvider('test-secret')

  it('rejects a correctly signed event with an invalid monetary shape', async () => {
    const p = provider()
    const request = p.signedRawWebhook(
      JSON.stringify({
        type: 'payment.succeeded',
        providerEventId: 'evt_invalid_amount',
        workspaceId: 'ws_1',
        checkoutAttemptId: 'checkout_1',
        providerPaymentId: 'pay_1',
        providerAttemptId: 'attempt_1',
        providerInvoiceId: null,
        documentUrl: null,
        amountMinor: '299000',
        currency: 'RUB',
        providerCustomerId: 'customer_1',
        providerSubscriptionId: 'subscription_1',
        periodStart: '2026-09-29T12:00:00.000Z',
        periodEnd: '2026-10-29T12:00:00.000Z',
        occurredAt: '2026-09-29T12:00:00.000Z',
      }),
    )

    await expect(p.parseWebhook(request)).rejects.toBeInstanceOf(PaymentWebhookInvalidError)
  })

  it('rejects a correctly signed lifecycle event with malformed period timestamps', async () => {
    const p = provider()
    const request = p.signedRawWebhook(
      JSON.stringify({
        type: 'subscription.status_changed',
        providerEventId: 'evt_invalid_period',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'subscription_1',
        status: 'ACTIVE',
        currentPeriodStart: 'not-a-date',
        currentPeriodEnd: null,
        occurredAt: '2026-09-29T12:00:00.000Z',
      }),
    )

    await expect(p.parseWebhook(request)).rejects.toBeInstanceOf(PaymentWebhookInvalidError)
  })

  it('rejects a correctly signed event with an invalid occurredAt timestamp', async () => {
    const p = provider()
    const request = p.signedRawWebhook(
      JSON.stringify({
        type: 'payment.refunded',
        providerEventId: 'evt_invalid_occurred',
        workspaceId: 'ws_1',
        providerPaymentId: 'pay_1',
        refundedAmountMinor: 100,
        status: 'PARTIALLY_REFUNDED',
        documentUrl: null,
        occurredAt: 'not-a-date',
      }),
    )

    await expect(p.parseWebhook(request)).rejects.toBeInstanceOf(PaymentWebhookInvalidError)
  })

  it('rejects lifecycle status encoded as a non-string JSON value', async () => {
    const p = provider()
    const request = p.signedRawWebhook(
      JSON.stringify({
        type: 'subscription.status_changed',
        providerEventId: 'evt_array_status',
        workspaceId: 'ws_1',
        providerSubscriptionId: 'subscription_1',
        status: ['ACTIVE'],
        currentPeriodStart: null,
        currentPeriodEnd: null,
        occurredAt: '2026-09-29T12:00:00.000Z',
      }),
    )

    await expect(p.parseWebhook(request)).rejects.toBeInstanceOf(PaymentWebhookInvalidError)
  })
})
