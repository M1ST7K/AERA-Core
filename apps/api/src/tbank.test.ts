import { describe, expect, it } from 'vitest'
import {
  parseAndVerifyTBankNotification,
  TBankClient,
  tbankToken,
  verifyTBankToken,
  type TBankTransport,
} from './tbank'

const response = (overrides: Record<string, unknown> = {}) => ({
  TerminalKey: 'TBankTest',
  Amount: 299_000,
  OrderId: 'chk_1',
  Success: true,
  Status: 'NEW',
  PaymentId: '13660',
  ErrorCode: '0',
  PaymentURL: 'https://securepay.tinkoff.ru/new/abc',
  ...overrides,
})

describe('T-Bank provider boundary', () => {
  it('matches the documented notification token algorithm and ignores nested objects', () => {
    const payload = {
      TerminalKey: '1234567890DEMO',
      OrderId: '000000',
      Success: true,
      Status: 'AUTHORIZED',
      PaymentId: '0000000',
      ErrorCode: '0',
      Amount: '1111',
      CardId: '000000',
      Pan: '200000******0000',
      ExpDate: '1111',
      RebillId: '000000',
      Data: { workspace_id: 'must-not-participate' },
    }
    expect(tbankToken(payload, '11111111111')).toBe(
      '1c0964277d0213349243065a0d5b838b8e90d2d25f740d0f2767836e710e80c8',
    )
  })

  it('creates RUB checkout from the server amount and signs Init without exposing password', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const transport: TBankTransport = async (url, init) => {
      seenUrl = url
      seenInit = init
      return new Response(JSON.stringify(response()), { status: 200 })
    }
    const client = new TBankClient(
      {
        terminalKey: 'TBankTest',
        password: 'very-secret',
        notificationUrl: 'https://api.aera-platform.ru/v1/billing/tbank/webhook',
        successUrl: 'https://aera-platform.ru/billing/success',
        failUrl: 'https://aera-platform.ru/billing/fail',
      },
      transport,
    )

    const payment = await client.initPayment({
      amountMinor: 299_000,
      orderId: 'chk_1',
      description: 'AERA START',
    })

    expect(seenUrl).toBe('https://securepay.tinkoff.ru/v2/Init')
    expect(seenInit?.method).toBe('POST')
    const body = JSON.parse(String(seenInit?.body)) as Record<string, unknown>
    expect(body).toMatchObject({
      TerminalKey: 'TBankTest',
      Amount: 299_000,
      OrderId: 'chk_1',
      Description: 'AERA START',
      DATA: { OperationInitiatorType: '0' },
      NotificationURL: 'https://api.aera-platform.ru/v1/billing/tbank/webhook',
      SuccessURL: 'https://aera-platform.ru/billing/success',
      FailURL: 'https://aera-platform.ru/billing/fail',
    })
    expect(body['Token']).toBe(tbankToken(body, 'very-secret'))
    expect(JSON.stringify(body)).not.toContain('very-secret')
    expect(payment).toMatchObject({
      id: '13660',
      orderId: 'chk_1',
      amountMinor: 299_000,
      currency: 'RUB',
      state: 'pending',
      confirmationUrl: 'https://securepay.tinkoff.ru/new/abc',
    })
  })

  it('revalidates provider state via GetState and only CONFIRMED is paid', async () => {
    const client = new TBankClient(
      { terminalKey: 'TBankTest', password: 'secret' },
      async (url, init) => {
        expect(url).toBe('https://securepay.tinkoff.ru/v2/GetState')
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        expect(body['PaymentId']).toBe('13660')
        expect(body['Token']).toBe(tbankToken(body, 'secret'))
        return new Response(
          JSON.stringify(
            response({ Status: 'CONFIRMED', PaymentURL: undefined, PaymentId: '13660' }),
          ),
          { status: 200 },
        )
      },
    )

    await expect(client.getPayment('13660')).resolves.toMatchObject({
      state: 'succeeded',
      paid: true,
      currency: 'RUB',
    })
  })

  it('verifies webhook token before accepting payment identity or amount', () => {
    const password = '11111111111'
    const payload: Record<string, unknown> = {
      TerminalKey: '1234567890DEMO',
      OrderId: 'chk_1',
      Success: true,
      Status: 'CONFIRMED',
      PaymentId: '13660',
      ErrorCode: '0',
      Amount: 299_000,
      Data: { ignored: true },
    }
    payload['Token'] = tbankToken(payload, password)

    expect(verifyTBankToken(payload, password)).toBe(true)
    expect(parseAndVerifyTBankNotification(payload, password)).toEqual({
      paymentId: '13660',
      orderId: 'chk_1',
      amountMinor: 299_000,
      providerStatus: 'CONFIRMED',
      state: 'succeeded',
      providerEventId: '13660:CONFIRMED',
    })

    expect(() => parseAndVerifyTBankNotification({ ...payload, Amount: 1 }, password)).toThrow(
      /token/i,
    )
  })

  it('fails closed on unsafe transport/config input', async () => {
    expect(
      () =>
        new TBankClient({
          terminalKey: 'terminal',
          password: 'secret',
          successUrl: 'http://aera-platform.ru/billing/success',
        }),
    ).toThrow(/HTTPS/)

    const client = new TBankClient(
      { terminalKey: 'terminal', password: 'secret' },
      async () => new Response(JSON.stringify(response({ Amount: 29.9 })), { status: 200 }),
    )
    await expect(client.getPayment('13660')).rejects.toThrow(/integer number of kopecks/)
  })

  it('reports test mode only for DEMO terminals', () => {
    const transport: TBankTransport = async () => new Response('{}')
    expect(
      new TBankClient({ terminalKey: '1234567890DEMO', password: 'p' }, transport).testMode,
    ).toBe(true)
    expect(new TBankClient({ terminalKey: '1234567890', password: 'p' }, transport).testMode).toBe(
      false,
    )
  })
})
