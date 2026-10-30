import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, migrateDatabaseUrl, TeamDrizzleTenantStore } from './index'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

describe.skipIf(!DATABASE_URL)('CAC channel plan production store (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>

  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })

  afterAll(async () => {
    await pg?.close()
  })

  it('round-trips a validated sorted plan map through the production tenant store', async () => {
    const db = pg.db
    const workspaceId = `ws_cac_${randomUUID().slice(0, 8)}`
    await db.execute(
      sql`insert into workspaces (id, name, base_currency, timezone, locale) values (${workspaceId}, 'CAC store test', 'RUB', 'UTC', 'ru-RU')`,
    )

    try {
      const store = new TeamDrizzleTenantStore(db)
      const repo = await store.forWorkspace(workspaceId)
      expect((await repo.getWorkspace()).cacChannelPlans).toEqual({})

      const saved = await repo.updateWorkspace({
        cacChannelPlans: { 'vk:cpc': 25_000, 'google:paid': 15_000 },
      })
      expect(Object.keys(saved.cacChannelPlans ?? {})).toEqual(['google:paid', 'vk:cpc'])
      expect(saved.cacChannelPlans).toEqual({ 'google:paid': 15_000, 'vk:cpc': 25_000 })

      const raw = rowsOf<{ cac_channel_plans: Record<string, number> }>(
        await db.execute(
          sql`select cac_channel_plans from workspaces where id = ${workspaceId}`,
        ),
      )[0]
      expect(raw?.cac_channel_plans).toEqual({ 'google:paid': 15_000, 'vk:cpc': 25_000 })

      await expect(
        repo.updateWorkspace({ cacChannelPlans: { 'google:paid': 0 } }),
      ).rejects.toThrow('Invalid CAC channel plan')
      expect((await repo.getWorkspace()).cacChannelPlans).toEqual({
        'google:paid': 15_000,
        'vk:cpc': 25_000,
      })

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
