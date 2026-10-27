import { randomUUID } from 'node:crypto'
import { createPostgresDb, DrizzleTenantStore, migrateDatabaseUrl } from '@aera/db'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { pinnedKpiKeys } from '@aera/semantic-layer'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withPinnedKpis } from './dashboard-layout'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']

describe.skipIf(!DATABASE_URL)('pinned KPI preference (real PostgreSQL)', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })

  it('stores the choice per user in the existing layout row and resets it to auto', async () => {
    const store = new DrizzleTenantStore(pg.db)
    const id = `ws_kpi_${randomUUID().slice(0, 8)}`
    await store.createWorkspace({
      id,
      name: 'KPI',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const repo = await store.forWorkspace(id)
    const chosen = ['customers', 'new_intents', 'expected_revenue', 'completed_outcomes']
    await repo.saveDashboardLayout('user_a', {
      ...withPinnedKpis(undefined, chosen),
      updatedAt: null,
    })

    expect(pinnedKpiKeys(await repo.getDashboardLayout('user_a', 'overview'))).toEqual(chosen)
    expect(pinnedKpiKeys(await repo.getDashboardLayout('user_b', 'overview'))).toBeNull()

    const stored = await repo.getDashboardLayout('user_a', 'overview')
    await repo.saveDashboardLayout('user_a', { ...withPinnedKpis(stored, null), updatedAt: null })
    const reset = await repo.getDashboardLayout('user_a', 'overview')
    expect(pinnedKpiKeys(reset)).toBeNull()
    expect(reset!.widgets).toHaveLength(stored!.widgets.length)
  })
})
