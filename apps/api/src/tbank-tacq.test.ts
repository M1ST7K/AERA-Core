import { describe, expect, it } from 'vitest'
import { TBankTacqError, TBankTacqReader } from './tbank-tacq'
import type { TBankTransport } from './tbank'

const NOW = Date.parse('2026-11-19T20:00:00Z')
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status })

const payment = (values: Record<string, unknown> = {}) => ({
  rrn: '123456789012',
  transactionDate: '2026-11-17T12:03:00Z',
  amount: 12_500,
  type: 'Debit',
  operationStatus: 'Transaction',
  ...values,
})

describe('T-Business trade acquiring read-only transport', () => {
  it('paginates terminal grants without assuming a successful token grants statements', async () => {
    const requests: URL[] = []
    const waitMs: number[] = []
    const transport: TBankTransport = async (url, init) => {
      const parsed = new URL(url)
      requests.push(parsed)
      expect(init.method).toBe('GET')
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-token')
      if (parsed.searchParams.get('page') === '0')
        return response({ terminals: [{ key: 'TERM1', id: '1' }], last: false, totalPages: 2 })
      return response({ terminals: [{ key: 'TERM2', id: '2' }], last: true, totalPages: 2 })
    }
    const client = new TBankTacqReader('test-token', transport, () => NOW, async (ms) => {
      waitMs.push(ms)
    })
    await expect(client.listTerminals()).resolves.toEqual([
      { key: 'TERM1', id: '1' },
      { key: 'TERM2', id: '2' },
    ])
    expect(requests.map((url) => url.pathname)).toEqual([
      '/openapi/api/v1/tacq/terminals',
      '/openapi/api/v1/tacq/terminals',
    ])
    expect(requests.map((url) => url.searchParams.get('page'))).toEqual(['0', '1'])
    expect(waitMs).toEqual([1_000])
  })

  it('reads one complete 24-hour UTC window with an inclusive till and distinct refunds', async () => {
    let query: URL | null = null
    const transport: TBankTransport = async (url, init) => {
      expect(init.method).toBe('GET')
      query = new URL(url)
      return response({
        operations: [
          payment(),
          payment({ type: 'Credit', amount: 2_500, transactionDate: '2026-11-17T13:00:00Z' }),
        ],
      })
    }
    const reader = new TBankTacqReader('token', transport, () => NOW)
    const result = await reader.readOperations(
      'T123',
      new Date('2026-11-17T00:00:00Z'),
      new Date('2026-11-18T00:00:00Z'),
    )
    expect(query!.pathname).toBe('/openapi/api/v1/tacq/operations/terminal/T123')
    expect(query!.searchParams.get('from')).toBe('2026-11-17T00:00:00Z')
    expect(query!.searchParams.get('till')).toBe('2026-11-17T23:59:59Z')
    expect(query!.searchParams.get('limit')).toBe('1000')
    expect(result.coverage).toBe('complete_window')
    expect(result.operations.map((o) => [o.kind, o.amountMinor])).toEqual([
      ['sale', 12_500],
      ['refund', 2_500],
    ])
    expect(result.operations[0]!.id).not.toEqual(result.operations[1]!.id)
    // A bank settlement is another event, not a second copy of the original sale.
    expect(result.operations[0]).not.toHaveProperty('paid')
  })

  it('splits a saturated period rather than silently losing an operation', async () => {
    const windows: string[] = []
    const transport: TBankTransport = async (url) => {
      const params = new URL(url).searchParams
      windows.push(`${params.get('from')}/${params.get('till')}`)
      if (windows.length === 1) return response({ operations: Array(1000).fill({}) })
      if (windows.length === 2)
        return response({ operations: [payment({ transactionDate: '2026-11-17T06:00:00Z' })] })
      return response({ operations: [payment({ transactionDate: '2026-11-17T18:00:00Z', rrn: '2' })] })
    }
    const reader = new TBankTacqReader('token', transport, () => NOW, async () => {})
    const result = await reader.readOperations(
      'T1',
      new Date('2026-11-17T00:00:00Z'),
      new Date('2026-11-18T00:00:00Z'),
    )
    expect(windows).toEqual([
      '2026-11-17T00:00:00Z/2026-11-17T23:59:59Z',
      '2026-11-17T00:00:00Z/2026-11-17T11:59:59Z',
      '2026-11-17T12:00:00Z/2026-11-17T23:59:59Z',
    ])
    expect(result.operations).toHaveLength(2)
  })

  it('fails closed when the bank saturates even a one-second interval', async () => {
    const reader = new TBankTacqReader(
      'token',
      async () => response({ operations: Array(1000).fill({}) }),
      () => NOW,
    )
    await expect(reader.readOperations(
      'T1', new Date('2026-11-17T00:00:00Z'), new Date('2026-11-17T00:00:01Z'),
    )).rejects.toMatchObject({ code: 'INCOMPLETE_WINDOW' })
  })

  it('does not turn pending/unknown status, unsupported schema or missing scope into sales', async () => {
    const reader = new TBankTacqReader(
      'token',
      async () => response({ operations: [payment({ type: 'Authorization' })] }),
      () => NOW,
    )
    const result = await reader.readOperations(
      'T1', new Date('2026-11-17T12:00:00Z'), new Date('2026-11-17T12:10:00Z'),
    )
    expect(result.operations[0]!.kind).toBe('unknown')
    expect(result.operations[0]!.providerStatus).toBe('Transaction')

    const badSchema = new TBankTacqReader('token', async () => response({ something: [] }), () => NOW)
    await expect(badSchema.readOperations(
      'T1', new Date('2026-11-17T12:00:00Z'), new Date('2026-11-17T12:10:00Z'),
    )).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' })

    const denied = new TBankTacqReader('token', async () => response({ error: 'secret' }, 403), () => NOW)
    await expect(denied.listTerminals()).rejects.toMatchObject({ code: 'AUTH_SCOPE_MISSING' })
  })

  it('marks the recent two-hour bank lag as provisional', async () => {
    const reader = new TBankTacqReader('token', async () => response({ operations: [] }), () => NOW)
    const result = await reader.readOperations(
      'T1', new Date('2026-11-19T17:00:00Z'), new Date('2026-11-19T19:00:00Z'),
    )
    expect(result.coverage).toBe('provisional_recent')
  })

  it('rejects arbitrary hosts, token injection, malformed identifiers and unbounded history', async () => {
    expect(() => new TBankTacqReader('bad\nAuthorization: malicious')).toThrow(TBankTacqError)
    const reader = new TBankTacqReader('safe', async () => response({ operations: [] }), () => NOW)
    await expect(reader.readOperations(
      '../other-host', new Date('2026-11-17T00:00:00Z'), new Date('2026-11-18T00:00:00Z'),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(reader.readOperations(
      'T1', new Date('2026-01-01T00:00:00Z'), new Date('2026-11-18T00:00:00Z'),
    )).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})
