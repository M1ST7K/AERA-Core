import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

const seen: Array<{ url: string; ca: readonly string[] }> = []

// Stand-in for node:https: records the per-request CA list and answers a valid GetState.
vi.mock('node:https', () => ({
  request: (
    target: URL,
    options: { ca: string[] },
    onResponse: (
      res: EventEmitter & { statusCode: number; headers: Record<string, string> },
    ) => void,
  ) => {
    seen.push({ url: target.href, ca: options.ca })
    const req = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => req.emit('error', error),
      end: () => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        })
        onResponse(res)
        res.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              Success: true,
              ErrorCode: '0',
              TerminalKey: 'merchant_shop_1',
              PaymentId: '123456',
              Amount: 1_500,
              Status: 'CONFIRMED',
            }),
          ),
        )
        res.emit('end')
      },
    })
    return req
  },
}))

const { RUSSIAN_TRUSTED_ROOT_CA_PEM } = await import('@aera/connector-tbank-tacq')
const { createTBankEacqConnector } = await import('./tbank-eacq')

describe('T-Bank EACQ default transport', () => {
  it('reads GetState with the Russian root scoped to the request, on the pinned origin', async () => {
    const connector = createTBankEacqConnector({ terminalKey: 'merchant_shop_1' })
    await expect(
      connector.testConnection({
        workspaceId: 'w',
        connectionId: 'c',
        credentials: { merchantPassword: 'merchant-secret-password', proofPaymentId: '123456' },
        config: { terminalKey: 'merchant_shop_1' },
        historyFrom: '2026-11-19T00:00:00.000Z',
        now: () => new Date('2026-11-19T20:00:00Z'),
        logger: { info() {}, warn() {}, error() {} },
      }),
    ).resolves.toMatchObject({ ok: true })
    expect(seen).toEqual([
      {
        url: 'https://securepay.tinkoff.ru/v2/GetState',
        ca: expect.arrayContaining([RUSSIAN_TRUSTED_ROOT_CA_PEM]),
      },
    ])
  })
})
