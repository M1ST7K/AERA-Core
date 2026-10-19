import { describe, expect, it, vi } from 'vitest'
import {
  normalizeTBankStatus,
  parseAndVerifyTBankNotification,
  TBankClient,
  tbankToken,
  verifyTBankToken,
} from './tbank'

const PASSWORD = '11111111111'

describe('T-Bank acquiring adapter', () => {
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
      Data: { must: 'not-participate' },
      Receipt: { also: 'ignored' },
    }
    expect(tbankToken(payload, PASSWORD)).toBe(
      '1c0964277d0213349243065a0d5b838b8e90d2d25f740d0f2767836e710e80c8',
    )
    const signed = { ...payload, Token: tbankToken(payload, PASSWORD) }
    expect(verifyTBankToken(signed, PASSWORD)).toBe(true)
    expect(verifyTBankToken({ ...signed, Amount: '1112' }, PASSWORD)).toBe(false)
  })

  it('normalizes only CONFIRMED as paid and fails closed for unknown statuses', () => {
    expect(normalizeTBankStatus('CONFIRMED')).toBe('succeeded')
    expect(normalizeTBankStatus('AUTHORIZED')).toBe('waiting_for_capture')
    expect(normalizeTBankStatus('CANCELED')).toBe('canceled')
    expect(normalizeTBankStatus('SOMETHING_NEW')).toBe('pending')
  })

  it('verifies notification token before exposing provider identity and amount', () => {
    const payload = {
      TerminalKey: 'TBankTest',
      OrderId: 'chk_123',
      Success: true,
      Status: 'CONFIRMED',
      PaymentId: '1234567',
      ErrorCode: '0',
      Amount: 299000,
    }
    const notification = parseAndVerifyTBankNotification(
      { ...payload, Token: tbankToken(payload, PASSWORD) },
      PASSWORD,
    )
    expect(notification).toEqual({
      paymentId: '1234567',
      orderId: 'chk_123',
      amountMinor: 299000,
      providerStatus: 'CONFIRMED',
      state: 'succeeded',
      providerEventId: '1234567:CONFIRMED',
    })
    expect(() =>
      parseAndVerifyTBankNotification({ ...payload, Token: '0'.repeat(64) }, PASSWORD),
    ).toThrow(/token/i)
  })

  it('initiates a hosted RUB payment with server-owned amount/order and ordinary CIT marker', async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Record<string, unknown>
      expect(request).toMatchObject({
        TerminalKey: 'terminal',
        Amount: 299000,
        OrderId: 'chk_123',
        Description: 'AERA START',
        DATA: { OperationInitiatorType: '0' },
        NotificationURL: 'https://api.aera.test/v1/billing/tbank/webhook',
      })
      expect(request.Token).toBe(tbankToken(request, 'secret'))
      return new Response(
        JSON.stringify({
          Success: true,
          ErrorCode: '0',
          PaymentId: '987654321',
          OrderId: 'chk_123',
          Status: 'NEW',
          Amount: 299000,
          PaymentURL: 'https://securepay.tinkoff.ru/new/abc',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const client = new TBankClient(
      {
        terminalKey: 'terminal',
        password: 'secret',
        notificationUrl: 'https://api.aera.test/v1/billing/tbank/webhook',
      },
      transport,
    )

    await expect(
      client.initPayment({ amountMinor: 299000, orderId: 'chk_123', description: 'AERA START' }),
    ).resolves.toMatchObject({
      id: '987654321',
      orderId: 'chk_123',
      amountMinor: 299000,
      currency: 'RUB',
      state: 'pending',
      confirmationUrl: 'https://securepay.tinkoff.ru/new/abc',
    })
    expect(transport).toHaveBeenCalledWith(
      'https://securepay.tinkoff.ru/v2/Init',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('revalidates provider state through GetState and rejects unsafe URLs/config', async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Record<string, unknown>
      expect(request).toMatchObject({ TerminalKey: 'terminal', PaymentId: '987654321' })
      expect(request.Token).toBe(tbankToken(request, 'secret'))
      return new Response(
        JSON.stringify({
          Success: true,
          ErrorCode: '0',
          PaymentId: '987654321',
          OrderId: 'chk_123',
          Status: 'CONFIRMED',
          Amount: 299000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const client = new TBankClient({ terminalKey: 'terminal', password: 'secret' }, transport)
    await expect(client.getPayment('987654321')).resolves.toMatchObject({
      state: 'succeeded',
      paid: true,
      paidAt: null,
    })
    expect(transport).toHaveBeenCalledWith(
      'https://securepay.tinkoff.ru/v2/GetState',
      expect.any(Object),
    )
    expect(() =>
      new TBankClient({ terminalKey: 'terminal', password: 'secret', apiBaseUrl: 'http://bank.test' }),
    ).toThrow(/HTTPS/)
    expect(() =>
      new TBankClient({
        terminalKey: 'terminal',
        password: 'secret',
        successUrl: 'https://user:pass@example.test/success',
      }),
    ).toThrow(/credentials/)
  })
})
