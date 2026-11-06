import type { CanonicalRecord, Connection } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import { chainAuditWorkspace } from './chain-audit'

const NOW = new Date('2026-11-06T12:00:00.000Z')
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()

function rec(
  id: string,
  connectionId: string,
  canonicalType: CanonicalRecord['canonicalType'],
  extra: Partial<CanonicalRecord> = {},
): CanonicalRecord {
  return {
    id,
    workspaceId: 'ws',
    connectionId,
    canonicalType,
    source: { providerEntityType: canonicalType, providerEntityId: id },
    mappingVersion: 1,
    attributes: {},
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: ago(3),
    updatedAt: ago(3),
    deleted: false,
    provenance: { provider: 'test', connectorVersion: '1' },
    ...extra,
  }
}

const cid = (value: string) => [{ method: 'analytics_client_id' as const, value }]
const lead = (id: string) => ({ lead: { providerEntityType: 'lead', providerEntityId: id } })
const customer = (id: string) => ({
  customer: { providerEntityType: 'customer', providerEntityId: id },
})

const records: CanonicalRecord[] = [
  rec('s1', 'web', 'web_session', {
    identifiers: cid('cid1'),
    attributes: { utm: { source: 'yandex', campaign: 'brand' } },
  }),
  rec('s2', 'web', 'web_session', {
    identifiers: cid('cid9'),
    attributes: { utm: { source: '(not set)' } },
  }),
  rec('s3', 'web', 'web_session', {
    identifiers: cid('cid8'),
    attributes: { utm: { source: 'vk', campaign: 'lost-campaign' } },
  }),
  rec('ad1', 'ads', 'marketing_performance', { attributes: { campaignId: 'brand' } }),
  rec('L1', 'crm', 'lead', { identifiers: cid('cid1'), attributes: { utm: { source: 'yandex' } } }),
  rec('L2', 'crm', 'lead', { attributes: { utm: { source: 'google' } } }),
  rec('C1', 'crm', 'customer', { crossReferences: [{ field: 'phone_hash', value: 'h1' }] }),
  rec('C2', 'crm', 'customer', { crossReferences: [{ field: 'phone_hash', value: 'h1' }] }),
  rec('D1', 'crm', 'opportunity', { state: 'created', relations: lead('L1') }),
  rec('D2', 'crm', 'opportunity', { state: 'created', relations: lead('L2') }),
  rec('D3', 'crm', 'opportunity', { state: 'created', relations: customer('C1') }),
  // Outside the period: not audited.
  rec('D9', 'crm', 'opportunity', { state: 'created', occurredAt: ago(90) }),
]

const connection = (id: string, capabilities: Partial<Connection['capabilities']>) =>
  ({
    id,
    displayName: id.toUpperCase(),
    capabilities,
    health: { status: 'healthy' },
  }) as unknown as Connection

function repo(input: { records: CanonicalRecord[]; connections: Connection[] }) {
  return {
    listConnections: async () => input.connections,
    listRecords: async () => input.records,
    listLinkRules: async () => [],
    listPaymentDecisions: async () => [],
  } as unknown as WorkspaceRepository
}

describe('chain audit', () => {
  it('finds deals without source or ClientID, lost and unset labels, unknown campaigns and duplicates', async () => {
    const audit = await chainAuditWorkspace(
      repo({
        records,
        connections: [
          connection('crm', { opportunities: true, leads: true }),
          connection('web', { webSessions: true }),
          connection('ads', { adSpend: true, marketingPerformance: true }),
        ],
      }),
      { now: NOW, days: 30 },
    )
    const by = Object.fromEntries(audit.checks.map((item) => [item.key, item]))
    expect(audit.outcomes).toBe(3)
    expect(by['no_source']).toMatchObject({ numerator: 2, denominator: 3, examples: ['D2', 'D3'] })
    expect(by['no_client_id']).toMatchObject({ numerator: 2, denominator: 3 })
    expect(by['utm_lost']).toMatchObject({ numerator: 1, denominator: 2, examples: ['D2'] })
    expect(by['utm_not_set']).toMatchObject({ numerator: 1, denominator: 3, examples: ['s2'] })
    expect(by['campaign_mismatch']).toMatchObject({
      numerator: 1,
      denominator: 2,
      examples: ['s3'],
    })
    expect(by['duplicate_contacts']).toMatchObject({
      numerator: 1,
      examples: ['C2'],
      status: 'critical',
    })
    expect(audit.status).toBe('critical')
    expect(audit.byConnection).toEqual([
      { connectionId: 'crm', displayName: 'CRM', outcomes: 3, withoutSource: 2 },
    ])
    // Ids only: no PII in the examples.
    expect(JSON.stringify(audit)).not.toContain('h1')
  })

  it('says not checked, never 0 %, when there is nothing to check against', async () => {
    const audit = await chainAuditWorkspace(
      repo({ records: [], connections: [connection('crm', { opportunities: true })] }),
      { now: NOW, days: 30 },
    )
    const by = Object.fromEntries(audit.checks.map((item) => [item.key, item]))
    expect(by['no_source']).toMatchObject({
      status: 'not_checked',
      share: null,
      notCheckedReason: 'no_outcomes',
    })
    expect(by['no_client_id']?.status).toBe('not_checked')
    expect(by['utm_not_set']).toMatchObject({
      status: 'not_checked',
      notCheckedReason: 'no_web_analytics',
    })
    expect(by['campaign_mismatch']).toMatchObject({
      status: 'not_checked',
      notCheckedReason: 'no_ad_source',
    })
    expect(by['duplicate_contacts']).toMatchObject({ share: null })
  })
})
