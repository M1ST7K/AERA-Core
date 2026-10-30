import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, DrizzleTenantStore, migrateDatabaseUrl } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('CAC channel plan canonical store (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>

  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })

  afterAll(async () => {
    await pg?.close()
  })

  it('round-trips plans through canonical create/read/update paths', async () => {
    const db = pg.db
    const workspaceId = `ws_cac_${randomUUID().slice(0, 8)}`
    const store = new DrizzleTenantStore(db)

    await store.createWorkspace({
      id: workspaceId,
      name: 'CAC store test',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: {
        maxBusinessConnections: 3,
        maxUsers: 5,
        maxLocations: 3,
        historyDays: 90,
        aiEnabled: false,
        advancedInsights: false,
        exportEnabled: false,
      },
      cacChannelPlans: { 'google:paid': 15_000 },
    })

    try {
      const repo = await store.forWorkspace(workspaceId)
      expect((await repo.getWorkspace()).cacChannelPlans).toEqual({ 'google:paid': 15_000 })

      const saved = await repo.updateWorkspace({
        cacChannelPlans: { 'google:paid': 15_000, 'vk:cpc': 25_000 },
      })
      expect(saved.cacChannelPlans).toEqual({ 'google:paid': 15_000, 'vk:cpc': 25_000 })

      const raw = rowsOf<{ cac_channel_plans: Record<string, number> }>(
        await db.execute(sql`select cac_channel_plans from workspaces where id = ${workspaceId}`),
      )[0]
      expect(raw?.cac_channel_plans).toEqual({ 'google:paid': 15_000, 'vk:cpc': 25_000 })

      await expect(
        db.execute(
          sql`update workspaces set cac_channel_plans = '[]'::jsonb where id = ${workspaceId}`,
        ),
      ).rejects.toThrow()
    } finally {
      await db.execute(sql`delete from workspaces where id = ${workspaceId}`)
    }
  })
})
