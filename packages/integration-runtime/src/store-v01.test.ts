import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import { buildDemoDataset, createMockCrmConnector } from '@aera/connector-mock'
import { createPgliteDb, DrizzleTenantStore, type PgliteDb } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { IntegrationRuntime } from './runtime'
import { CredentialVault } from './vault'

const NOW = new Date('2026-09-24T12:00:00.000Z')
const KEY = Buffer.alloc(32, 3).toString('base64')

let pg: { db: PgliteDb; close: () => Promise<void> }

beforeAll(async () => {
  pg = await createPgliteDb()
}, 60_000)

afterAll(async () => {
  await pg.close()
})

const workspace = (id: string): Workspace => ({
  id,
  name: `Workspace ${id}`,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})

const runtimeFor = (store: TenantStore) =>
  new IntegrationRuntime({ store, vault: new CredentialVault({ keyBase64: KEY }), now: () => NOW })

describe.each([
  ['memory', () => new MemoryTenantStore() as TenantStore],
  ['postgres (PGlite)', () => new DrizzleTenantStore(pg.db) as TenantStore],
])('%s store: v0.1 real-product persistence', (name, makeStore) => {
  const prefix = name.startsWith('memory') ? 'm' : 'p'

  it('creates a workspace together with its owner membership', async () => {
    const store = makeStore()
    await store.createOwnedWorkspace(workspace(`${prefix}_owned`), `${prefix}_user`)
    const memberships = await store.listMemberships(`${prefix}_user`)
    expect(memberships).toHaveLength(1)
    expect(memberships[0]).toMatchObject({
      workspaceId: `${prefix}_owned`,
      userId: `${prefix}_user`,
      role: 'owner',
      status: 'active',
      invitedAt: null,
    })
    expect(memberships[0]?.id).toMatch(/^mem_/)
    expect(memberships[0]?.joinedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(memberships[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const repo = await store.forWorkspace(`${prefix}_owned`)
    expect((await repo.getWorkspace()).isDemo).toBe(false)
  })

  it('updates planning settings without touching entitlements', async () => {
    const store = makeStore()
    await store.createOwnedWorkspace(workspace(`${prefix}_settings`), `${prefix}_user2`)
    const repo = await store.forWorkspace(`${prefix}_settings`)
    const updated = await repo.updateWorkspace({ name: 'Renamed', expectedBusinessSources: 2 })
    expect(updated).toMatchObject({ name: 'Renamed', expectedBusinessSources: 2 })
    expect(updated.entitlements).toEqual(MVP_ENTITLEMENTS)
    expect((await repo.getWorkspace()).expectedBusinessSources).toBe(2)
  })

  it('persists connector config and mapping v1 with field maps atomically', async () => {
    const store = makeStore()
    const ws = `${prefix}_bundle`
    await store.createOwnedWorkspace(workspace(ws), 'owner')
    const repo = await store.forWorkspace(ws)
    const runtime = runtimeFor(store)
    const dataset = buildDemoDataset({ now: NOW })
    const target = await runtime.addConnection(repo, {
      id: `${prefix}_target`,
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'Target',
      credentials: { accessToken: 'a' },
      actorId: 'owner',
    })
    const created = await runtime.addConnection(repo, {
      id: `${prefix}_configured`,
      connector: createMockCrmConnector(dataset.crm),
      displayName: 'Configured',
      credentials: { accessToken: 'b' },
      actorId: 'owner',
      config: { baseUrl: 'https://api.example.com', resources: [{ key: 'orders' }] },
      mapping: {
        statusMaps: { order: { paid: 'committed' } },
        requiredFields: [],
        fieldMaps: { orders: { amount: { path: 'total', unit: 'major' } } },
      },
      linkRules: [
        {
          field: 'deal_ref',
          toConnectionId: target.id,
          toProviderEntityType: 'deal',
          method: 'exact_external_id',
        },
      ],
    })
    const stored = await repo.getConnection(created.id)
    expect(stored?.config).toEqual({
      baseUrl: 'https://api.example.com',
      resources: [{ key: 'orders' }],
    })
    const mapping = await repo.getMapping(created.id)
    expect(mapping).toMatchObject({
      version: 1,
      createdBy: 'owner',
      fieldMaps: { orders: { amount: { path: 'total', unit: 'major' } } },
      statusMaps: { order: { paid: 'committed' } },
    })
    expect(await repo.listLinkRules()).toEqual([
      expect.objectContaining({
        fromConnectionId: created.id,
        toConnectionId: target.id,
        field: 'deal_ref',
      }),
    ])
    expect((await repo.getConnection(target.id))?.config).toBeUndefined()
  })

  it('rolls back the whole bundle when a link rule points at a missing connection', async () => {
    const store = makeStore()
    const ws = `${prefix}_rollback`
    await store.createOwnedWorkspace(workspace(ws), 'owner')
    const repo = await store.forWorkspace(ws)
    const runtime = runtimeFor(store)
    const error = await runtime
      .addConnection(repo, {
        id: `${prefix}_broken`,
        connector: aeraTrackingConnector,
        kind: 'auxiliary',
        displayName: 'Broken',
        credentials: {},
        actorId: 'owner',
        mapping: { statusMaps: {}, requiredFields: [] },
        linkRules: [
          {
            field: 'x',
            toConnectionId: 'does_not_exist',
            toProviderEntityType: 'deal',
            method: 'exact_external_id',
          },
        ],
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(Error)
    expect(await repo.listConnections()).toEqual([])
    expect(await repo.getCredential(`${prefix}_broken`)).toBeUndefined()
    expect(await repo.getMapping(`${prefix}_broken`)).toBeUndefined()
    expect(await repo.listLinkRules()).toEqual([])
    expect((await repo.listAudit()).filter((a) => a.action === 'connection_created')).toEqual([])
  })
})

describe('postgres constraints for planning settings', () => {
  it('rejects an expected source count outside 1..entitlement at the database', async () => {
    const store = new DrizzleTenantStore(pg.db)
    await store.createOwnedWorkspace(workspace('p_range'), 'owner')
    const repo = await store.forWorkspace('p_range')
    await expect(repo.updateWorkspace({ expectedBusinessSources: 4 })).rejects.toThrow()
    await expect(repo.updateWorkspace({ expectedBusinessSources: 0 })).rejects.toThrow()
    const rows = (await pg.db.execute(
      sql`select expected_business_sources as n from workspaces where id = 'p_range'`,
    )) as unknown as { rows: Array<{ n: number | null }> }
    expect(rows.rows[0]?.n).toBeNull()
  })
})
