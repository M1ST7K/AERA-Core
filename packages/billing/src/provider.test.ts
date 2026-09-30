import { describe, expect, it } from 'vitest'
import { PaymentWebhookInvalidError, TestPaymentProvider } from './provider'

describe('TestPaymentProvider webhook verification', () => {
  it('rejects a correctly signed but structurally invalid webhook', async () => {
    const provider = new TestPaymentProvider('secret')
    const rawBody = JSON.stringify({
      type: 'payment.succeeded',
      providerEventId: 'evt_invalid',
      workspaceId: 'ws_1',
      occurredAt: '2026-09-30T10:00:00.000Z',
      amountMinor: '299000',
    })

    await expect(provider.parseWebhook(provider.signedRawWebhook(rawBody))).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

  it('rejects malformed provider timestamps even with a valid signature', async () => {
    const provider = new TestPaymentProvider('secret')
    const rawBody = JSON.stringify({
      type: 'subscription.status_changed',
      providerEventId: 'evt_bad_time',
      workspaceId: 'ws_1',
      occurredAt: 'not-a-time',
      providerSubscriptionId: 'sub_provider_1',
      status: 'ACTIVE',
      currentPeriodStart: null,
      currentPeriodEnd: null,
    })

    await expect(provider.parseWebhook(provider.signedRawWebhook(rawBody))).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })
})
