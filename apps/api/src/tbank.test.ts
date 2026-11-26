import { describe, expect, it } from 'vitest'
import {
  parseAndVerifyTBankNotification,
  TBankApiError,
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

  it('cancels an unpaid payment without a refund receipt even on a receipt terminal', async () => {
    let sent: Record<string, unknown> = {}
    const transport: TBankTransport = async (_url, init) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          Success: true,
          ErrorCode: '0',
          TerminalKey: 'TBankTest',
          Status: 'CANCELED',
          PaymentId: '13660',
          OrderId: 'chk_1',
          OriginalAmount: 299_000,
          NewAmount: 0,
        }),
        { status: 200 },
      )
    }
    const client = new TBankClient(
      {
        terminalKey: 'TBankTest',
        password: 'very-secret',
        receipt: { taxation: 'usn_income_outcome', vat: 'none' },
      } as never,
      transport,
    )

    await expect(client.cancelUnpaidPayment('13660')).resolves.toEqual({
      providerStatus: 'CANCELED',
      state: 'canceled',
    })
    expect(Object.keys(sent).sort()).toEqual(['PaymentId', 'TerminalKey', 'Token'])
  })

  it('reports a refused Init as a provider error with its code and details', async () => {
    const transport: TBankTransport = async () =>
      new Response(
        JSON.stringify({
          Success: false,
          ErrorCode: '309',
          Message: 'Неверные параметры.',
          Details: 'Поле Receipt.Taxation заполнено неверно',
        }),
        { status: 200 },
      )
    const client = new TBankClient({ terminalKey: 'TBankTest', password: 'very-secret' }, transport)

    const refused = client.initPayment({
      amountMinor: 299_000,
      orderId: 'chk_1',
      description: 'AERA START',
    })
    await expect(refused).rejects.toBeInstanceOf(TBankApiError)
    await expect(refused).rejects.toMatchObject({
      code: '309',
      message: 'Неверные параметры.: Поле Receipt.Taxation заполнено неверно',
    })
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

  it('sends a 54-FZ receipt on Init and Cancel only when receipts are configured', async () => {
    const bodies: Record<string, unknown>[] = []
    const transport: TBankTransport = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      bodies.push(body)
      return new Response(
        JSON.stringify(
          'Amount' in body && !('PaymentId' in body)
            ? response()
            : {
                Success: true,
                ErrorCode: '0',
                PaymentId: '13660',
                OrderId: 'chk_1',
                Status: 'REFUNDED',
                OriginalAmount: 299_000,
                NewAmount: 0,
              },
        ),
      )
    }
    const client = new TBankClient(
      {
        terminalKey: 'TBankTest',
        password: 'secret',
        receipt: { taxation: 'usn_income_outcome', vat: 'none' },
      },
      transport,
    )
    const receipt = { email: 'buyer@example.com', itemName: 'AERA START' }
    await client.initPayment({
      amountMinor: 299_000,
      orderId: 'chk_1',
      description: 'AERA START',
      receipt,
    })
    expect(bodies[0]?.['Receipt']).toMatchObject({
      Email: 'buyer@example.com',
      Taxation: 'usn_income_outcome',
      Items: [
        { Price: 299_000, Amount: 299_000, Quantity: 1, Tax: 'none', PaymentObject: 'service' },
      ],
    })
    expect(verifyTBankToken(bodies[0]!, 'secret')).toBe(true)
    await expect(
      client.initPayment({ amountMinor: 299_000, orderId: 'chk_2', description: 'AERA START' }),
    ).rejects.toThrow('receipt is required')

    const refund = await client.cancelPayment({ paymentId: '13660', amountMinor: 299_000, receipt })
    expect(refund).toMatchObject({
      providerStatus: 'REFUNDED',
      state: 'canceled',
      newAmountMinor: 0,
    })
    expect(bodies.at(-1)?.['Receipt']).toBeTruthy()
  })

  it('reads a fully refunded payment whose GetState amount is zero', async () => {
    const transport: TBankTransport = async () =>
      new Response(
        JSON.stringify(response({ Amount: 0, Status: 'REFUNDED', PaymentURL: undefined })),
      )
    const client = new TBankClient({ terminalKey: 'TBankTest', password: 'p' }, transport)
    await expect(client.getPayment('13660')).resolves.toMatchObject({
      providerStatus: 'REFUNDED',
      state: 'canceled',
      amountMinor: 0,
    })
  })
})

describe('T-Bank cancel error mapping', () => {
  const htmlGateway: TBankTransport = async () =>
    new Response('<html>502 Bad Gateway</html>', { status: 502 })
  const client = () =>
    new TBankClient({ terminalKey: 'TBankTest', password: 'secret' }, htmlGateway)

  it('keeps the HTTP status when a gateway error has no JSON body', async () => {
    await expect(client().cancelUnpaidPayment('13660')).rejects.toMatchObject({
      name: 'TBankApiError',
      httpStatus: 502,
    })
    await expect(client().cancelPayment({ paymentId: '13660' })).rejects.toBeInstanceOf(
      TBankApiError,
    )
  })
})
