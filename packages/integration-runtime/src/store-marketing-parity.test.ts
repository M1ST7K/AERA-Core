import { createRestConnector } from '@aera/connector-rest'
import { createPgliteDb, DrizzleTenantStore, type PgliteDb } from '@aera/db'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { MemoryTenantStore, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { IntegrationRuntime } from './runtime'
import { CredentialVault } from './vault'

const NOW = new Date('2026-09-20T12:00:00.000Z')
const KEY = Buffer.alloc(32, 7).toString('base64')
const WORKSPACE_ID = 'ws_marketing_parity'

let pg: { db: PgliteDb; close: () => Promise<void> }
let pgStore: DrizzleTenantStore

beforeAll(async () => {
  pg = await createPgliteDb()
  pgStore = new DrizzleTenantStore(pg.db)
}, 60_000)

afterAll(async () => {
  await pg.close()
})

async function createWorkspace(store: TenantStore): Promise<WorkspaceRepository> {
  await store.createWorkspace({
    id: WORKSPACE_ID,
    name: 'Marketing parity',
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: { ...MVP_ENTITLEMENTS },
  })
  return store.forWorkspace(WORKSPACE_ID)
}

async function roundTrip(store: TenantStore, repo: WorkspaceRepository) {
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: KEY }),
    now: () => NOW,
  })
  const config = {
    baseUrl: 'https://ads.example.com',
    auth: { kind: 'bearer' as const },
    staticHeaders: {},
    resources: [
      {
        key: 'spend',
        entityType: 'marketing_performance' as const,
        path: '/report',
        query: {},
        responseRoot: '',
        pagination: { kind: 'none' as const },
        pageSize: 50,
        timeoutMs: 15_000,
        idPath: 'id',
        createdAtPath: 'date',
      },
    ],
  }
  const connection = await runtime.addConnection(repo, {
    id: 'ads_parity',
    connector: createRestConnector({ config }),
    kind: 'auxiliary',
    displayName: 'Ads',
    credentials: { token: 't' },
    actorId: 'u',
    config: config as unknown as Record<string, unknown>,
  })
  await repo.saveRecord({
    id: 'rec_ad_1',
    workspaceId: repo.workspaceId,
    connectionId: connection.id,
    canonicalType: 'marketing_performance',
    source: { providerEntityType: 'spend', providerEntityId: '2026-09-05:42' },
    mappingVersion: 1,
    attributes: {
      spend: { amountMinor: 1_200_000, currency: 'RUB' },
      periodStart: '2026-09-05',
      periodEnd: '2026-09-05',
      campaignId: '42',
      campaignName: 'Поиск',
      impressions: 1_000,
      clicks: 12,
      utm: { campaign: '42', source: 'yandex' },
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: ['amount_minor', 'campaign_id'],
    occurredAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
    deleted: false,
    provenance: { provider: 'rest-api', connectorVersion: '1.0.0' },
  })
  return (await repo.listRecords()).filter(
    (record) => record.canonicalType === 'marketing_performance',
  )
}

describe('marketing performance tenant-store parity', () => {
  it('stores marketing-performance spend identically in memory and PostgreSQL', async () => {
    const memoryStore = new MemoryTenantStore()
    const memoryRepo = await createWorkspace(memoryStore)
    const pgRepo = await createWorkspace(pgStore)

    const fromMemory = await roundTrip(memoryStore, memoryRepo)
    const fromPg = await roundTrip(pgStore, pgRepo)

    expect(fromPg).toEqual(fromMemory)
    expect(fromPg[0]!.attributes.spend).toEqual({
      amountMinor: 1_200_000,
      currency: 'RUB',
    })
  })
})
