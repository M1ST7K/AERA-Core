import { describe, expect, it } from 'vitest'
import { createRawEnvelope, type ConnectorContext } from '@aera/connector-sdk'
import {
  TBANK_EACQ_KEY,
  createTBankEacqConnector, merchantToken, verifyMerchantNotification,
  type TBankEacqTransport,
} from './tbank-eacq'

const TERMINAL = 'merchant_shop_1'
const PASSWORD = 'merchant-secret-password'
const TIME = '2026-11-19T20:00:00.000Z'
const ctx = (overrides: Partial<ConnectorContext> = {}): ConnectorContext => ({
  workspaceId: 'workspace-1',
  connectionId: 'connection-1',
  credentials: { merchantPassword: PASSWORD, proofPaymentId: '123456' },
  config: { terminalKey: TERMINAL },
  historyFrom: TIME,
  now: () => new Date(TIME),
  logger: { info() {}, warn() {}, error() {} },
  ...overrides,
})

const notification = (overrides: Record<string, unknown> = {}) => {
  const body: Record<string, unknown> = {
    TerminalKey: TERMINAL, PaymentId: '123456', OrderId: 'o-1',
    Success: true, ErrorCode: '0', Status: 'CONFIRMED', Amount: 1_500,
    Pan: '4321******1234', Receipt: { Items: [{ Name: 'PII' }] },
    ...overrides,
  }
  body['Token'] = merchantToken(body, PASSWORD)
  return body
}

const getState = (status = 'CONFIRMED', paymentDate: string | null = '2026-11-19T12:00:00Z') => ({
  Success: true, ErrorCode: '0', TerminalKey: TERMINAL,
  PaymentId: '123456', OrderId: 'o-1',
  Amount: 1_500, Status: status,
  ...(paymentDate ? { PaymentDate: paymentDate } : {}),
})

