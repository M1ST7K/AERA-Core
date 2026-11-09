import { describe, expect, it } from 'vitest'
import type { CanonicalRecord, Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { canonicalBusinessFactOf, safeCanonicalMoney } from '@aera/ingestion'
import {
  askCanonicalBusinessFact,
  validAskBusinessFactArgs,
} from './ask-aera-business-facts'

const source = (workspaceId: string, status = 'healthy'): Connection => ({
  id: 'conn_test', workspaceId, health: { status },
} as unknown as Connection)
const record = {
  id: 'rec_valid', connectionId: 'conn_test', canonicalType: 'payment',
  occurredAt: '2026-11-08T10:00:00.000Z',
  updatedAt: '2026-11-08T10:01:00.000Z',
  state: 'completed', deleted: false,
  attributes: {
    amount: { amountMinor: 15237, currency: 'RUB' },
    expectedValue: { amountMinor: 20000, currency: 'RUB' },
    direction: 'incoming', confirmed: true,
    displayLabel: 'PRIVATE_CUSTOMER',
  },
  identifiers: [{ method: 'email', value: 'PRIVATE_EMAIL@example.test' }],
  nativeStatus: 'PRIVATE_NATIVE_STATUS',
} as unknown as CanonicalRecord
const repo = (sourceData: Connection | null = source('ws_one'),
  data: unknown = canonicalBusinessFactOf(record)): WorkspaceRepository => ({
  workspaceId: 'ws_one',
  getConnection: async () => sourceData ?? undefined,
  getCanonicalBusinessFact: async () => data,
  listRecords: async () => {
    throw new Error('The exact business fact lookup cannot load raw canonical rows')
  },
} as unknown as WorkspaceRepository)

describe('Ask canonical business facts', () => {
  it('accepts exactly one source and one AERA record ID, never native URLs or fields', () => {
    expect(validAskBusinessFactArgs({
      connectionId: 'conn_test', recordId: 'rec_valid',
    })).toBe(true)
    expect(validAskBusinessFactArgs({ connectionId: 'conn_test' })).toBe(false)
    expect(validAskBusinessFactArgs({
      connectionId: 'conn_test', recordId: 'rec_valid', raw: true,
    })).toBe(false)
    expect(validAskBusinessFactArgs({
      connectionId: 'conn_test', recordId: 'rec_valid', fields: ['email'],
    })).toBe(false)
    expect(validAskBusinessFactArgs({
      connectionId: '../other', recordId: 'rec_valid',
    })).toBe(false)
    expect(validAskBusinessFactArgs({
      connectionId: 'conn_test', recordId: 'https://provider.test/record',
    })).toBe(false)
    expect(validAskBusinessFactArgs({
      connectionId: 'conn_test', recordId: '__proto__',
    })).toBe(true) // inert exact ID, never an object key or query expression
  })

  it('projects finance values and payment status, not provider secrets or personal fields', async () => {
    const result = await askCanonicalBusinessFact({
      repo: repo(), args: { connectionId: 'conn_test', recordId: 'rec_valid' },
    })
    expect(result).toMatchObject({
      workspaceId: 'ws_one', found: true, state: 'unverified',
      sourceCompletenessVerified: false, providerPermissionsVerified: false,
      modelDisclosureAllowed: false, personFieldsAvailable: false,
      rawProviderFieldsAvailable: false, fact: {
        id: 'rec_valid', canonicalType: 'payment',
        amount: { amountMinor: 15237, currency: 'RUB' },
        expectedValue: { amountMinor: 20000, currency: 'RUB' },
        paymentConfirmed: true, paymentDirection: 'incoming',
      },
    })
    expect(JSON.stringify(result)).not.toMatch(
      /PRIVATE_|identifiers|displayLabel|nativeStatus|source.*provider/,
    )
  })

  it('does not read foreign, disconnected or missing sources', async () => {
    for (const invalid of [null, source('ws_foreign'), source('ws_one', 'disconnected')]) {
      let reads = 0
      const current = repo(invalid)
      current.getCanonicalBusinessFact = async () => {
        reads++
        throw new Error('No private fact lookup for a foreign/disconnected source')
      }
      const result = await askCanonicalBusinessFact({
        repo: current, args: { connectionId: 'conn_test', recordId: 'rec_valid' },
      })
      expect(result.found).toBe(false)
      expect(result.fact).toBeNull()
      expect(reads).toBe(0)
    }
    const missing = await askCanonicalBusinessFact({
      repo: repo(source('ws_one'), null),
      args: { connectionId: 'conn_test', recordId: 'rec_valid' },
    })
    expect(missing).toMatchObject({
      found: false, reason: 'RECORD_NOT_FOUND_OR_SOURCE_UNAVAILABLE',
    })
  })

  it('throws on a compromised DB adapter returning foreign IDs', async () => {
    await expect(askCanonicalBusinessFact({
      repo: repo(source('ws_one'), { ...canonicalBusinessFactOf(record),
        connectionId: 'conn_foreign' }),
      args: { connectionId: 'conn_test', recordId: 'rec_valid' },
    })).rejects.toThrow('ASK_FACT_STORE_SCOPE_VIOLATION')
  })

  it('rejects invalid money/currency and never invents zero or paid revenue', () => {
    expect(safeCanonicalMoney({ amountMinor: 10.55, currency: 'RUB' })).toBeNull()
    expect(safeCanonicalMoney({ amountMinor: 500, currency: 'MALICIOUS' })).toBeNull()
    expect(safeCanonicalMoney({ amountMinor: Number.MAX_SAFE_INTEGER + 1,
      currency: 'USD' })).toBeNull()
    expect(safeCanonicalMoney({ amountMinor: 0, currency: 'USD' })).toEqual({
      amountMinor: 0, currency: 'USD',
    })
    expect(canonicalBusinessFactOf({
      ...record,
      attributes: {
        amount: { amountMinor: 12.75, currency: 'RUB' },
        expectedValue: { amountMinor: 50, currency: 'USD' },
        direction: 'refund', confirmed: false,
      },
    })).toMatchObject({
      amount: null,
      expectedValue: { amountMinor: 50, currency: 'USD' },
      paymentDirection: 'refund', paymentConfirmed: false,
    })
  })
})
