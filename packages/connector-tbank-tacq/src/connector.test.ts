import { describe, expect, it } from 'vitest'
import {
  createRawEnvelope, type ConnectorContext,
} from '@aera/connector-sdk'
import { createTBankTacqConnector, parseTBankTacqConfig } from './connector'
import type { TBankTransport } from './reader'

const TIME = Date.parse('2026-11-19T20:00:00Z')
const ctx = (override: Partial<ConnectorContext> = {}): ConnectorContext => ({
  workspaceId: 'workspace-1',
  connectionId: 'connection-1',
  credentials: { token: 'merchant-read-token' },
  config: { terminalKey: 'TERM1', currency: 'RUB' },
  historyFrom: '2026-11-17T00:00:00.000Z',
  now: () => new Date(TIME),
  logger: { info() {}, warn() {}, error() {} },
  ...override,
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('T-Business merchant connector boundary', () => {
  it('rejects an invalid selected terminal and never sends credentials to arbitrary hosts', () => {
    expect(() => parseTBankTacqConfig({ terminalKey: '../attack', currency: 'RUB' })).toThrow()
    expect(() => parseTBankTacqConfig({ terminalKey: 'TERM1', currency: 'rUb' })).toThrow()
    expect(parseTBankTacqConfig({ terminalKey: 'TERM1', currency: 'RUB' })).toEqual({
      terminalKey: 'TERM1', currency: 'RUB',
    })
  })

  it('proves terminal membership before fetching a transaction', async () => {
    const visited: string[] = []
    const transport: TBankTransport = async (url, init) => {
      const parsed = new URL(url)
      visited.push(parsed.pathname)
      expect(parsed.origin).toBe('https://business.tbank.ru')
      expect(init.method).toBe('GET')
      if (parsed.pathname.endsWith('/terminals'))
        return json({ terminals: [{ key: 'TERM2' }], last: true })
      throw new Error('must not fetch operations for unauthorized terminal')
    }
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      { transport, now: () => TIME, wait: async () => {} },
    )
    await expect(connector.testConnection(ctx())).resolves.toMatchObject({
      ok: false, code: 'AUTH_SCOPE_MISSING',
    })
    expect(visited).toEqual(['/openapi/api/v1/tacq/terminals'])
  })

  it('denies activation when terminal list is readable but operations grant is missing', async () => {
    const visited: string[] = []
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      {
        transport: async (url) => {
          const pathname = new URL(url).pathname
          visited.push(pathname)
          if (pathname.endsWith('/terminals'))
            return json({ terminals: [{ key: 'TERM1' }], last: true })
          return json({ error: 'not shared with the client' }, 403)
        },
        now: () => TIME,
        wait: async () => {},
      },
    )
    await expect(connector.testConnection(ctx())).resolves.toMatchObject({
      ok: false,
      code: 'AUTH_SCOPE_MISSING',
    })
    expect(visited).toEqual([
      '/openapi/api/v1/tacq/terminals',
      '/openapi/api/v1/tacq/operations/terminal/TERM1',
    ])
  })

  it('syncs when the history start carries milliseconds, as the sync context computes it', async () => {
    const windows: Array<[string, string]> = []
    const transport: TBankTransport = async (url) => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/terminals'))
        return json({ terminals: [{ key: 'TERM1' }], last: true })
      windows.push([parsed.searchParams.get('from')!, parsed.searchParams.get('till')!])
      return json({ operations: [] })
    }
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      { transport, now: () => TIME, wait: async () => {} },
    )
    const withMs = ctx({ historyFrom: '2026-11-17T00:00:00.123Z' })
    const first = await connector.runIncrementalSync(withMs, null)
    expect(first.hasMore).toBe(true)
    // The window starts inside the entitlement, on a whole second.
    expect(windows[0]).toEqual(['2026-11-17T00:00:01Z', '2026-11-18T00:00:00Z'])
    const second = await connector.runIncrementalSync(withMs, first.nextCursor)
    expect(second.events).toEqual([])
    expect(windows[1]?.[0]).toBe('2026-11-18T00:00:01Z')
  })

  it('commits a durable daily cursor only after complete authorized reads', async () => {
    const requests: string[] = []
    const transport: TBankTransport = async (url) => {
      const parsed = new URL(url)
      requests.push(parsed.pathname)
      if (parsed.pathname.endsWith('/terminals'))
        return json({ terminals: [{ key: 'TERM1' }], last: true })
      const date = parsed.searchParams.get('from')!
      return json({ operations: date.startsWith('2026-11-17') ? [{
        rrn: 'RRN1', transactionDate: '2026-11-17T12:00:00Z',
        amount: 900, type: 'Debit', operationStatus: 'Transaction', currency: 'RUB',
      }] : [] })
    }
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      { transport, now: () => TIME, wait: async () => {} },
    )
    expect((await connector.testConnection(ctx())).ok).toBe(true)
    const first = await connector.runIncrementalSync(ctx(), null)
    expect(first.hasMore).toBe(true)
    expect(first.events).toHaveLength(1)
    expect(first.events[0]?.payload).toMatchObject({
      amountMinor: 900, direction: 'incoming', confirmed: true, currency: 'RUB',
    })
    const second = await connector.runIncrementalSync(ctx(), first.nextCursor)
    expect(second.hasMore).toBe(true)
    const last = await connector.runIncrementalSync(ctx(), second.nextCursor)
    expect(last.hasMore).toBe(false)
    expect(JSON.parse(last.nextCursor!)).toMatchObject({
      phase: 'idle', from: '2026-11-19T18:00:00.000Z',
    })
    expect(requests).toEqual([
      '/openapi/api/v1/tacq/terminals',
      // Independent /operations/get grant is verified even if no sales occurred.
      '/openapi/api/v1/tacq/operations/terminal/TERM1',
      '/openapi/api/v1/tacq/operations/terminal/TERM1',
      '/openapi/api/v1/tacq/operations/terminal/TERM1',
      '/openapi/api/v1/tacq/operations/terminal/TERM1',
    ])

    const event = first.events[0]!
    const envelope = createRawEnvelope({
      id: 'raw-1', workspaceId: 'workspace-1', connectionId: 'connection-1',
      providerKey: 'tbank-tacq', providerVersion: '0.1.0',
      connectorVersion: '0.1.0', mappingVersion: null,
      event, receivedAt: '2026-11-19T20:00:00.000Z',
    })
    await expect(connector.normalize({ envelope, payload: event.payload })).resolves.toMatchObject([{
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 900, currency: 'RUB' },
        direction: 'incoming', confirmed: true,
      },
    }])
  })

  it('does not verify payment revenue from a user-entered currency alone', async () => {
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      {
        transport: async (url) =>
          new URL(url).pathname.endsWith('/terminals')
            ? json({ terminals: [{ key: 'TERM1' }], last: true })
            : json({ operations: [{
              rrn: 'UNKNOWN-CURRENCY', transactionDate: '2026-11-17T12:00:00Z',
              amount: 3_000, type: 'Debit', operationStatus: 'Transaction',
            }] }),
        now: () => TIME,
        wait: async () => {},
      },
    )
    const batch = await connector.runIncrementalSync(ctx(), null)
    expect(batch.events[0]?.payload).toMatchObject({
      amountMinor: 3_000, direction: 'incoming', currency: 'RUB', confirmed: false,
    })
  })

  it('retains unknown confirmation and refund semantics; never invents revenue', async () => {
    const transport: TBankTransport = async (url) =>
      new URL(url).pathname.endsWith('/terminals')
        ? json({ terminals: [{ key: 'TERM1' }], last: true })
        : json({ operations: [{
          rrn: 'RRN2', transactionDate: '2026-11-17T12:00:00Z',
          amount: 50, type: 'Credit',
        }] })
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      { transport, now: () => TIME, wait: async () => {} },
    )
    const first = await connector.runIncrementalSync(ctx(), null)
    expect(first.events[0]?.payload).toMatchObject({
      direction: 'refund', amountMinor: 50, confirmed: false,
    })
  })

  it('does not advance a cursor through missing grants, unknown records or rate limits', async () => {
    const errors = [403, 429]
    for (const http of errors) {
      const connector = createTBankTacqConnector(
        { terminalKey: 'TERM1', currency: 'RUB' },
        { transport: async () => json({}, http), now: () => TIME, wait: async () => {} },
      )
      await expect(connector.runIncrementalSync(ctx(), null)).rejects.toMatchObject({
        code: http === 403 ? 'AUTH_SCOPE_MISSING' : 'RATE_LIMITED',
      })
    }
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      {
        transport: async (url) =>
          new URL(url).pathname.endsWith('/terminals')
            ? json({ terminals: [{ key: 'TERM1' }], last: true })
            : json({ operations: [{
              rrn: 'RRN3', transactionDate: '2026-11-17T12:00:00Z',
              amount: 100, type: 'Unrecognized',
            }] }),
        now: () => TIME, wait: async () => {},
      },
    )
    await expect(connector.runIncrementalSync(ctx(), null)).rejects.toMatchObject({
      code: 'PROVIDER_SCHEMA_CHANGED',
    })
  })

  it('refuses tampered cursors and never trusts an external cursor timestamp', async () => {
    const connector = createTBankTacqConnector(
      { terminalKey: 'TERM1', currency: 'RUB' },
      { transport: async () => json({}), now: () => TIME, wait: async () => {} },
    )
    await expect(connector.runIncrementalSync(ctx(), '{"v":1,"phase":"bogus","from":"2026-11-17T00:00:00Z"}'))
      .rejects.toMatchObject({ code: 'SYNC_CURSOR_INVALID' })
  })
})
