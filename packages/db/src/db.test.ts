import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  alertRules,
  alerts,
  canonicalRecords,
  connections,
  createPgliteDb,
  dashboardLayouts,
  mappingProfiles,
  rawIngestionEnvelopes,
  TENANT_TABLES,
  workspaces,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>

const now = '2026-09-01T00:00:00.000Z'

function workspace(id: string) {
  return { id, name: id, baseCurrency: 'RUB', timezone: 'Europe/Moscow', locale: 'ru-RU' }
}

function connection(id: string, workspaceId: string) {
  return {
    id,
    workspaceId,
    kind: 'business' as const,
    position: 1,
    providerKey: 'mock-crm',
    providerVersion: '1',
    displayName: 'CRM',
    accountDescriptor: 'acc',
    category: 'crm',
    capabilities: {},
    status: 'healthy' as const,
  }
}

function raw(id: string, workspaceId: string, connectionId: string, deduplicationKey: string) {
  return {
    id,
    workspaceId,
    connectionId,
    providerKey: 'mock-crm',
    providerVersion: '1',
    providerEntityType: 'deal',
    providerEntityId: 'd1',
    eventType: 'upsert',
    occurredAt: now,
    receivedAt: now,
    payloadReference: 'blob://1',
    payloadHash: 'h',
    schemaVersion: 1,
    connectorVersion: '1',
    processingStatus: 'processed' as const,
    deduplicationKey,
  }
}

function record(id: string, workspaceId: string, connectionId: string, providerEntityId: string) {
  return {
    id,
    workspaceId,
    connectionId,
    canonicalType: 'opportunity',
    providerEntityType: 'deal',
    providerEntityId,
    occurredAt: now,
    updatedAt: now,
    provider: 'mock-crm',
    connectorVersion: '1',
  }
}

beforeAll(async () => {
  ;({ db, close } = await createPgliteDb())
  await db.insert(workspaces).values([workspace('ws_a'), workspace('ws_b')])
  await db.insert(connections).values([connection('conn_a', 'ws_a'), connection('conn_b', 'ws_b')])
})

afterAll(async () => {
  await close()
})

describe('@aera/db migrations', () => {
  it('every tenant table carries workspace_id', () => {
    for (const table of TENANT_TABLES) expect('workspaceId' in table).toBe(true)
  })

  it('rejects a duplicate raw envelope within a workspace (DB-level idempotency)', async () => {
    await db.insert(rawIngestionEnvelopes).values(raw('raw_1', 'ws_a', 'conn_a', 'dk1'))
    await expect(
      db.insert(rawIngestionEnvelopes).values(raw('raw_2', 'ws_a', 'conn_a', 'dk1')),
    ).rejects.toThrow()
    await db.insert(rawIngestionEnvelopes).values(raw('raw_3', 'ws_b', 'conn_b', 'dk1'))
  })

  it('one provider record per connection; the same id on another connection is distinct', async () => {
    await db.insert(canonicalRecords).values(record('rec_1', 'ws_a', 'conn_a', 'd1'))
    await expect(
      db.insert(canonicalRecords).values(record('rec_2', 'ws_a', 'conn_a', 'd1')),
    ).rejects.toThrow()
    await db.insert(canonicalRecords).values(record('rec_3', 'ws_b', 'conn_b', 'd1'))
  })

  it('mapping versions are unique per connection', async () => {
    const base = {
      workspaceId: 'ws_a',
      connectionId: 'conn_a',
      statusMaps: {},
      requiredFields: [],
      createdBy: 'u',
    }
    await db.insert(mappingProfiles).values({ ...base, id: 'map_1', version: 1 })
    await expect(
      db.insert(mappingProfiles).values({ ...base, id: 'map_2', version: 1 }),
    ).rejects.toThrow()
    await db.insert(mappingProfiles).values({ ...base, id: 'map_3', version: 2 })
  })

  it('workspace-scoped queries never return another tenant rows', async () => {
    const rows = await db
      .select()
      .from(canonicalRecords)
      .where(
        and(eq(canonicalRecords.workspaceId, 'ws_a'), eq(canonicalRecords.providerEntityId, 'd1')),
      )
    expect(rows.map((r) => r.id)).toEqual(['rec_1'])
  })

  it('stores personal dashboard layouts separately inside the same workspace', async () => {
    const base = {
      workspaceId: 'ws_a',
      dashboardId: 'overview',
      schemaVersion: 1,
      layout: { widgets: [] },
    }
    await db.insert(dashboardLayouts).values({ ...base, userId: 'user_a' })
    await db.insert(dashboardLayouts).values({ ...base, userId: 'user_b' })

    const rows = await db
      .select()
      .from(dashboardLayouts)
      .where(eq(dashboardLayouts.workspaceId, 'ws_a'))
    expect(rows.map((row) => row.userId).sort()).toEqual(['user_a', 'user_b'])

    await expect(
      db.insert(dashboardLayouts).values({ ...base, userId: 'user_a' }),
    ).rejects.toThrow()
  })

  it('enforces workspace-scoped alert fingerprints for durable deduplication', async () => {
    await db.insert(alertRules).values({
      id: 'rule_a',
      workspaceId: 'ws_a',
      name: 'Default alerts',
      enabled: true,
      kinds: ['revenue'],
      minimumSeverity: 'warning',
      destinations: [],
      createdAt: now,
      updatedAt: now,
    })
    const row = {
      workspaceId: 'ws_a',
      ruleId: 'rule_a',
      fingerprint: 'rule_a:REVENUE_DROP:metric:verified_paid_revenue:active',
      kind: 'revenue',
      sourceType: 'insight',
      sourceId: 'runtime-1',
      severity: 'warning',
      titleKey: 'insight.revenueDrop',
      params: { percent: 20 },
      status: 'open',
      firstTriggeredAt: now,
      lastTriggeredAt: now,
      deliveries: [],
    }
    await db.insert(alerts).values({ id: 'alert_a', ...row })
    await expect(db.insert(alerts).values({ id: 'alert_b', ...row })).rejects.toThrow()
  })

  it('money stays in integer minor units', async () => {
    await db.insert(canonicalRecords).values({
      ...record('rec_money', 'ws_a', 'conn_a', 'd2'),
      expectedValueMinor: 10_000_000,
      expectedValueCurrency: 'RUB',
    })
    const [row] = await db
      .select()
      .from(canonicalRecords)
      .where(eq(canonicalRecords.id, 'rec_money'))
    expect(row?.expectedValueMinor).toBe(10_000_000)
  })
})
