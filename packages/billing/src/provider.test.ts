import { describe, expect, it } from 'vitest'
import { PaymentWebhookInvalidError, TestPaymentProvider } from './provider'

describe('payment provider webhook validation', () => {
  it('rejects a correctly signed event with an invalid monetary shape', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const request = provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'evt_invalid_amount',
      workspaceId: 'ws_1',
      checkoutAttemptId: 'checkout_1',
      providerPaymentId: 'pay_1',
      providerAttemptId: 'attempt_1',
      providerInvoiceId: null,
      documentUrl: null,
      amountMinor: 0,
      currency: 'RUB',
      providerCustomerId: 'customer_1',
      providerSubscriptionId: 'subscription_1',
      periodStart: '2026-09-29T12:00:00.000Z',
      periodEnd: '2026-10-29T12:00:00.000Z',
      occurredAt: '2026-09-29T12:00:00.000Z',
    } as never)

    await expect(provider.parseWebhook(request)).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

  it('rejects a correctly signed lifecycle event with malformed period timestamps', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const request = provider.signedWebhook({
      type: 'subscription.status_changed',
      providerEventId: 'evt_invalid_period',
      workspaceId: 'ws_1',
      providerSubscriptionId: 'subscription_1',
      status: 'ACTIVE',
      currentPeriodStart: 'not-a-date',
      currentPeriodEnd: null,
      occurredAt: '2026-09-29T12:00:00.000Z',
    } as never)

    await expect(provider.parseWebhook(request)).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

  it('rejects a correctly signed event with an invalid occurredAt timestamp', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const request = provider.signedWebhook({
      type: 'payment.refunded',
      providerEventId: 'evt_invalid_occurred',
      workspaceId: 'ws_1',
      providerPaymentId: 'pay_1',
      refundedAmountMinor: 100,
      status: 'PARTIALLY_REFUNDED',
      documentUrl: null,
      occurredAt: 'not-a-date',
    } as never)

    await expect(provider.parseWebhook(request)).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

  it('rejects lifecycle status encoded as a non-string JSON value', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const request = provider.signedWebhook({
      type: 'subscription.status_changed',
      providerEventId: 'evt_array_status',
      workspaceId: 'ws_1',
      providerSubscriptionId: 'subscription_1',
      status: ['ACTIVE'],
      currentPeriodStart: null,
      currentPeriodEnd: null,
      occurredAt: '2026-09-29T12:00:00.000Z',
    } as never)

    await expect(provider.parseWebhook(request)).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

  it('accepts a signed subscription configuration change', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const event = {
      type: 'subscription.configuration_changed' as const,
      providerEventId: 'evt_configuration_changed',
      workspaceId: 'ws_1',
      changeRequestId: 'change_1',
      providerSubscriptionId: 'subscription_1',
      planId: 'plan_business',
      planPriceId: 'price_business_rub_month_20260929',
      crmAddonPriceId: 'crm_addon_plus_3_rub_month_20260929',
      extraCrmSlots: 3,
      currentPeriodStart: '2026-09-29T12:00:00.000Z',
      currentPeriodEnd: '2026-10-29T12:00:00.000Z',
      occurredAt: '2026-09-29T12:00:00.000Z',
    }
    const request = provider.signedWebhook(event)
    await expect(provider.parseWebhook(request)).resolves.toEqual(event)
  })

  it('rejects a signed configuration change with unsupported CRM capacity', async () => {
    const provider = new TestPaymentProvider('test-secret')
    const request = provider.signedWebhook({
      type: 'subscription.configuration_changed',
      providerEventId: 'evt_configuration_bad_slots',
      workspaceId: 'ws_1',
      changeRequestId: 'change_1',
      providerSubscriptionId: 'subscription_1',
      planId: 'plan_business',
      planPriceId: 'price_business_rub_month_20260929',
      crmAddonPriceId: null,
      extraCrmSlots: 2,
      currentPeriodStart: '2026-09-29T12:00:00.000Z',
      currentPeriodEnd: '2026-10-29T12:00:00.000Z',
      occurredAt: '2026-09-29T12:00:00.000Z',
    } as never)

    await expect(provider.parseWebhook(request)).rejects.toBeInstanceOf(
      PaymentWebhookInvalidError,
    )
  })

})
