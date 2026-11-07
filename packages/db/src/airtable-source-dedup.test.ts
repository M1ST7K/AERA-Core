import { MVP_ENTITLEMENTS, type Connection } from '@aera/domain'
import {
  ActiveSourceIdentityConflictError,
  MemoryTenantStore,
  type ConnectionCreationBundle,
  type TenantStore,
} from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const AT = '2026-11-07T20:00:00.000Z'
const BASE = 'app00000000000000'
const TABLE = 'tbl00000000000000'
const OTHER_TABLE = 'tbl11111111111111'
const OTHER_BASE = 'app11111111111111'

const workspace = (id: string) => ({
  id,
  name: id,
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru' as const,
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})

function bundle(workspaceId: string, id: string, base = BASE, table = TABLE): ConnectionCreationBundle {
  const connection: Connection = {
    id,
    workspaceId,
    kind: 'business',
    position: 1,
    providerKey: 'rest-api',
    providerVersion: '1.0.0',
    displayName: 'Airtable',
    accountDescriptor: 'api.airtable.com',
    category: 'custom_api',
    capabilities: {} as Connection['capabilities'],
    health: { status: 'syncing', errorCount: 0 },
    createdAt: AT,
    config: {
      template: 'airtable',
      baseUrl: 'https://api.airtable.com/v0',
      resources: [{ key: 'records', path: `/${base}/${table}` }],
    },
  }
  return {
    connection,
    credential: {
      workspaceId,
      connectionId: id,
      providerKey: 'rest-api',
      iv: 'a'.repeat(24),
      tag: 'b'.repeat(32),
      ciphertext: 'c'.repeat(64),
      keyVersion: 1,
      createdAt: AT,
      rotatedAt: null,
      expiresAt: null,
    },
    audit: {
      id: `audit_${id}`,
      actorId: 'owner',
      action: 'connection_created',
      targetType: 'connection',
      targetId: id,
      at: AT,
      details: {},
    },
  }
}

describe('active Airtable base/table deduplication (migration 0080)', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>
  let stores: Array<[string, TenantStore]>

  beforeAll(async () => {
    pg = await createPgliteDb()
    stores = [
      ['memory', new MemoryTenantStore()],
      ['postgres', new DrizzleTenantStore(pg.db)],
    ]
    for (const [, store] of stores) {
      for (const id of ['ws_air_dedupe_a', 'ws_air_dedupe_b', 'ws_air_dedupe_c'])
        await store.createWorkspace(workspace(id))
    }
  }, 60_000)

  afterAll(async () => { await pg?.close() })

  it('commits exactly one of two concurrent grants for one workspace and dataset', async () => {
    for (const [kind, store] of stores) {
      const repo = await store.forWorkspace('ws_air_dedupe_a')
      const results = await Promise.allSettled([
        repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_race_1`)),
        repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_race_2`)),
      ])
      expect(results.filter((r) => r.status === 'fulfilled'), kind).toHaveLength(1)
      const conflict = results.find((r) => r.status === 'rejected')
      expect(conflict?.status, kind).toBe('rejected')
      if (conflict?.status === 'rejected') expect(conflict.reason).toBeInstanceOf(ActiveSourceIdentityConflictError)
      expect((await repo.listConnections()).length, kind).toBe(1)
      expect((await repo.listAudit()).filter((a) => a.action === 'connection_created').length, kind).toBe(1)
    }
  })

  it('allows separate tables and bases, separate workspaces, and disconnected history', async () => {
    for (const [kind, store] of stores) {
      const repo = await store.forWorkspace('ws_air_dedupe_b')
      const other = await store.forWorkspace('ws_air_dedupe_c')
      const first = await repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_main`))
      await repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_other_table`, BASE, OTHER_TABLE))
      await repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_other_base`, OTHER_BASE, TABLE))
      await other.createConnectionBundle(bundle(other.workspaceId, `conn_${kind}_other_workspace`))
      await repo.saveConnection({ ...first, health: { ...first.health, status: 'disconnected' } })
      await repo.createConnectionBundle(bundle(repo.workspaceId, `conn_${kind}_replacement`))
      expect((await repo.listConnections()).length, kind).toBe(4)
      expect((await other.listConnections()).length, kind).toBe(1)
    }
  })
})
