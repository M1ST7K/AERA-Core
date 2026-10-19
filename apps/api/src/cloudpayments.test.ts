import { describe, expect, it } from 'vitest'
import {
  CloudPaymentsClient,
  cloudPaymentsHmac,
  parseAndVerifyCloudPaymentsNotification,
  verifyCloudPaymentsHmac,
  type CloudPaymentsTransport,
} from './cloudpayments'

const orderResponse = (overrides: Record<string, unknown> = {}) => ({
  Model: {
    Id: 'f2K8LV6reGE9WBFn',
    Number: 61,
    Amount: 49,
    Currency: 'USD',
    Description: 'AERA START',
    RequireConfirmation: false,
    Url: 'https://orders.cloudpayments.ru/d/f2K8LV6reGE9WBFn',
    ...overrides,
  },
  Success: true,
})

const transactionResponse = (overrides: Record<string, unknown> = {}) => ({
  Success: true,
  Message: null,
  Model: {
    TransactionId: 891583633,
    Amount: 49,
    Currency: 'USD',
    InvoiceId: 'chk_123',
    AccountId: 'ws_global',
    Status: 'Completed',
    ConfirmDateIso: '2026-10-20T12:01:00.000Z',
    ...overrides,
  },
})

describe('CloudPayments provider boundary', () => {
  it('creates a USD hosted order with Basic auth and X-Request-ID without leaking secrets', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const transport: CloudPaymentsTransport = async (url, init) => {
      seenUrl = url
      seenInit = init
      return new Response(JSON.stringify(orderResponse()), { status: 200 })
    }
    const client = new CloudPaymentsClient(
      {
        publicId: 'pk_test_123',
        apiSecret: 'secret-456',
        successUrl: 'https://aera-platform.ru/billing/success',
        failUrl: 'https://aera-platform.ru/billing/fail',
      },
      transport,
    )

    const order = await client.createOrder({
      amountMinor: 4_900,
      invoiceId: 'chk_123',
      accountId: 'ws_global',
      description: 'AERA START',
      idempotencyKey: 'chk_123',
    })

    expect(seenUrl).toBe('https://api.cloudpayments.ru/orders/create')
    const headers = new Headers(seenInit?.headers)
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from('pk_test_123:secret-456').toString('base64')}`,
    )
    expect(headers.get('x-request-id')).toBe('chk_123')
    const body = JSON.parse(String(seenInit?.body)) as Record<string, unknown>
    expect(body).toMatchObject({
      Amount: 49,
      Currency: 'USD',
      Description: 'AERA START',
      InvoiceId: 'chk_123',
      AccountId: 'ws_global',
      SendEmail: false,
      RequireConfirmation: false,
      SuccessRedirectUrl: 'https://aera-platform.ru/billing/success',
      FailRedirectUrl: 'https://aera-platform.ru/billing/fail',
    })
    expect(JSON.stringify(body)).not.toContain('secret-456')
    expect(order).toEqual({
      orderId: 'f2K8LV6reGE9WBFn',
      invoiceId: 'chk_123',
      accountId: 'ws_global',
      amountMinor: 4_900,
      currency: 'USD',
      confirmationUrl: 'https://orders.cloudpayments.ru/d/f2K8LV6reGE9WBFn',
    })
  })

  it('revalidates transaction identity, amount, currency and status by InvoiceId', async () => {
    const client = new CloudPaymentsClient(
      { publicId: 'pk_test_123', apiSecret: 'secret-456' },
      async (url, init) => {
        expect(url).toBe('https://api.cloudpayments.ru/v2/payments/find')
        expect(JSON.parse(String(init.body))).toEqual({ InvoiceId: 'chk_123' })
        return new Response(JSON.stringify(transactionResponse()), { status: 200 })
      },
    )

    await expect(client.findPayment('chk_123')).resolves.toEqual({
      transactionId: '891583633',
      invoiceId: 'chk_123',
      accountId: 'ws_global',
      providerStatus: 'Completed',
      state: 'succeeded',
      amountMinor: 4_900,
      currency: 'USD',
      paid: true,
      paidAt: '2026-10-20T12:01:00.000Z',
    })
  })

  it('does not trust API Success as payment success when transaction status is declined', async () => {
    const client = new CloudPaymentsClient(
      { publicId: 'pk_test_123', apiSecret: 'secret-456' },
      async () =>
        new Response(
          JSON.stringify(
            transactionResponse({ Status: 'Declined', ConfirmDateIso: null }),
          ),
          { status: 200 },
        ),
    )
    await expect(client.findPayment('chk_123')).resolves.toMatchObject({
      state: 'canceled',
      paid: false,
      paidAt: null,
    })
  })

  it('verifies the exact raw notification body with HMAC-SHA256/base64', () => {
    const secret = 'secret-456'
    const rawBody = new URLSearchParams({
      TransactionId: '891583633',
      Amount: '49.00',
      Currency: 'USD',
      InvoiceId: 'chk_123',
      AccountId: 'ws_global',
      Status: 'Completed',
    }).toString()
    const signature = cloudPaymentsHmac(rawBody, secret)

    expect(verifyCloudPaymentsHmac(rawBody, signature, secret)).toBe(true)
    expect(
      parseAndVerifyCloudPaymentsNotification({ rawBody, signature, apiSecret: secret }),
    ).toEqual({
      transactionId: '891583633',
      invoiceId: 'chk_123',
      accountId: 'ws_global',
      amountMinor: 4_900,
      currency: 'USD',
      providerStatus: 'Completed',
      state: 'succeeded',
      providerEventId: '891583633:Completed',
    })
    expect(() =>
      parseAndVerifyCloudPaymentsNotification({
        rawBody: rawBody.replace('49.00', '1.00'),
        signature,
        apiSecret: secret,
      }),
    ).toThrow(/signature/i)
  })

  it('fails closed on wrong currency, amount or unsafe URL', async () => {
    const wrongCurrency = new CloudPaymentsClient(
      { publicId: 'pk_test_123', apiSecret: 'secret-456' },
      async () =>
        new Response(JSON.stringify(orderResponse({ Currency: 'RUB' })), { status: 200 }),
    )
    await expect(
      wrongCurrency.createOrder({
        amountMinor: 4_900,
        invoiceId: 'chk_123',
        accountId: 'ws_global',
        description: 'AERA START',
        idempotencyKey: 'chk_123',
      }),
    ).rejects.toThrow(/currency must be USD/)

    const wrongAmount = new CloudPaymentsClient(
      { publicId: 'pk_test_123', apiSecret: 'secret-456' },
      async () => new Response(JSON.stringify(orderResponse({ Amount: 1 })), { status: 200 }),
    )
    await expect(
      wrongAmount.createOrder({
        amountMinor: 4_900,
        invoiceId: 'chk_123',
        accountId: 'ws_global',
        description: 'AERA START',
        idempotencyKey: 'chk_123',
      }),
    ).rejects.toThrow(/amount does not match/)

    expect(
      () =>
        new CloudPaymentsClient({
          publicId: 'pk_test_123',
          apiSecret: 'secret-456',
          successUrl: 'http://aera-platform.ru/billing/success',
        }),
    ).toThrow(/HTTPS/)
  })
})
