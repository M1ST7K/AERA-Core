import { describe, expect, it } from 'vitest'
import {
  parseYooKassaNotification,
  YooKassaApiError,
  YooKassaClient,
  type YooKassaTransport,
} from './yookassa'

const payment = (overrides: Record<string, unknown> = {}) => ({
  id: 'pay_123',
  status: 'pending',
  paid: false,
  amount: { value: '2990.00', currency: 'RUB' },
  created_at: '2026-10-11T20:00:00.000Z',
  confirmation: { type: 'redirect', confirmation_url: 'https://yookassa.test/confirm' },
  metadata: { checkout_attempt_id: 'chk_1' },
  ...overrides,
})

describe('YooKassa provider boundary', () => {
  it('creates a one-stage redirect payment with server amount and provider idempotency', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const transport: YooKassaTransport = async (url, init) => {
      seenUrl = url
      seenInit = init
      return new Response(JSON.stringify(payment()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const client = new YooKassaClient(
      {
        shopId: 'shop_1',
        secretKey: 'secret_1',
        returnUrl: 'https://aera-platform.ru/billing/return',
      },
      transport,
    )

    const result = await client.createPayment({
      amountMinor: 299_000,
      idempotencyKey: 'checkout-1',
      description: 'AERA START',
      metadata: { checkout_attempt_id: 'chk_1', workspace_id: 'ws_1' },
    })

    expect(seenUrl).toBe('https://api.yookassa.ru/v3/payments')
    expect(seenInit?.method).toBe('POST')
    const headers = seenInit?.headers as Record<string, string>
    expect(headers['authorization']).toMatch(/^Basic /)
    expect(headers['authorization']).not.toContain('secret_1')
    expect(headers['idempotence-key']).toBe('checkout-1')
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      amount: { value: '2990.00', currency: 'RUB' },
      capture: true,
      confirmation: {
        type: 'redirect',
        return_url: 'https://aera-platform.ru/billing/return',
      },
      description: 'AERA START',
      metadata: { checkout_attempt_id: 'chk_1', workspace_id: 'ws_1' },
    })
    expect(result).toMatchObject({
      id: 'pay_123',
      status: 'pending',
      amountMinor: 299_000,
      confirmationUrl: 'https://yookassa.test/confirm',
    })
  })

  it('re-fetches provider payment state through authenticated GET', async () => {
    let method = ''
    const client = new YooKassaClient(
      {
        shopId: 'shop_1',
        secretKey: 'secret_1',
        returnUrl: 'https://aera-platform.ru/billing/return',
      },
      async (url, init) => {
        expect(url).toBe('https://api.yookassa.ru/v3/payments/pay_123')
        method = String(init.method)
        return new Response(
          JSON.stringify(
            payment({ status: 'succeeded', paid: true, captured_at: '2026-10-11T20:01:00.000Z' }),
          ),
          { status: 200 },
        )
      },
    )

    const result = await client.getPayment('pay_123')
    expect(method).toBe('GET')
    expect(result.status).toBe('succeeded')
    expect(result.capturedAt).toBe('2026-10-11T20:01:00.000Z')
  })

  it('rejects unsafe or malformed monetary/provider responses', async () => {
    expect(
      () =>
        new YooKassaClient({
          shopId: 'shop_1',
          secretKey: 'secret_1',
          returnUrl: 'http://aera-platform.ru/billing/return',
        }),
    ).toThrow(/HTTPS/)

    const client = new YooKassaClient(
      {
        shopId: 'shop_1',
        secretKey: 'secret_1',
        returnUrl: 'https://aera-platform.ru/billing/return',
      },
      async () =>
        new Response(JSON.stringify(payment({ amount: { value: '29.9', currency: 'RUB' } }))),
    )
    await expect(client.getPayment('pay_123')).rejects.toThrow(/two decimal places/)
    await expect(
      client.createPayment({
        amountMinor: 0,
        idempotencyKey: 'x',
        description: 'AERA',
        metadata: {},
      }),
    ).rejects.toThrow(/positive safe integer/)
  })

  it('surfaces provider errors without exposing credentials', async () => {
    const client = new YooKassaClient(
      {
        shopId: 'shop_1',
        secretKey: 'very-secret-value',
        returnUrl: 'https://aera-platform.ru/billing/return',
      },
      async () =>
        new Response(
          JSON.stringify({ code: 'invalid_request', description: 'Amount is invalid' }),
          {
            status: 400,
          },
        ),
    )

    const error = await client.getPayment('pay_123').catch((value: unknown) => value)
    expect(error).toBeInstanceOf(YooKassaApiError)
    expect(String(error)).not.toContain('very-secret-value')
  })

  it('derives stable notification identity without trusting notification payment state', () => {
    const notification = parseYooKassaNotification({
      type: 'notification',
      event: 'payment.succeeded',
      object: payment({ status: 'succeeded', paid: true }),
    })
    expect(notification).toEqual({
      event: 'payment.succeeded',
      paymentId: 'pay_123',
      providerEventId: 'payment.succeeded:pay_123',
    })

    expect(() =>
      parseYooKassaNotification({
        type: 'notification',
        event: 'refund.succeeded',
        object: payment(),
      }),
    ).toThrow(/Unsupported YooKassa webhook event/)
  })
})