describe('T-Bank merchant EACQ receipt authenticity (separate from AERA billing)', () => {
  it('verifies bank signatures on root primitives; ignores nested receipt and PII', () => {
    const body = notification()
    expect(verifyMerchantNotification(body, { terminalKey: TERMINAL }, PASSWORD)).toBe(body)
    expect(() => verifyMerchantNotification(
      { ...body, Amount: 99 }, { terminalKey: TERMINAL }, PASSWORD,
    )).toThrow()
    expect(() => verifyMerchantNotification(
      body, { terminalKey: 'another_merchant' }, PASSWORD,
    )).toThrow()
    expect(() => verifyMerchantNotification(
      { ...body, Token: 'not-a-digest' }, { terminalKey: TERMINAL }, PASSWORD,
    )).toThrow()
  })

  it('tests merchant ownership via authenticated GetState, not a guessed terminal ID', async () => {
    const calls: string[] = []
    const transport: TBankEacqTransport = async (url, init) => {
      calls.push(url)
      expect(init.method).toBe('POST')
      expect(url).toBe('https://securepay.tinkoff.ru/v2/GetState')
      const request = JSON.parse(String(init.body))
      expect(Object.keys(request).sort()).toEqual(['PaymentId', 'TerminalKey', 'Token'])
      expect(request.Token).toBe(merchantToken(request, PASSWORD))
      return Response.json(getState())
    }
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, { transport })
    expect(c.key).toBe(TBANK_EACQ_KEY)
    await expect(c.testConnection(ctx())).resolves.toMatchObject({
      ok: true, accountDescriptor: TERMINAL,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toMatch(/Cancel|Confirm|Init/)
  })

  it('asks for a reconnect only on credential errors; bank business errors keep their code', async () => {
    const bank = (ErrorCode: string) => createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json({
        Success: false, ErrorCode, TerminalKey: TERMINAL, PaymentId: '123456',
        Message: 'bank says no',
      }),
    })
    // Wrong token (password) and an unknown or blocked terminal: the credentials are the problem.
    for (const code of ['204', '202', '501'])
      await expect(bank(code).testConnection(ctx())).resolves.toMatchObject({
        ok: false, code: 'AUTH_INVALID',
      })
    // Bank internal error: retry later, not a reconnect.
    await expect(bank('9999').testConnection(ctx())).resolves.toMatchObject({
      ok: false, code: 'PROVIDER_UNAVAILABLE',
    })
    // A business refusal (e.g. 309, 1051, any unknown code) is a provider error carrying the code.
    for (const code of ['309', '1051', '12345']) {
      const result = await bank(code).testConnection(ctx())
      expect(result).toMatchObject({ ok: false, code: 'SYNC_FAILED' })
      expect(result.ok ? '' : result.message).toContain(`ErrorCode ${code}`)
    }
  })

  it('refuses activation when bank does not prove merchant or known PaymentId', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json({
        ...getState(), TerminalKey: 'different_shop',
      }),
    })
    await expect(c.testConnection(ctx())).resolves.toMatchObject({
      ok: false, code: 'PROVIDER_SCHEMA_CHANGED',
    })
    await expect(c.testConnection(ctx({ credentials: { merchantPassword: PASSWORD } })))
      .resolves.toMatchObject({ ok: false, code: 'AUTH_INVALID' })
  })

  it('accepts a signed declined-payment notification, which the bank sends with Success=false', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json(getState('REJECTED', null)),
    })
    const declined = notification({ Success: false, ErrorCode: '1051', Status: 'REJECTED' })
    expect(() => verifyMerchantNotification(declined, { terminalKey: TERMINAL }, PASSWORD))
      .not.toThrow()
    const events = await c.handleWebhook!(ctx(), {
      headers: {}, body: JSON.stringify(declined), receivedAt: TIME,
    })
    expect(events[0]?.payload).toMatchObject({
      bankStatus: 'REJECTED', direction: 'incoming', confirmed: false,
    })
    // Success must still be a real boolean, and the signature still covers it.
    expect(() => verifyMerchantNotification(
      notification({ Success: 'false', Status: 'REJECTED' }), { terminalKey: TERMINAL }, PASSWORD,
    )).toThrow()
    expect(() => verifyMerchantNotification(
      { ...declined, Success: true }, { terminalKey: TERMINAL }, PASSWORD,
    )).toThrow()
  })

  it('takes provider GetState, not an old signed notification, as current status', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json(getState('REFUNDED', null)),
    })
    const events = await c.handleWebhook!(ctx(), {
      headers: {}, body: JSON.stringify(notification({ Status: 'AUTHORIZED' })),
      receivedAt: TIME,
    })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({
      bankStatus: 'REFUNDED', direction: 'refund', confirmed: false,
      timeEvidence: 'observed_only', amountMinor: null,
      remainingAmountMinor: 1_500,
    })
    // Remaining capture balance from GetState is NOT the returned money.
    const event = events[0]!
    const envelope = createRawEnvelope({
      id: 'refund-raw', workspaceId: 'workspace-1', connectionId: 'connection-1',
      providerKey: TBANK_EACQ_KEY, providerVersion: '0.1.0',
      connectorVersion: '0.1.0', mappingVersion: null,
      event, receivedAt: TIME,
    })
    const rows = await c.normalize({ envelope, payload: event.payload })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.attributes).not.toHaveProperty('amount')
    expect(JSON.stringify(events)).not.toContain('4321******1234')
    expect(JSON.stringify(events)).not.toContain('PII')
  })

  it('keeps a successful bank payment unknown in revenue without a provider-certified payment date', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json(getState('CONFIRMED', null)),
    })
    const events = await c.handleWebhook!(ctx(), {
      headers: {}, body: JSON.stringify(notification()), receivedAt: TIME,
    })
    expect(events[0]?.payload).toMatchObject({
      confirmed: false, amountMinor: 1_500, timeEvidence: 'observed_only',
    })
    expect(events[0]?.occurredAt).toBe(TIME)
  })

  it('only treats bank-certified CONFIRMED date as verified payment; never guesses cashbox items', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => Response.json(getState()),
    })
    const [event] = await c.handleWebhook!(ctx(), {
      headers: {}, body: JSON.stringify(notification()), receivedAt: TIME,
    })
    expect(event?.occurredAt).toBe('2026-11-19T12:00:00.000Z')
    expect(event?.payload).toMatchObject({
      amountMinor: 1_500, direction: 'incoming', currency: 'RUB',
      confirmed: true, timeEvidence: 'provider',
    })
    expect(event?.payload).not.toHaveProperty('receipt')
    const envelope = createRawEnvelope({
      id: 'raw', workspaceId: 'workspace-1', connectionId: 'connection-1',
      providerKey: TBANK_EACQ_KEY, providerVersion: '0.1.0',
      connectorVersion: '0.1.0', mappingVersion: null,
      event: event!, receivedAt: TIME,
    })
    await expect(c.normalize({ envelope, payload: event!.payload })).resolves.toMatchObject([{
      canonicalType: 'payment',
      attributes: { amount: { amountMinor: 1_500, currency: 'RUB' }, confirmed: true },
    }])
  })

  it('does not send merchant credentials to caller-supplied URLs', async () => {
    const calls: string[] = []
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async (url) => {
        calls.push(url)
        return Response.json(getState())
      },
    })
    await c.testConnection(ctx({ config: { arbitraryUrl: 'https://evil.example/' } }))
    expect(calls).toEqual(['https://securepay.tinkoff.ru/v2/GetState'])
  })

  it('bounds provider response bytes and never accepts a massive chunked JSON payload', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => new Response(' '.repeat(20 * 1024)),
    })
    await expect(c.testConnection(ctx())).resolves.toMatchObject({
      ok: false, code: 'PROVIDER_UNAVAILABLE',
    })
  })

  it('never accepts an oversized signed webhook body before a bank read', async () => {
    let calls = 0
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => { calls++; return Response.json(getState()) },
    })
    await expect(c.handleWebhook!(ctx(), {
      headers: {}, body: JSON.stringify(notification()) + ' '.repeat(20 * 1024),
      receivedAt: TIME,
    })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(calls).toBe(0)
  })

  it('does not invent historical enumeration from GetState', async () => {
    const c = createTBankEacqConnector({ terminalKey: TERMINAL }, {
      transport: async () => { throw new Error('should not enumerate unknown IDs') },
    })
    await expect(c.runIncrementalSync(ctx(), null)).resolves.toMatchObject({
      events: [], hasMore: false, nextCursor: null,
    })
    expect(c.capabilities.historicalSync).toBe(false)
  })
})
