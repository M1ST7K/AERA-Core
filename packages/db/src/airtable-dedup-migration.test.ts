import { MVP_ENTITLEMENTS } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'
import { connections } from './schema'

const TABLE_ONE = '/app00000000000000/tbl00000000000000'
const TABLE_TWO = '/app00000000000000/tbl11111111111111'
const AT = '2026-11-07T12:00:00.000Z'

const source = (
  id: string,
  workspaceId: string,
  path: string,
  status: 'syncing' | 'disconnected' = 'syncing',
) => ({
  id,
  workspaceId,
  kind: 'business' as const,
  position: 1,
  providerKey: 'rest-api',
  providerVersion: '1',
  displayName: id,
  accountDescriptor: 'api.airtable.com',
  category: 'crm',
  capabilities: {},
  status,
  createdAt: AT,
  config: {
    template: 'airtable',
    baseUrl: 'https://api.airtable.com/v0',
    resources: [{ key: 'records', path, entityType: 'opportunity' }],
  },
})

describe('migration 0080: one active Airtable dataset per tenant', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    const store = new DrizzleTenantStore(pg.db)
    for (const id of ['ws_air_a', 'ws_air_b'])
      await store.createWorkspace({
        id,
        name: id,
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      })
  }, 60_000)

  afterAll(async () => {
    await pg?.close()
  })

  it('accepts exactly one of two concurrent consents for the same table', async () => {
    const attempts = await Promise.allSettled([
      pg.db.insert(connections).values(source('conn_air_1', 'ws_air_a', TABLE_ONE)),
      pg.db.insert(connections).values(source('conn_air_2', 'ws_air_a', TABLE_ONE)),
    ])
    expect(attempts.filter((value) => value.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.filter((value) => value.status === 'rejected')).toHaveLength(1)
    const existing = await pg.db.select().from(connections)
    expect(existing.filter((row) => row.workspaceId === 'ws_air_a')).toHaveLength(1)
  })

  it('allows distinct tables, a distinct workspace and disconnected history', async () => {
    await pg.db.insert(connections).values(source('conn_air_table2', 'ws_air_a', TABLE_TWO))
    await pg.db.insert(connections).values(source('conn_air_other_ws', 'ws_air_b', TABLE_ONE))
    await pg.db
      .update(connections)
      .set({ status: 'disconnected' })
      .where(eq(connections.id, 'conn_air_table2'))
    await pg.db.insert(connections).values(source('conn_air_reconnect', 'ws_air_a', TABLE_TWO))
    const all = await pg.db.select().from(connections)
    expect(
      all.filter((row) => row.workspaceId === 'ws_air_a' && row.status !== 'disconnected'),
    ).toHaveLength(2)
    expect(all.filter((row) => row.workspaceId === 'ws_air_b')).toHaveLength(1)
  })

  it('does not globally deduplicate other provider resource identities', async () => {
    const original = source('conn_other_1', 'ws_air_b', TABLE_TWO)
    const clone = source('conn_other_2', 'ws_air_b', TABLE_TWO)
    await pg.db.insert(connections).values({
      ...original,
      config: { ...original.config, template: 'other_provider' },
    })
    await pg.db.insert(connections).values({
      ...clone,
      config: { ...clone.config, template: 'other_provider' },
    })
  })
})
