import { describe, expect, it } from 'vitest'
import {
  defineCapabilities,
  MVP_ENTITLEMENTS,
  type CanonicalRecord,
  type Connection,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { parseRestConfig } from '@aera/connector-rest'
import {
  ASK_AGGREGATE_SCAN_LIMIT,
  aggregateAskCanonicalRecords,
  askRecordCountDays,
  askSourceCapabilityInventory,
  asksForAskDataInventory,
  asksForAskRecordCounts,
  validAskRecordAggregateArgs,
} from './ask-aera-data-tools'

const NOW = new Date('2026-11-09T12:00:00.000Z')
const source = (workspaceId: string, id = 'conn_1'): Connection => {
  const parsed = parseRestConfig({
    baseUrl: 'https://api.moysklad.ru/api/remap/1.2', template: 'moysklad',
    auth: { kind: 'bearer' },
    resources: [{
      key: 'orders', entityType: 'order',
      path: '/entity/customerorder', idPath: 'id',
    }],
  })
  if (!parsed.ok) throw new Error('Invalid REST test fixture')
  return {
    workspaceId, id, providerKey: 'rest-api',
    providerVersion: '1', displayName: 'Private account',
    health: { status: 'healthy', lastApiSuccessAt: NOW.toISOString(), errorCount: 0 },
    config: parsed.value,
    capabilities: defineCapabilities({ orders: true, payments: true }),
  } as unknown as Connection
}
const record = (
  workspaceId: string,
  connectionId: string,
  canonicalType: CanonicalRecord['canonicalType'],
  occurredAt: string,
  extra: Partial<CanonicalRecord> = {},
): CanonicalRecord => ({
  workspaceId, connectionId, canonicalType, occurredAt,
  deleted: false, state: 'completed', attributes: {
    displayLabel: 'PII: private customer name',
  }, identifiers: [{ method: 'email', value: 'sensitive@example.test' }],
  ...extra,
} as unknown as CanonicalRecord)

const repoOf = (
  rows: CanonicalRecord[], connections: Connection[] = [source('ws_owner')],
): WorkspaceRepository => ({
  workspaceId: 'ws_owner',
  getWorkspace: async () => ({
    id: 'ws_owner',
    entitlements: { ...MVP_ENTITLEMENTS, historyDays: 30 },
  }),
  listConnections: async () => connections,
  listRecords: async () => rows,
} as unknown as WorkspaceRepository)

describe('Ask cross-provider capability inventory and canonical aggregates', () => {
  it('enumerates only the current tenant and distinguishes declarations from permission', () => {
    const inventory = askSourceCapabilityInventory('ws_owner', [
      source('ws_owner'), source('other_workspace', 'private_foreign'),
    ])
    expect(inventory).toMatchObject({
      workspaceId: 'ws_owner',
      connectionCount: 1,
      returnedConnections: 1,
      state: 'unverified',
      provenance: 'connection_registry_not_live_provider',
    })
    expect(inventory.connections).toEqual([
      expect.objectContaining({
        connectionId: 'conn_1',
        declaredCanonicalTypes: expect.arrayContaining(['order', 'payment']),
        declaredResources: [{ resource: 'orders', canonicalType: 'order' }],
        providerTokenPermissions: 'not_verified',
        fieldPermissions: 'not_verified',
        sourceReadCompleteness: 'not_verified',
        rawProviderReadInAsk: false,
        externalWritesInAsk: false,
      }),
    ])
    const text = JSON.stringify(inventory)
    expect(text).not.toMatch(/Private account|private_foreign|secret|Bearer|sensitive@example/)
  })

  it('does not parse untrusted or non-REST source configuration as a read grant', () => {
    const malicious = { ...source('ws_owner'), id: 'invalid_1',
      config: { template: 'moysklad',
        baseUrl: 'https://evil.test', auth: { kind: 'bearer' },
        resources: [{ key: 'all', entityType: 'payment', path: 'https://evil.test/records' }],
        token: 'CAN_NOT_LEAK',
      },
    } as Connection
    const result = askSourceCapabilityInventory('ws_owner', [malicious])
    expect(result.connections[0]).toMatchObject({
      resourceConfig: 'invalid', declaredResources: [],
      providerTokenPermissions: 'not_verified',
    })
    expect(JSON.stringify(result)).not.toContain('CAN_NOT_LEAK')
    expect(JSON.stringify(result)).not.toContain('evil.test')
  })

  it('aggregates only same-workspace, non-deleted canonical observations in entitled time window', async () => {
    const data = [
      record('ws_owner', 'conn_1', 'order', '2026-11-08T10:00:00.000Z'),
      record('ws_owner', 'conn_1', 'order', '2026-11-07T10:00:00.000Z'),
      record('ws_owner', 'conn_1', 'payment', '2026-11-07T10:00:00.000Z'),
      record('ws_owner', 'conn_1', 'payment', '2026-11-07T10:00:00.000Z', { deleted: true }),
      record('ws_foreign', 'conn_1', 'order', '2026-11-08T10:00:00.000Z'),
      record('ws_owner', 'other_conn', 'order', '2026-11-08T10:00:00.000Z'),
      record('ws_owner', 'conn_1', 'order', '2026-09-01T10:00:00.000Z'),
    ]
    const result = await aggregateAskCanonicalRecords({
      repo: repoOf(data), at: NOW, args: { days: 90 },
    })
    expect(result.period.from).toBe('2026-10-10T12:00:00.000Z')
    expect(result).toMatchObject({
      provenance: 'stored_canonical_records',
      state: 'unverified',
      sourceCompletenessVerified: false, moneyReconciled: false,
      providerScopesVerified: false, scannedRows: 6,
    })
    expect(result.rows).toEqual([
      { connectionId: 'conn_1', canonicalType: 'order',
        observedRecords: 2, canonicalStates: { completed: 2 } },
      { connectionId: 'conn_1', canonicalType: 'payment',
        observedRecords: 1, canonicalStates: { completed: 1 } },
    ])
    expect(JSON.stringify(result)).not.toMatch(
      /PII|private customer|sensitive@example|identifiers|displayLabel/,
    )
  })

  it('rejects arbitrary query fields, unknown canonical types and oversized days', () => {
    expect(validAskRecordAggregateArgs({ days: 7, canonicalType: 'payment' })).toBe(true)
    expect(validAskRecordAggregateArgs({ days: 365 })).toBe(false)
    expect(validAskRecordAggregateArgs({ fields: ['identifiers'] })).toBe(false)
    expect(validAskRecordAggregateArgs({ canonicalType: '__proto__' })).toBe(false)
    expect(validAskRecordAggregateArgs({ connectionId: '../../other' })).toBe(false)
    expect(validAskRecordAggregateArgs({ url: 'https://evil.test' })).toBe(false)
    expect(asksForAskDataInventory('Какие данные ты можешь читать из интеграций?')).toBe(true)
    expect(asksForAskRecordCounts('Сколько записей по типам во всех интеграциях?')).toBe(true)
    expect(asksForAskRecordCounts('Сколько выручки у нас сегодня?')).toBe(false)
    expect(askRecordCountDays('Сколько записей за 90 дней по типам?')).toBe(90)
  })

  it('does not publish a complete count when the canonical scan budget is exhausted', async () => {
    const data = Array.from({ length: ASK_AGGREGATE_SCAN_LIMIT + 1 }, (_, i) =>
      record('ws_owner', 'conn_1', 'order', '2026-11-08T10:00:00.000Z',
        { id: String(i) }))
    const result = await aggregateAskCanonicalRecords({
      repo: repoOf(data), at: NOW, args: {},
    })
    expect(result.scanTruncated).toBe(true)
    expect(result.state).toBe('partial')
    expect(result.reason).toBe('SCAN_LIMIT_REACHED')
    expect(result.rows[0]?.observedRecords).toBe(ASK_AGGREGATE_SCAN_LIMIT)
    expect(result.sourceCompletenessVerified).toBe(false)
  })
})
