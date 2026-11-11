import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  ProdamusApiError,
  ProdamusClient,
  parseAndVerifyProdamusNotification,
  parsePhpFormBody,
  prodamusSignature,
  verifyProdamusSignature,
  type ProdamusTransport,
} from './prodamus'

const SECRET = 'prodamus-secret'

const config = {
  formUrl: 'https://aera.payform.ru/',
  secretKey: SECRET,
  notificationUrl: 'https://api.aera.test/v1/billing/prodamus/webhook',
  successUrl: 'https://aera.test/account/billing?paid=1',
  returnUrl: 'https://aera.test/account/billing',
}

const notificationFields = (overrides: Record<string, string> = {}) => ({
  date: '2026-11-11 15:04:05+03:00',
  order_id: '7654321',
  order_num: 'chk_123',
  domain: 'aera.payform.ru',
  sum: '49.00',
  currency: 'usd',
  customer_email: 'owner@aera.test',
  payment_type: 'Оплата картой, выпущенной не в РФ',
  'products[0][name]': 'AERA START',
  'products[0][price]': '49.00',
  'products[0][quantity]': '1',
  'products[0][sum]': '49.00',
  payment_status: 'success',
  payment_status_description: 'Успешная оплата',
  ...overrides,
})

function signedBody(fields: Record<string, string>, escapeSlashes = true) {
  const rawBody = new URLSearchParams(fields).toString()
  return { rawBody, signature: prodamusSignature(parsePhpFormBody(rawBody), SECRET, escapeSlashes) }
}

describe('Prodamus signature', () => {
  it('signs sorted, stringified JSON exactly like the PHP library', () => {
    const data = { b: 2, a: { d: 'x/y', c: 'Оплата' }, products: [{ price: 49, name: 'A' }] }
    const php = '{"a":{"c":"Оплата","d":"x\\/y"},"b":"2","products":[{"name":"A","price":"49"}]}'
    expect(prodamusSignature(data, SECRET)).toBe(
      createHmac('sha256', SECRET).update(php, 'utf8').digest('hex'),
    )
  })

  it('accepts signatures made with or without escaped slashes, and nothing else', () => {
    const data = { domain: 'a/b', sum: '1.00' }
    expect(verifyProdamusSignature(data, SECRET, prodamusSignature(data, SECRET, true))).toBe(true)
    expect(verifyProdamusSignature(data, SECRET, prodamusSignature(data, SECRET, false))).toBe(true)
    expect(verifyProdamusSignature(data, 'other', prodamusSignature(data, SECRET))).toBe(false)
    expect(verifyProdamusSignature(data, SECRET, undefined)).toBe(false)
    expect(verifyProdamusSignature(data, SECRET, 'not-hex')).toBe(false)
  })

  it('parses PHP-style form fields into nested arrays', () => {
    expect(parsePhpFormBody('a=1&products%5B0%5D%5Bname%5D=X&products%5B1%5D%5Bname%5D=Y')).toEqual(
      {
        a: '1',
        products: [{ name: 'X' }, { name: 'Y' }],
      },
    )
    expect(() => parsePhpFormBody('a%5B__proto__%5D=1')).toThrow()
  })
})

describe('Prodamus notification', () => {
  it('returns our checkout, exact amount and terminal state from a signed body', () => {
    const { rawBody, signature } = signedBody(notificationFields())
    expect(parseAndVerifyProdamusNotification({ rawBody, signature, secretKey: SECRET })).toEqual({
      checkoutId: 'chk_123',
      prodamusOrderId: '7654321',
      amountMinor: 4_900,
      currency: 'USD',
      providerStatus: 'success',
      state: 'succeeded',
      paid: true,
      paidAt: '2026-11-11T12:04:05.000Z',
      providerEventId: '7654321:success',
    })
  })

  it('accepts a body signed without escaped slashes', () => {
    const { rawBody, signature } = signedBody(notificationFields({ domain: 'a/b' }), false)
    expect(
      parseAndVerifyProdamusNotification({ rawBody, signature, secretKey: SECRET }).state,
    ).toBe('succeeded')
  })

  it('rejects a tampered body', () => {
    const { signature } = signedBody(notificationFields())
    const tampered = new URLSearchParams(notificationFields({ sum: '1.00' })).toString()
    expect(() =>
      parseAndVerifyProdamusNotification({ rawBody: tampered, signature, secretKey: SECRET }),
    ).toThrow(/signature/)
  })

  it('maps canceled orders and keeps unknown statuses pending', () => {
    for (const [status, state] of [
      ['order_canceled', 'canceled'],
      ['order_denied', 'canceled'],
      ['wait', 'pending'],
    ] as const) {
      const { rawBody, signature } = signedBody(notificationFields({ payment_status: status }))
      const parsed = parseAndVerifyProdamusNotification({ rawBody, signature, secretKey: SECRET })
      expect(parsed.state).toBe(state)
      expect(parsed.paid).toBe(false)
    }
  })
})

describe('Prodamus payment link', () => {
  it('asks the merchant form for a one-off link with the server amount in USD', async () => {
    const transport = vi.fn<ProdamusTransport>(
      async () => new Response('https://aera.payform.ru/p/abc123/', { status: 200 }),
    )
    const client = new ProdamusClient(config, transport)
    const link = await client.createPaymentLink({
      checkoutId: 'chk_123',
      amountMinor: 4_900,
      currency: 'USD',
      description: 'AERA START',
      customerEmail: 'owner@aera.test',
    })
    expect(link).toEqual({
      checkoutId: 'chk_123',
      amountMinor: 4_900,
      currency: 'USD',
      confirmationUrl: 'https://aera.payform.ru/p/abc123/',
    })
    const url = new URL(transport.mock.calls[0]![0])
    expect(url.origin).toBe('https://aera.payform.ru')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      do: 'link',
      order_id: 'chk_123',
      currency: 'usd',
      'products[0][name]': 'AERA START',
      'products[0][price]': '49.00',
      'products[0][quantity]': '1',
      payments_limit: '1',
      installments_disabled: '1',
      urlNotification: config.notificationUrl,
      urlSuccess: config.successUrl,
      urlReturn: config.returnUrl,
      customer_email: 'owner@aera.test',
    })
    expect(url.href).not.toContain(SECRET)
  })

  it('fails when Prodamus answers with an error or something that is not a link', async () => {
    for (const response of [
      new Response('error', { status: 500 }),
      new Response('Ошибка: товар не найден', { status: 200 }),
    ]) {
      const client = new ProdamusClient(config, async () => response)
      await expect(
        client.createPaymentLink({
          checkoutId: 'chk_123',
          amountMinor: 4_900,
          currency: 'USD',
          description: 'AERA START',
        }),
      ).rejects.toBeInstanceOf(ProdamusApiError)
    }
  })

  it('refuses non-HTTPS endpoints', () => {
    expect(() => new ProdamusClient({ ...config, formUrl: 'http://aera.payform.ru/' })).toThrow()
    expect(() => new ProdamusClient({ ...config, notificationUrl: 'http://x.test/' })).toThrow()
  })
})
