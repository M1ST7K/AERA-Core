import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  canonicalRecords,
  connections,
  createPgliteDb,
  dashboardLayouts,
  mappingProfiles,
  rawIngestionEnvelopes,
  TENANT_TABLES,
  SALES_TENANT_TABLES,
  workspaces,
  type PgliteDb,
} from './index'
import { DrizzleTenantStore } from './store'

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
    for (const table of [...TENANT_TABLES, ...SALES_TENANT_TABLES]) {
      expect('workspaceId' in table).toBe(true)
    }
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

  it('persists Airtable mappings parsed as null-prototype dictionaries', async () => {
    const repo = await new DrizzleTenantStore(db).forWorkspace('ws_a')
    const fieldMaps = Object.create(null) as NonNullable<
      Parameters<typeof repo.saveMapping>[0]['fieldMaps']
    >
    fieldMaps['airtable-records'] = {}
    await repo.saveMapping({
      id: 'map_airtable_null_proto',
      workspaceId: 'ws_a',
      connectionId: 'conn_a',
      version: 10,
      statusMaps: {},
      fieldMaps,
      requiredFields: [],
      createdBy: 'u',
      createdAt: now,
    })
    const stored = await repo.getMapping('conn_a')
    expect(stored?.fieldMaps).toEqual({ 'airtable-records': {} })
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

describe('workspace company settings', () => {
  it('stores industry and reporting period, clears them with null and rejects unknown keys', async () => {
    const repo = await new DrizzleTenantStore(db).forWorkspace('ws_a')
    expect(await repo.getWorkspace()).not.toHaveProperty('industry')
    const saved = await repo.updateWorkspace({ industry: 'retail', reportingPeriod: 'rolling_30' })
    expect(saved).toMatchObject({ industry: 'retail', reportingPeriod: 'rolling_30' })
    const cleared = await repo.updateWorkspace({ industry: null })
    expect(cleared).not.toHaveProperty('industry')
    expect(cleared.reportingPeriod).toBe('rolling_30')
    await expect(
      db.update(workspaces).set({ industry: 'casino' }).where(eq(workspaces.id, 'ws_b')),
    ).rejects.toThrow()
  })

  it('stores the main revenue source and clears it with null', async () => {
    const repo = await new DrizzleTenantStore(db).forWorkspace('ws_a')
    expect(await repo.getWorkspace()).not.toHaveProperty('mainRevenueSource')
    expect((await repo.updateWorkspace({ mainRevenueSource: 'all' })).mainRevenueSource).toBe('all')
    expect(await repo.updateWorkspace({ mainRevenueSource: null })).not.toHaveProperty(
      'mainRevenueSource',
    )
  })
})
