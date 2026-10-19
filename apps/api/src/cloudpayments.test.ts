import { describe, expect, it, vi } from 'vitest'
import {
  cloudPaymentsHmac,
  CloudPaymentsClient,
  normalizeCloudPaymentsStatus,
  parseCloudPaymentsNotification,
  verifyCloudPaymentsHmac,
} from './cloudpayments'

const SECRET = 'cp-secret'

describe('CloudPayments adapter', () => {
  it('authenticates notification raw body with HMAC-SHA256 base64', () => {
    const body =
      'TransactionId=123456&Amount=49.00&Currency=USD&InvoiceId=chk_123&AccountId=ws_1&Status=Completed'
    const signature = cloudPaymentsHmac(body, SECRET)
    expect(verifyCloudPaymentsHmac(body, signature, SECRET)).toBe(true)
    expect(verifyCloudPaymentsHmac(`${body}&x=1`, signature, SECRET)).toBe(false)
    expect(verifyCloudPaymentsHmac(body, null, SECRET)).toBe(false)
  })

  it('parses Pay notifications in exact minor units', () => {
    const body =
      'TransactionId=123456&Amount=49.00&Currency=USD&InvoiceId=chk_123&AccountId=ws_1&Status=Completed'
    expect(parseCloudPaymentsNotification(body)).toEqual({
      transactionId: '123456',
      invoiceId: 'chk_123',
      amountMinor: 4900,
      currency: 'USD',
      providerStatus: 'Completed',
      state: 'succeeded',
      accountId: 'ws_1',
      providerEventId: '123456:Completed',
    })
    expect(() =>
      parseCloudPaymentsNotification(
        'TransactionId=1&Amount=49.001&Currency=USD&InvoiceId=x&Status=Completed',
      ),
    ).toThrow(/amount/i)
  })

  it('normalizes only completed payment as succeeded', () => {
    expect(normalizeCloudPaymentsStatus('Completed')).toBe('succeeded')
    expect(normalizeCloudPaymentsStatus('Authorized')).toBe('waiting_for_capture')
    expect(normalizeCloudPaymentsStatus('Declined')).toBe('canceled')
    expect(normalizeCloudPaymentsStatus('FutureStatus')).toBe('pending')
  })

  it('creates hosted USD invoice without handling card data in Core', async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({
        authorization: `Basic ${Buffer.from('pk_test:cp-secret').toString('base64')}`,
        'content-type': 'application/json',
        'x-request-id': 'chk_123',
      })
      const request = JSON.parse(String(init.body)) as Record<string, unknown>
      expect(request).toEqual({
        Amount: 49,
        Currency: 'USD',
        Description: 'AERA START',
        RequireConfirmation: false,
        SendEmail: false,
        InvoiceId: 'chk_123',
        AccountId: 'ws_1',
        SuccessRedirectUrl: 'https://aera.test/billing/success',
        FailRedirectUrl: 'https://aera.test/billing/fail',
      })
      expect(Object.keys(request)).not.toContain('CardCryptogramPacket')
      return new Response(
        JSON.stringify({
          Success: true,
          Model: {
            Id: 'order_cp_1',
            Amount: 49,
            Currency: 'USD',
            Url: 'https://orders.cloudpayments.ru/d/order_cp_1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const client = new CloudPaymentsClient(
      {
        publicId: 'pk_test',
        apiSecret: SECRET,
        successRedirectUrl: 'https://aera.test/billing/success',
        failRedirectUrl: 'https://aera.test/billing/fail',
      },
      transport,
    )

    await expect(
      client.createHostedOrder({
        amountMinor: 4900,
        currency: 'USD',
        invoiceId: 'chk_123',
        description: 'AERA START',
        idempotencyKey: 'chk_123',
        accountId: 'ws_1',
      }),
    ).resolves.toEqual({
      id: 'order_cp_1',
      invoiceId: 'chk_123',
      amountMinor: 4900,
      currency: 'USD',
      confirmationUrl: 'https://orders.cloudpayments.ru/d/order_cp_1',
    })
    expect(transport).toHaveBeenCalledWith(
      'https://api.cloudpayments.ru/orders/create',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('revalidates payment by InvoiceId through v2 find', async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toEqual({ InvoiceId: 'chk_123' })
      return new Response(
        JSON.stringify({
          Success: true,
          Model: {
            TransactionId: 987654321,
            InvoiceId: 'chk_123',
            Amount: 49,
            Currency: 'USD',
            Status: 'Completed',
            ConfirmDateIso: '2026-10-20T10:11:12',
            AccountId: 'ws_1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const client = new CloudPaymentsClient({ publicId: 'pk_test', apiSecret: SECRET }, transport)
    await expect(client.findPaymentByInvoiceId('chk_123')).resolves.toEqual({
      transactionId: '987654321',
      invoiceId: 'chk_123',
      amountMinor: 4900,
      currency: 'USD',
      providerStatus: 'Completed',
      state: 'succeeded',
      paid: true,
      paidAt: '2026-10-20T10:11:12.000Z',
      accountId: 'ws_1',
    })
    expect(transport).toHaveBeenCalledWith(
      'https://api.cloudpayments.ru/v2/payments/find',
      expect.any(Object),
    )
  })

  it('rejects response amount/currency drift and unsafe provider URLs', async () => {
    const transport = vi.fn(async () =>
      new Response(
        JSON.stringify({
          Success: true,
          Model: {
            Id: 'order_cp_1',
            Amount: 50,
            Currency: 'USD',
            Url: 'https://orders.cloudpayments.ru/d/order_cp_1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const client = new CloudPaymentsClient({ publicId: 'pk_test', apiSecret: SECRET }, transport)
    await expect(
      client.createHostedOrder({
        amountMinor: 4900,
        currency: 'USD',
        invoiceId: 'chk_123',
        description: 'AERA START',
        idempotencyKey: 'chk_123',
      }),
    ).rejects.toThrow(/amount\/currency/)

    expect(() =>
      new CloudPaymentsClient({
        publicId: 'pk_test',
        apiSecret: SECRET,
        apiBaseUrl: 'http://provider.test',
      }),
    ).toThrow(/HTTPS/)
  })
})
